import { resolveRedirectingURL } from "../url.js";
import { genericUserAgent, env } from "../../config.js";
import { getCookie, updateCookieValues } from "../cookie/manager.js";
import { createStream } from "../../stream/manage.js";

async function getAccessToken(dispatcher) {
    /* "cookie" in cookiefile needs to contain:
     * client_id, client_secret, refresh_token
     * e.g. client_id=bla; client_secret=bla; refresh_token=bla
     *
     * you can get these by making a reddit app and
     * authenticating an account against reddit's oauth2 api
     * see: https://github.com/reddit-archive/reddit/wiki/OAuth2
     *
     * any additional cookie fields are managed by this code and you
     * should not touch them unless you know what you're doing. **/
    const cookie = await getCookie('reddit');
    if (!cookie) return;

    const values = cookie.values(),
          needRefresh = !values.access_token
                        || !values.expiry
                        || Number(values.expiry) < new Date().getTime();
    if (!needRefresh) return values.access_token;

    const data = await fetch('https://www.reddit.com/api/v1/access_token', {
        method: 'POST',
        dispatcher,
        headers: {
            'authorization': `Basic ${Buffer.from(
                [values.client_id, values.client_secret].join(':')
            ).toString('base64')}`,
            'content-type': 'application/x-www-form-urlencoded',
            'user-agent': genericUserAgent,
            'accept': 'application/json'
        },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(values.refresh_token)}`
    }).then(r => r.json()).catch(() => {});
    if (!data) return;

    const { access_token, refresh_token, expires_in } = data;
    if (!access_token) return;

    updateCookieValues(cookie, {
        ...cookie.values(),
        access_token, refresh_token,
        expiry: new Date().getTime() + (expires_in * 1000),
    });

    return access_token;
}

const IMAGE_EXT_RE = /\.(jpe?g|png|webp)(\?.*)?$/i;

function unescapeUrl(url) {
    return typeof url === "string" ? url.replace(/&amp;/g, "&") : undefined;
}

function extFromMimeOrUrl(mime, url) {
    if (mime?.includes("png")) return "png";
    if (mime?.includes("webp")) return "webp";
    if (mime?.includes("gif")) return "gif";
    if (mime?.includes("mp4")) return "mp4";
    const m = url?.match(/\.(jpe?g|png|webp|gif|mp4)(?:\?|$)/i);
    if (m) return m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
    return "jpg";
}

function extractGallery(data, sourceId, alwaysProxy) {
    const items = data?.gallery_data?.items;
    const meta = data?.media_metadata;
    if (!data?.is_gallery || !Array.isArray(items) || !meta) return;

    const picker = [];
    for (const entry of items) {
        const media = meta[entry?.media_id];
        if (!media || media.status !== "valid") continue;

        const isGif = media.e === "AnimatedImage";
        const rawUrl = unescapeUrl(
            isGif ? (media.s?.mp4 || media.s?.gif) : media.s?.u
        );
        if (!rawUrl) continue;

        const type = isGif && media.s?.mp4 ? "gif" : "photo";
        const ext = extFromMimeOrUrl(media.m, rawUrl);
        const index = picker.length + 1;
        const url = alwaysProxy ? createStream({
            service: "reddit",
            type: "proxy",
            url: rawUrl,
            filename: `reddit_${sourceId}_${index}.${ext}`,
        }) : rawUrl;

        const thumb = unescapeUrl(media.p?.[media.p.length - 1]?.u);
        picker.push({
            type,
            url,
            ...(thumb ? { thumb } : {}),
        });
    }

    if (picker.length === 1 && picker[0].type === "photo") {
        const single = meta[items[0].media_id];
        const rawUrl = unescapeUrl(single?.s?.u);
        if (rawUrl) {
            return {
                isPhoto: true,
                urls: rawUrl,
                filename: `reddit_${sourceId}.${extFromMimeOrUrl(single.m, rawUrl)}`,
            };
        }
    }

    if (picker.length) return { picker };
}

export default async function(obj) {
    let params = obj;
    const accessToken = await getAccessToken(obj.dispatcher);
    const headers = {
        'user-agent': genericUserAgent,
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        accept: 'application/json'
    };

    if (params.shortId) {
        params = await resolveRedirectingURL(
            `https://www.reddit.com/video/${params.shortId}`,
            obj.dispatcher, headers
        );
    }

    if (!params?.id && params?.shareId) {
        params = await resolveRedirectingURL(
            `https://www.reddit.com/r/${params.sub}/s/${params.shareId}`,
            obj.dispatcher, headers
        );
    }

    if (!params?.id) return { error: "fetch.short_link" };

    const url = new URL(`https://www.reddit.com/comments/${params.id}.json`);

    if (accessToken) url.hostname = 'oauth.reddit.com';

    let data = await fetch(
        url, { headers, dispatcher: obj.dispatcher }
    ).then(r => r.json()).catch(() => {});

    if (!data || !Array.isArray(data)) {
        return { error: "fetch.fail" }
    }

    data = data[0]?.data?.children?.[0]?.data;
    if (!data) return { error: "fetch.empty" };

    // unwrap crossposts when the outer post has no direct media of its own
    if (
        !data.secure_media?.reddit_video
        && !data.is_gallery
        && !data.url?.endsWith('.gif')
        && !IMAGE_EXT_RE.test(data.url || '')
        && Array.isArray(data.crosspost_parent_list)
        && data.crosspost_parent_list.length
    ) {
        data = data.crosspost_parent_list[0];
    }

    let sourceId;
    if (params.sub || params.user) {
        sourceId = `${String(params.sub || params.user).toLowerCase()}_${params.id}`;
    } else {
        sourceId = params.id;
    }

    if (data?.url?.endsWith('.gif')) return {
        typeId: "redirect",
        urls: data.url,
        filename: `reddit_${sourceId}.gif`,
    }

    const gallery = extractGallery(data, sourceId, obj.alwaysProxy);
    if (gallery) return gallery;

    if (!data.secure_media?.reddit_video) {
        const imageUrl = unescapeUrl(data.url);
        if (imageUrl && (data.post_hint === "image" || IMAGE_EXT_RE.test(imageUrl))) {
            const ext = extFromMimeOrUrl(undefined, imageUrl);
            return {
                isPhoto: true,
                urls: imageUrl,
                filename: `reddit_${sourceId}.${ext}`,
            };
        }
        return { error: "fetch.empty" };
    }

    if (data.secure_media?.reddit_video?.duration > env.durationLimit)
        return { error: "content.too_long" };

    const video = data.secure_media?.reddit_video?.fallback_url?.split('?')[0];
    if (!video) return { error: "fetch.empty" };

    const audioCandidates = [];
    const basePrefix = video.includes('_') ? video.split('_')[0] : null;
    if (video.includes('.mp4') && basePrefix) {
        audioCandidates.push(
            `${basePrefix}_audio.mp4`,
            `${basePrefix}_AUDIO_128.mp4`,
            `${basePrefix}_AUDIO_64.mp4`,
        );
    } else {
        audioCandidates.push(`${video.split('DASH')[0]}audio`);
    }

    let audioFileLink;
    for (const candidate of audioCandidates) {
        const ok = await fetch(candidate, { method: "HEAD", dispatcher: obj.dispatcher })
            .then(r => Number(r.status) === 200)
            .catch(() => false);
        if (ok) {
            audioFileLink = candidate;
            break;
        }
    }

    if (!audioFileLink) return {
        typeId: "redirect",
        urls: video,
        filename: `reddit_${sourceId}.mp4`,
    }

    return {
        typeId: "tunnel",
        type: "merge",
        urls: [video, audioFileLink],
        audioFilename: `reddit_${sourceId}_audio`,
        filename: `reddit_${sourceId}.mp4`
    }
}

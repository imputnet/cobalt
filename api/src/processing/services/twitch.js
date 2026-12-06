import HLS from "hls-parser";
import { env } from "../../config.js";

const gqlURL = "https://gql.twitch.tv/gql";
const clientIdHead = {
    "client-id": "kimne78kx3ncx6brgo4mv6wki5h1ko",
    "content-type": "application/json",
};

async function getVod(obj) {
    const req = await fetch(gqlURL, {
        method: "POST",
        dispatcher: obj.dispatcher,
        headers: clientIdHead,
        body: JSON.stringify({
            query: `query ($id: ID!) {
                video(id: $id) {
                    id
                    title
                    lengthSeconds
                    owner { login }
                }
                videoPlaybackAccessToken(
                    id: $id,
                    params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }
                ) {
                    value
                    signature
                }
            }`,
            variables: { id: String(obj.vodId) },
        }),
    }).then(r => r.status === 200 ? r.json() : false).catch(() => {});

    if (!req) return { error: "fetch.fail" };

    const video = req.data?.video;
    const token = req.data?.videoPlaybackAccessToken;
    if (!video || !token?.value || !token?.signature) {
        return { error: "fetch.empty" };
    }

    if (video.lengthSeconds > env.durationLimit) {
        return { error: "content.too_long" };
    }

    const usherURL = `https://usher.ttvnw.net/vod/${encodeURIComponent(obj.vodId)}.m3u8?${new URLSearchParams({
        allow_source: "true",
        allow_audio_only: "true",
        sig: token.signature,
        token: token.value,
    })}`;

    const manifest = await fetch(usherURL, { dispatcher: obj.dispatcher })
        .then(r => r.status === 200 ? r.text() : false)
        .catch(() => {});
    if (!manifest) return { error: "fetch.fail" };

    const variants = HLS.parse(manifest)?.variants?.sort(
        (a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0)
    );
    if (!variants?.length) return { error: "fetch.empty" };

    let selected;
    if (obj.isAudioOnly) {
        selected = variants.find(v => !v.resolution || v.uri?.includes("audio_only"))
            || variants[variants.length - 1];
    } else {
        const requested = obj.quality === "max" ? 9000 : Number(obj.quality);
        const videoVariants = variants.filter(v => v.resolution?.height);
        selected = videoVariants.find(v => v.resolution.height === requested)
            || videoVariants.find(v => v.resolution.height <= requested)
            || videoVariants[0]
            || variants[0];
    }

    if (!selected?.uri) return { error: "fetch.empty" };

    const streamUrl = new URL(selected.uri, usherURL).toString();
    const title = (video.title || `Twitch VOD ${obj.vodId}`).trim();
    const owner = video.owner?.login || "twitch";
    const qualityLabel = selected.resolution?.height ? `${selected.resolution.height}p` : "source";

    return {
        urls: streamUrl,
        isHLS: true,
        fileMetadata: {
            title,
            artist: owner,
        },
        filenameAttributes: {
            service: "twitch",
            id: String(video.id || obj.vodId),
            title,
            author: owner,
            resolution: selected.resolution?.width && selected.resolution?.height
                ? `${selected.resolution.width}x${selected.resolution.height}`
                : undefined,
            qualityLabel,
            extension: "mp4",
        },
        filename: `twitchvod_${obj.vodId}_${qualityLabel}.mp4`,
        audioFilename: `twitchvod_${obj.vodId}_audio`,
    };
}

export default async function (obj) {
    if (obj.vodId) return getVod(obj);
    if (!obj.clipId) return { error: "fetch.empty" };

    const req_metadata = await fetch(gqlURL, {
        method: "POST",
        dispatcher: obj.dispatcher,
        headers: clientIdHead,
        body: JSON.stringify({
            query: `query ($slug: ID!) {
                clip(slug: $slug) {
                    broadcaster { login }
                    createdAt
                    curator { login }
                    durationSeconds
                    id
                    medium: thumbnailURL(width: 480, height: 272)
                    title
                    videoQualities {
                        quality
                        sourceURL
                    }
                }
            }`,
            variables: { slug: String(obj.clipId) },
        })
    }).then(r => r.status === 200 ? r.json() : false).catch(() => {});

    if (!req_metadata) return { error: "fetch.fail" };

    const clipMetadata = req_metadata.data?.clip;
    if (!clipMetadata) return { error: "fetch.empty" };

    if (clipMetadata.durationSeconds > env.durationLimit) {
        return { error: "content.too_long" };
    }
    if (!clipMetadata.videoQualities?.length || !clipMetadata.broadcaster) {
        return { error: "fetch.empty" };
    }

    const req_token = await fetch(gqlURL, {
        method: "POST",
        dispatcher: obj.dispatcher,
        headers: clientIdHead,
        body: JSON.stringify([
            {
                "operationName": "VideoAccessToken_Clip",
                "variables": {
                    "slug": obj.clipId
                },
                "extensions": {
                    "persistedQuery": {
                        "version": 1,
                        "sha256Hash": "36b89d2507fce29e5ca551df756d27c1cfe079e2609642b4390aa4c35796eb11"
                    }
                }
            }
        ])
    }).then(r => r.status === 200 ? r.json() : false).catch(() => {});

    if (!req_token) return { error: "fetch.fail" };

    const accessToken = req_token?.[0]?.data?.clip?.playbackAccessToken;
    if (!accessToken?.signature || !accessToken?.value) {
        return { error: "fetch.fail" };
    }

    const formats = clipMetadata.videoQualities;
    const format = formats.find(f => f.quality === obj.quality) || formats[0];
    const curatorLogin = clipMetadata.curator?.login;
    const artist = curatorLogin
        ? `Twitch Clip by @${clipMetadata.broadcaster.login}, clipped by @${curatorLogin}`
        : `Twitch Clip by @${clipMetadata.broadcaster.login}`;
    const author = curatorLogin
        ? `${clipMetadata.broadcaster.login}, clipped by ${curatorLogin}`
        : clipMetadata.broadcaster.login;

    return {
        type: "proxy",
        urls: `${format.sourceURL}?${new URLSearchParams({
            sig: accessToken.signature,
            token: accessToken.value
        })}`,
        fileMetadata: {
            title: clipMetadata.title.trim(),
            artist,
        },
        filenameAttributes: {
            service: "twitch",
            id: clipMetadata.id,
            title: clipMetadata.title.trim(),
            author,
            qualityLabel: `${format.quality}p`,
            extension: 'mp4'
        },
        filename: `twitchclip_${clipMetadata.id}_${format.quality}p.mp4`,
        audioFilename: `twitchclip_${clipMetadata.id}_audio`
    }
}

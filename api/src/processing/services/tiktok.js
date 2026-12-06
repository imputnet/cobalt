import Cookie from "../cookie/cookie.js";

import { extract, normalizeURL } from "../url.js";
import { genericUserAgent } from "../../config.js";
import { getCookie, updateCookie } from "../cookie/manager.js";
import { createStream } from "../../stream/manage.js";
import { convertLanguageCode } from "../../misc/language-codes.js";

const shortDomain = "https://vt.tiktok.com/";

function pickBestPlayAddr(detail, allowH265) {
    const bitrateInfo = detail?.video?.bitrateInfo;
    if (Array.isArray(bitrateInfo) && bitrateInfo.length) {
        const candidates = bitrateInfo
            .filter(b => b?.PlayAddr?.UrlList?.length)
            .sort((a, b) => Number(b.Bitrate || 0) - Number(a.Bitrate || 0));

        const matched = allowH265
            ? candidates.find(b => b.CodecType?.toLowerCase().includes("h265"))
            : candidates.find(b => !b.CodecType?.toLowerCase().includes("h265"));

        const best = matched || candidates[0];
        if (best?.PlayAddr?.UrlList?.[0]) {
            return best.PlayAddr.UrlList[0];
        }
    }
    return detail?.video?.playAddr;
}

async function resolveShortPostId(shortUrl, dispatcher) {
    const res = await fetch(shortUrl, {
        redirect: "manual",
        dispatcher,
        headers: {
            "user-agent": genericUserAgent.split(' Chrome/1')[0]
        }
    }).catch(() => {});

    if (!res) return;

    const location = res.headers.get("location");
    if (location?.startsWith("https://") || location?.startsWith("http://")) {
        try {
            const { host, patternMatch } = extract(normalizeURL(location));
            if (host === "tiktok" && patternMatch?.postId) {
                return patternMatch.postId;
            }
        } catch {}
    }

    const html = await res.text().catch(() => {});
    if (html?.startsWith('<a href="https://')) {
        const extractedURL = html.split('<a href="')[1].split('?')[0];
        try {
            const { host, patternMatch } = extract(normalizeURL(extractedURL));
            if (host === "tiktok" && patternMatch?.postId) {
                return patternMatch.postId;
            }
        } catch {}
    }
}

export default async function(obj) {
    const configuredCookie = getCookie('tiktok');
    const cookie = new Cookie(configuredCookie ? configuredCookie.values() : {});
    let postId = obj.postId;

    if (!postId && obj.ttSiteLink) {
        postId = await resolveShortPostId(`https://tt.site/${obj.ttSiteLink}`, obj.dispatcher);
    }

    if (!postId && obj.shortLink) {
        postId = await resolveShortPostId(`${shortDomain}${obj.shortLink}`, obj.dispatcher);
    }

    if (!postId) return { error: "fetch.short_link" };

    // should always be /video/, even for photos
    const res = await fetch(`https://www.tiktok.com/@i/video/${postId}`, {
        dispatcher: obj.dispatcher,
        headers: {
            "user-agent": genericUserAgent,
            cookie,
        }
    }).catch(() => {});
    if (!res) return { error: "fetch.fail" };
    updateCookie(cookie, res.headers);

    const html = await res.text();

    let detail;
    try {
        const json = html
            .split('<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">')[1]
            .split('</script>')[0];

        const data = JSON.parse(json);
        const videoDetail = data["__DEFAULT_SCOPE__"]["webapp.video-detail"];

        if (!videoDetail) throw "no video detail found";

        // status_deleted or etc
        if (videoDetail.statusMsg) {
            return { error: "content.post.unavailable"};
        }

        detail = videoDetail?.itemInfo?.itemStruct;
    } catch {
        return { error: "fetch.fail" };
    }

    if (!detail) {
        return { error: "fetch.fail" };
    }

    if (detail.isContentClassified) {
        return { error: "content.post.age" };
    }

    if (!detail.author) {
        return { error: "fetch.empty" };
    }

    let video, videoFilename, audioFilename, audio, images,
        filenameBase = `tiktok_${detail.author?.uniqueId}_${postId}`,
        bestAudio; // will get defaulted to m4a later on in match-action

    images = detail.imagePost?.images;

    const playAddr = pickBestPlayAddr(detail, obj.h265);

    if (!obj.isAudioOnly && !images) {
        video = playAddr;
        videoFilename = `${filenameBase}.mp4`;
    } else {
        audio = playAddr;
        audioFilename = `${filenameBase}_audio`;

        if (obj.fullAudio || !audio) {
            audio = detail.music?.playUrl;
            audioFilename += `_original`
        }
        if (audio?.includes("mime_type=audio_mpeg")) bestAudio = 'mp3';
    }

    if (video) {
        let subtitles, fileMetadata;
        if (obj.subtitleLang && detail?.video?.subtitleInfos?.length) {
            const langCode = convertLanguageCode(obj.subtitleLang);
            const subtitle = detail?.video?.subtitleInfos.find(
                s => s.LanguageCodeName.startsWith(langCode) && s.Format === "webvtt"
            )
            if (subtitle) {
                subtitles = subtitle.Url;
                fileMetadata = {
                    sublanguage: langCode,
                }
            }
        }
        return {
            urls: video,
            subtitles,
            fileMetadata,
            filename: videoFilename,
            headers: { cookie }
        }
    }

    if (images && obj.isAudioOnly) {
        if (!audio) return { error: "fetch.empty" };
        return {
            urls: audio,
            audioFilename: audioFilename,
            isAudioOnly: true,
            bestAudio,
            headers: { cookie }
        }
    }

    if (images) {
        let imageLinks = images
            .map(i => i.imageURL.urlList.find(p => p.includes(".jpeg?")) || i.imageURL.urlList[0])
            .filter(Boolean)
            .map((url, i) => {
                if (obj.alwaysProxy) url = createStream({
                    service: "tiktok",
                    type: "proxy",
                    url,
                    filename: `${filenameBase}_photo_${i + 1}.jpg`
                })

                return {
                    type: "photo",
                    url
                }
            });

        return {
            picker: imageLinks,
            urls: audio,
            audioFilename: audioFilename,
            isAudioOnly: true,
            bestAudio,
            headers: { cookie }
        }
    }

    if (audio) {
        return {
            urls: audio,
            audioFilename: audioFilename,
            isAudioOnly: true,
            bestAudio,
            headers: { cookie }
        }
    }

    return { error: "fetch.empty" };
}

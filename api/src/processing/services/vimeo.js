import HLS from "hls-parser";
import { env, genericUserAgent } from "../../config.js";
import { merge } from '../../misc/utils.js';
import { getCookie } from "../cookie/manager.js";

const resolutionMatch = {
    "3840": 2160,
    "2732": 1440,
    "2560": 1440,
    "2048": 1080,
    "1920": 1080,
    "1366": 720,
    "1280": 720,
    "960": 480,
    "640": 360,
    "426": 240
}

const genericHeaders = {
    Accept: 'application/vnd.vimeo.*+json; version=3.4.10',
    'User-Agent': 'com.vimeo.android.videoapp (Google, Pixel 7a, google, Android 16/36 Version 11.8.1) Kotlin VimeoNetworking/3.12.0',
    Authorization: 'Basic NzRmYTg5YjgxMWExY2JiNzUwZDg1MjhkMTYzZjQ4YWYyOGEyZGJlMTp4OGx2NFd3QnNvY1lkamI2UVZsdjdDYlNwSDUrdm50YzdNNThvWDcwN1JrenJGZC9tR1lReUNlRjRSVklZeWhYZVpRS0tBcU9YYzRoTGY2Z1dlVkJFYkdJc0dMRHpoZWFZbU0reDRqZ1dkZ1diZmdIdGUrNUM5RVBySlM0VG1qcw==',
    'Accept-Language': 'en',
}

let bearer = '';

const getBearer = async (refresh = false, dispatcher) => {
    const cookie = getCookie('vimeo_bearer')?.values?.()?.access_token;
    if ((bearer || cookie) && !refresh) return bearer || cookie;

    const oauthResponse = await fetch(
        'https://api.vimeo.com/oauth/authorize/client',
        {
            method: 'POST',
            dispatcher,
            body: new URLSearchParams({
                scope: 'private public create edit delete interact upload purchased stats',
                grant_type: 'client_credentials',
            }).toString(),
            headers: {
                ...genericHeaders,
                'Content-Type': 'application/x-www-form-urlencoded',
            }
        }
    )
    .then(a => a.json())
    .catch(() => {});

    if (!oauthResponse || !oauthResponse.access_token) {
        return;
    }

    return bearer = oauthResponse.access_token;
}

const requestApiInfo = (bearerToken, videoId, password, dispatcher) => {
    if (password) {
        videoId += `:${password}`
    }

    return fetch(
        `https://api.vimeo.com/videos/${videoId}`,
        {
            dispatcher,
            headers: {
                ...genericHeaders,
                Authorization: `Bearer ${bearerToken}`,
            }
        }
    )
    .then(a => a.json())
    .catch(() => {});
}

const compareQuality = (rendition, requestedQuality) => {
    const quality = parseInt(rendition);
    return Math.abs(quality - requestedQuality);
}

const findSubtitleUrl = (config, subtitleLang) => {
    if (!subtitleLang || !config?.request?.text_tracks?.length) return;
    const track = config.request.text_tracks.find(
        t => t?.lang?.startsWith(subtitleLang) && t?.url
    );
    if (!track?.url) return;
    return new URL(track.url, "https://player.vimeo.com/").toString();
}

const getDirectLink = async (data, quality, subtitleLang, dispatcher) => {
    if (!Array.isArray(data.files) || !data.files.length) return;

    const candidates = data.files.filter(f => f?.rendition?.endsWith('p') && f.link);
    if (!candidates.length) return;

    const match = candidates.reduce((prev, next) => {
        const delta = {
            prev: compareQuality(prev.rendition, quality),
            next: compareQuality(next.rendition, quality)
        };

        return delta.prev < delta.next ? prev : next;
    });

    if (!match) return;

    let subtitles;
    if (subtitleLang && data.config_url) {
        const config = await fetch(data.config_url, { dispatcher })
                    .then(r => r.json())
                    .catch(() => {});
        subtitles = findSubtitleUrl(config, subtitleLang);
    }

    return {
        urls: match.link,
        subtitles,
        filenameAttributes: {
            resolution: `${match.width}x${match.height}`,
            qualityLabel: match.rendition,
            extension: "mp4"
        },
        bestAudio: "mp3",
    }
}

const pickHlsMasterUrl = (hlsConfig) => {
    const cdns = hlsConfig?.cdns;
    if (!cdns || typeof cdns !== 'object') return;
    const defaultCdn = hlsConfig.default_cdn;
    return (defaultCdn && cdns[defaultCdn]?.url)
        || cdns.akfire_interconnect_quic?.url
        || Object.values(cdns).find(c => c?.url)?.url;
}

const fromPlayerConfig = async (configURL, obj, { allowProgressive = false } = {}) => {
    if (!configURL) return;

    const api = await fetch(configURL, {
        dispatcher: obj.dispatcher,
        headers: {
            'User-Agent': genericUserAgent,
            'Referer': 'https://vimeo.com/',
        }
    })
    .then(r => r.status === 200 ? r.json() : undefined)
    .catch(() => {});
    if (!api) return;

    if (api.video?.duration > env.durationLimit) {
        return { error: "content.too_long" };
    }

    const subtitles = findSubtitleUrl(api, obj.subtitleLang);
    const metaFallback = {
        title: api.video?.title,
        artist: api.video?.owner?.name,
    };

    if (allowProgressive && !obj.isAudioOnly) {
        const progressive = (api.request?.files?.progressive || []).filter(p => p?.url && p?.quality);
        if (progressive.length) {
            const match = progressive.reduce((prev, next) =>
                compareQuality(prev.quality, obj.quality) < compareQuality(next.quality, obj.quality) ? prev : next
            );
            return {
                urls: match.url,
                subtitles,
                fileMetadata: metaFallback,
                filenameAttributes: {
                    resolution: match.width && match.height ? `${match.width}x${match.height}` : undefined,
                    qualityLabel: match.quality,
                    extension: "mp4"
                },
                bestAudio: "mp3",
            };
        }
    }

    const urlMasterHLS = pickHlsMasterUrl(api.request?.files?.hls);
    if (!urlMasterHLS) return;

    const masterHLS = await fetch(urlMasterHLS, { dispatcher: obj.dispatcher })
                            .then(r => r.status === 200 ? r.text() : undefined)
                            .catch(() => {});

    if (!masterHLS) return { error: "fetch.fail" };

    const variants = HLS.parse(masterHLS)?.variants?.sort(
        (a, b) => Number(b.bandwidth) - Number(a.bandwidth)
    );
    if (!variants || variants.length === 0) return { error: "fetch.empty" };

    let bestQuality;

    if (obj.quality < resolutionMatch[variants[0]?.resolution?.width]) {
        bestQuality = variants.find(v =>
            (obj.quality === resolutionMatch[v.resolution?.width])
        );
    }

    if (!bestQuality) bestQuality = variants[0];

    const expandLink = (path) => {
        return new URL(path, urlMasterHLS).toString();
    };

    let urls = expandLink(bestQuality.uri);

    const audioPath = bestQuality?.audio?.[0]?.uri;
    if (audioPath) {
        urls = [
            urls,
            expandLink(audioPath)
        ]
    } else if (obj.isAudioOnly) {
        return { error: "fetch.empty" };
    }

    const width = bestQuality.resolution?.width;
    const height = bestQuality.resolution?.height;
    const matchedLabel = resolutionMatch[width] || height;

    return {
        urls,
        isHLS: true,
        subtitles,
        fileMetadata: metaFallback,
        filenameAttributes: {
            resolution: width && height ? `${width}x${height}` : undefined,
            qualityLabel: matchedLabel ? `${matchedLabel}p` : undefined,
            extension: "mp4"
        },
        bestAudio: "mp3",
    }
}

export default async function(obj) {
    let quality = obj.quality === "max" ? 9000 : Number(obj.quality);
    if (quality < 240) quality = 240;
    if (!quality || obj.isAudioOnly) quality = 9000;

    let info;
    const bearerToken = await getBearer(false, obj.dispatcher);
    if (bearerToken) {
        info = await requestApiInfo(bearerToken, obj.id, obj.password, obj.dispatcher);

        // auth error, try to refresh the token
        if (info?.error_code === 8003) {
            const newBearer = await getBearer(true, obj.dispatcher);
            if (newBearer) {
                info = await requestApiInfo(newBearer, obj.id, obj.password, obj.dispatcher);
            }
        }
    }

    const hasApiInfo = Boolean(info && !info.error_code);
    let response;

    if (hasApiInfo) {
        if (obj.isAudioOnly) {
            response = await fromPlayerConfig(info.config_url, { ...obj, quality });
        }
        if (!response) {
            response = await getDirectLink(info, quality, obj.subtitleLang, obj.dispatcher);
        }
        if (!response && info.config_url) {
            response = await fromPlayerConfig(info.config_url, { ...obj, quality }, { allowProgressive: true });
        }
    }

    // Fallback directly to player config if API OAuth or metadata request failed
    if (!response) {
        const playerConfigUrl = obj.password
            ? `https://player.vimeo.com/video/${obj.id}/config?h=${encodeURIComponent(obj.password)}`
            : `https://player.vimeo.com/video/${obj.id}/config`;
        response = await fromPlayerConfig(playerConfigUrl, { ...obj, quality }, { allowProgressive: true });
    }

    if (!response) response = { error: "fetch.empty" };

    if (response.error) {
        return response;
    }

    const fileMetadata = {
        ...(info?.name || response.fileMetadata?.title ? { title: info?.name || response.fileMetadata?.title } : {}),
        ...(info?.user?.name || response.fileMetadata?.artist ? { artist: info?.user?.name || response.fileMetadata?.artist } : {}),
    };

    if (response.subtitles) {
        fileMetadata.sublanguage = obj.subtitleLang;
    }

    return merge(
        {
            fileMetadata,
            filenameAttributes: {
                service: "vimeo",
                id: obj.id,
                title: fileMetadata.title,
                author: fileMetadata.artist,
            }
        },
        response
    );
}

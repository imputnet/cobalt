import { genericUserAgent } from "../../config.js";
import { resolveRedirectingURL } from "../url.js";

const videoRegex = /"url":"(https:\/\/v1\.pinimg\.com\/videos\/[^"]+)"/g;
const imageRegex = /(https:\/\/i\.pinimg\.com\/(originals|\d+x)\/[^"'\s\\<>]+\.(?:jpe?g|png|gif|webp))/gi;
const notFoundRegex = /"__typename"\s*:\s*"PinNotFound"/;

function rankImage(url, sizeBucket) {
    if (sizeBucket.toLowerCase() === "originals") return Number.MAX_SAFE_INTEGER;
    return parseInt(sizeBucket, 10) || 0;
}

function getExtension(url) {
    const match = url.match(/\.(jpe?g|png|gif|webp)(?:\?|$)/i);
    if (!match) return "jpg";
    const ext = match[1].toLowerCase();
    return ext === "jpeg" ? "jpg" : ext;
}

export default async function(o) {
    let id = o.id;

    if (!id && o.shortLink) {
        const patternMatch = await resolveRedirectingURL(
            `https://api.pinterest.com/url_shortener/${o.shortLink}/redirect/`,
            o.dispatcher
        );
        id = patternMatch?.id;
    }

    if (!id) return { error: "fetch.fail" };
    if (id.includes("--")) id = id.split("--")[1];
    if (!id) return { error: "fetch.fail" };

    const html = await fetch(`https://www.pinterest.com/pin/${id}/`, {
        headers: { "user-agent": genericUserAgent },
        dispatcher: o.dispatcher,
    }).then(r => r.text()).catch(() => {});

    if (!html) return { error: "fetch.fail" };

    const invalidPin = html.match(notFoundRegex);
    if (invalidPin) return { error: "fetch.empty" };

    const videoLink = [...html.matchAll(videoRegex)]
                    .map(([, link]) => link)
                    .find(a => a.endsWith('.mp4'));

    if (videoLink) return {
        urls: videoLink,
        filename: `pinterest_${id}.mp4`,
        audioFilename: `pinterest_${id}_audio`
    }

    const imageCandidates = [...html.matchAll(imageRegex)]
        .map(([, link, bucket]) => ({ link, rank: rankImage(link, bucket) }))
        .sort((a, b) => b.rank - a.rank);

    const imageLink = imageCandidates[0]?.link;
    if (!imageLink) return { error: "fetch.empty" };

    const imageType = getExtension(imageLink);

    return {
        urls: imageLink,
        isPhoto: true,
        filename: `pinterest_${id}.${imageType}`
    }
}

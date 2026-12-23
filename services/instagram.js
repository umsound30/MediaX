// Instagram reels via the Apify actor apilabs/instagram-downloader.
// The actor's output field names weren't documented where I could verify them, so the
// normaliser below scans for common field names. On first run, check the logged raw item
// and tighten pickVideo()/pickMeta() to the real shape.
import { ApifyClient } from "apify-client";
import { ApiError, isMediaUrl, safeName } from "../utils/validate.js";

const ACTOR = process.env.IG_ACTOR || "apilabs/instagram-downloader";
let client;
const apify = () => (client ??= new ApifyClient({ token: process.env.APIFY_TOKEN }));
const cache = new Map(); // canonical url -> {at, data}; avoids paying for the actor twice (info, then download)
const TTL = 10 * 60_000;
setInterval(() => { for (const [k, v] of cache) if (Date.now() - v.at > TTL) cache.delete(k); }, 60_000).unref();

const KEYS = ["videoUrl", "video_url", "downloadUrl", "download_url", "mediaUrl", "media_url", "url"];
function pickVideo(o, depth = 0) {
  if (!o || depth > 4) return null;
  if (typeof o === "string") return /^https:\/\/.+(\.mp4|video)/i.test(o) ? o : null;
  if (Array.isArray(o)) { for (const x of o) { const f = pickVideo(x, depth + 1); if (f) return f; } return null; }
  if (typeof o === "object") {
    for (const k of KEYS) if (typeof o[k] === "string" && o[k].startsWith("https://")) return o[k];
    for (const v of Object.values(o)) { const f = pickVideo(v, depth + 1); if (f) return f; }
  }
  return null;
}
const str = (...v) => v.find((x) => typeof x === "string" && x.trim());
const num = (...v) => v.find((x) => typeof x === "number" && x > 0) || null;

export async function igResolve(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL) return hit.data;

  const run = await apify().actor(ACTOR).call({ urls: [url], proxy: { useApifyProxy: true } }, { waitSecs: 90 });
  const { items } = await apify().dataset(run.defaultDatasetId).listItems({ limit: 3 });
  const item = items?.[0];
  if (!item) throw new ApiError(502, "failed");
  if (item.error && /private|login|not found|unavailable/i.test(String(item.error))) throw new ApiError(403, "private");

  const video = pickVideo(item);
  if (!video || !isMediaUrl(video)) {
    console.warn("[instagram] no usable video URL in actor output:", JSON.stringify(item).slice(0, 500));
    throw new ApiError(502, "failed");
  }
  const data = {
    source: "instagram",
    title: (str(item.title, item.caption, item.description) || "Instagram reel").slice(0, 120),
    thumbnail: str(item.thumbnail, item.thumbnailUrl, item.thumbnail_url, item.displayUrl, item.cover) || "",
    duration: num(item.duration, item.videoDuration, item.video_duration),
    formats: [{ id: "video", type: "video", container: "MP4", label: "Original quality" }],
    _video: video,
  };
  cache.set(url, { at: Date.now(), data });
  return data;
}

export async function igInfo(url) {
  const { _video, ...pub } = await igResolve(url);
  return pub;
}

export async function igDownload(url) {
  const d = await igResolve(url);
  return { url: d._video, filename: safeName(d.title, "mp4") };
}

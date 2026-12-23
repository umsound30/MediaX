// YouTube via VidKraken (Apify actor). Flow: run actor -> poll pollUrl -> downloadUrl.
import { ApifyClient } from "apify-client";
import { ApiError, isMediaUrl, safeName } from "../utils/validate.js";

const ACTOR = process.env.YT_ACTOR || "vidkraken/youtube-video-audio-downloader-reliable";
const FORMATS = ["1080", "720", "480", "360", "audio"];
let client;
const apify = () => (client ??= new ApifyClient({ token: process.env.APIFY_TOKEN }));

export function ytFormats(audioOnly = false) {
  const all = [
    { id: "1080", type: "video", container: "MP4", label: "1080p" },
    { id: "720", type: "video", container: "MP4", label: "720p" },
    { id: "480", type: "video", container: "MP4", label: "480p" },
    { id: "360", type: "video", container: "MP4", label: "360p" },
    { id: "audio", type: "audio", container: "Audio", label: "Best available" },
  ];
  return audioOnly ? all.filter((f) => f.type === "audio") : all;
}

// Free metadata via YouTube oEmbed (no key, no billing). Duration isn't provided.
export async function ytInfo(url, audioOnly) {
  const r = await fetch("https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent(url), { signal: AbortSignal.timeout(8000) });
  if ([401, 403, 404].includes(r.status)) throw new ApiError(403, "private");
  if (!r.ok) throw new ApiError(502, "failed");
  const j = await r.json();
  return { source: "youtube", title: j.title, thumbnail: j.thumbnail_url, duration: null, formats: ytFormats(audioOnly) };
}

async function waitForFile(pollUrl) {
  const u = new URL(pollUrl);
  if (u.protocol !== "https:" || !/(^|\.)vidkraken\.com$/i.test(u.hostname)) throw new ApiError(502, "failed");
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    const r = await fetch(pollUrl, { signal: AbortSignal.timeout(10_000) });
    if (r.ok) {
      const j = await r.json();
      if (j.status === "COMPLETED" && j.downloadUrl) return j;
      if (j.status === "FAILED") throw new ApiError(502, "failed");
    }
    await new Promise((s) => setTimeout(s, 2000));
  }
  throw new ApiError(504, "server");
}

export async function ytDownload(url, format) {
  if (!FORMATS.includes(format)) throw new ApiError(400, "invalid");
  const run = await apify().actor(ACTOR).call({ url, format }, { waitSecs: 90 });
  const { items } = await apify().dataset(run.defaultDatasetId).listItems({ limit: 1 });
  const job = items[0];
  if (!job || job.error || !(job.pollUrl || job.downloadUrl)) throw new ApiError(502, "failed");
  const done = job.downloadUrl ? job : await waitForFile(job.pollUrl);
  if (!isMediaUrl(done.downloadUrl)) throw new ApiError(502, "failed");
  const ext = (new URL(done.downloadUrl).pathname.match(/\.(\w{2,4})$/) || [])[1] || (format === "audio" ? "m4a" : "mp4");
  return { url: done.downloadUrl, filename: safeName(job.title, ext) };
}

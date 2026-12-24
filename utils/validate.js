// URL validation, allowlists and small helpers. Nothing user-supplied is ever fetched
// unless it passes classify() (source pages) or isMediaUrl() (provider file hosts).
const YT_HOST = /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)$/i;
const IG_HOST = /^(www\.)?instagram\.com$/i;
const YT_ID = /^[\w-]{11}$/;
const IG_ID = /^[\w-]{5,40}$/;

export class ApiError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

// Returns null (invalid), {source:"unsupported"}, or {source, url} with a canonical URL.
export function classify(raw) {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  const parts = u.pathname.split("/").filter(Boolean);

  if (YT_HOST.test(u.hostname)) {
    const id = u.hostname.toLowerCase() === "youtu.be" ? parts[0]
      : u.pathname === "/watch" ? u.searchParams.get("v")
      : ["shorts", "live", "embed"].includes(parts[0]) ? parts[1] : null;
    return YT_ID.test(id || "") ? { source: "youtube", url: `https://www.youtube.com/watch?v=${id}` } : null;
  }
  if (IG_HOST.test(u.hostname)) {
    const i = parts.findIndex((p, n) => n < 2 && ["reel", "reels", "p"].includes(p));
    const id = i >= 0 ? parts[i + 1] : null;
    if (!IG_ID.test(id || "")) return null;
    return { source: "instagram", url: `https://www.instagram.com/${parts[i] === "p" ? "p" : "reel"}/${id}/` };
  }
  return { source: "unsupported" };
}

// Hosts we are willing to stream files from (provider CDNs only).
const MEDIA_HOSTS = [/(^|\.)vidkraken\.com$/i, /(^|\.)cdninstagram\.com$/i, /(^|\.)fbcdn\.net$/i, /(^|\.)apify\.com$/i, /(^|\.)apifyusercontent\.com$/i, /(^|\.)googlevideo\.com$/i, /(^|\.)s3[.-][a-z0-9-]+\.amazonaws\.com$/i, /(^|\.)s3\.amazonaws\.com$/i];
export function isMediaUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.port && MEDIA_HOSTS.some((r) => r.test(u.hostname));
  } catch { return false; }
}

export const safeName = (title, ext) =>
  (String(title || "media").replace(/[^\w\s.-]/g, "").trim().replace(/\s+/g, "-").slice(0, 80) || "media") + "." + ext;

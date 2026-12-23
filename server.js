import "dotenv/config";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import crypto from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ApiError, classify, isMediaUrl } from "./utils/validate.js";
import { ytInfo, ytDownload } from "./services/youtube.js";
import { igInfo, igDownload } from "./services/instagram.js";

if (!process.env.APIFY_TOKEN) console.warn("APIFY_TOKEN is not configured. The site will load, but processing is disabled.");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const origins = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);

app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: { directives: {
    "default-src": ["'self'"],
    "script-src": ["'self'", "'unsafe-inline'"],
    "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
    "font-src": ["https://fonts.gstatic.com"],
    "img-src": ["'self'", "data:", "https:"],
    "connect-src": ["'self'"],
    "upgrade-insecure-requests": null,
  } },
}));
app.use(cors({ origin: (o, cb) => cb(null, !o || origins.includes(o)) }));
app.use(express.json({ limit: "2kb" }));

const limit = (n) => rateLimit({ windowMs: 60_000, limit: n, standardHeaders: true, legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: "rate" }) });
app.use("/api/media", limit(30));
app.use("/api/media/download", limit(6)); // provider calls cost money

const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);
const files = new Map(); // token -> {url, filename, exp}
setInterval(() => { for (const [k, v] of files) if (v.exp < Date.now()) files.delete(k); }, 60_000).unref();

function parse(body) {
  if (body?.authorized !== true) throw new ApiError(403, "permission");
  const c = classify(body?.url);
  if (!c) throw new ApiError(400, "invalid");
  if (c.source === "unsupported") throw new ApiError(422, "unsupported");
  return c;
}

app.get("/api/health", (_req, res) => res.json({ ok: true, configured: Boolean(process.env.APIFY_TOKEN) }));

app.post("/api/media/info", wrap(async (req, res) => {
  const c = parse(req.body);
  const audioOnly = req.body.mode === "audio";
  if (audioOnly && c.source !== "youtube") throw new ApiError(422, "unsupported");
  res.json(c.source === "youtube" ? await ytInfo(c.url, audioOnly) : await igInfo(c.url));
}));

app.post("/api/media/download", wrap(async (req, res) => {
  const c = parse(req.body);
  const format = String(req.body.format || "");
  const out = c.source === "youtube" ? await ytDownload(c.url, format) : await igDownload(c.url);
  const token = crypto.randomBytes(16).toString("hex");
  files.set(token, { url: out.url, filename: out.filename, exp: Date.now() + 10 * 60_000 });
  res.json({ downloadUrl: `/api/media/file/${token}`, filename: out.filename });
}));

// Streams the provider file to the browser so the filename and download behaviour are consistent.
app.get("/api/media/file/:token", wrap(async (req, res) => {
  const f = files.get(req.params.token);
  if (!f || f.exp < Date.now() || !isMediaUrl(f.url)) throw new ApiError(404, "failed");
  const ac = new AbortController();
  res.on("close", () => ac.abort());
  let target = f.url, up;
  for (let hop = 0; hop < 4; hop++) {
    if (!isMediaUrl(target)) throw new ApiError(502, "failed");
    up = await fetch(target, { signal: ac.signal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(up.status)) break;
    const location = up.headers.get("location");
    if (!location) throw new ApiError(502, "failed");
    target = new URL(location, target).toString();
  }
  if (!up || !up.ok || !up.body || !isMediaUrl(up.url || target)) throw new ApiError(502, "failed");
  res.setHeader("Content-Type", up.headers.get("content-type") || "application/octet-stream");
  const len = up.headers.get("content-length");
  if (len) res.setHeader("Content-Length", len);
  res.setHeader("Content-Disposition", `attachment; filename="${f.filename.replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(f.filename)}`);
  res.setHeader("Cache-Control", "no-store");
  Readable.fromWeb(up.body).on("error", () => res.destroy()).pipe(res);
}));

app.use(express.static(path.join(__dirname, "frontend")));

app.use((err, _req, res, _next) => {
  if (res.headersSent) return res.destroy();
  if (err instanceof ApiError) return res.status(err.status).json({ error: err.code });
  console.error(err);
  res.status(500).json({ error: "server" });
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`MediaX running on http://localhost:${port}`));
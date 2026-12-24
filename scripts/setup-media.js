import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import ffmpegPath from "ffmpeg-static";
import ffprobe from "ffprobe-static";
if(process.env.VERCEL){console.log("Skipping media binary setup on Vercel; media processing runs on Render.");process.exit(0)}
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),".."),bin=path.join(root,"bin");
fs.mkdirSync(bin,{recursive:true});
function copy(src,name){if(!src||!fs.existsSync(src))throw new Error("Missing binary: "+src);const dst=path.join(bin,name);fs.copyFileSync(src,dst);fs.chmodSync(dst,0o755)}
copy(ffmpegPath,"ffmpeg");copy(ffprobe.path||ffprobe,"ffprobe");
const r=await fetch("https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux");
if(!r.ok)throw new Error("yt-dlp download failed: HTTP "+r.status);
const b=Buffer.from(await r.arrayBuffer());if(b.length<5000000)throw new Error("yt-dlp binary download incomplete");
const dst=path.join(bin,"yt-dlp");fs.writeFileSync(dst,b,{mode:0o755});fs.chmodSync(dst,0o755);
console.log("Installed yt-dlp, FFmpeg and FFprobe.");

import {spawn} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {ApiError,safeName} from "../utils/validate.js";
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),".."),BIN=path.join(ROOT,"bin");
const YTDLP=process.env.YTDLP_PATH||path.join(BIN,"yt-dlp"),FFMPEG_DIR=process.env.FFMPEG_DIR||BIN;
const AUDIO=new Set(["mp3","m4a","opus","wav","flac"]),VIDEO=new Set(["mp4","mkv","webm"]);
function run(args,timeout=90000){return new Promise((resolve,reject)=>{const p=spawn(YTDLP,["--ffmpeg-location",FFMPEG_DIR,"--js-runtimes","node","--remote-components","ejs:npm",...args],{stdio:["ignore","pipe","pipe"]});let out="",err="",done=false;const finish=(e,v)=>{if(done)return;done=true;clearTimeout(timer);e?reject(e):resolve(v)};const timer=setTimeout(()=>{p.kill("SIGKILL");finish(new ApiError(504,"server"))},timeout);p.stdout.on("data",d=>{out+=d;if(out.length>20000000)p.kill("SIGKILL")});p.stderr.on("data",d=>{err=(err+d).slice(-500000)});p.on("error",()=>finish(new ApiError(503,"setup")));p.on("close",c=>{if(c===0)return finish(null,out.trim());const m=err.toLowerCase();if(/\b(private video|this video is private|video is private|private post|this post is private|private account)\b/.test(m))return finish(new ApiError(403,"private"));if(/members.only|sign in|login required|log in to|authentication required|age.restricted/.test(m))return finish(new ApiError(403,"restricted"));if(/unsupported url/.test(m))return finish(new ApiError(422,"unsupported"));console.error("[yt-dlp]",err.slice(-1600));finish(new ApiError(502,"failed"))})})}
async function runYoutube(args,timeout=90000){
 const attempts=[
  {name:"default clients",extra:[]},
  {name:"web/mweb/tv clients",extra:["--extractor-args","youtube:player_client=web,mweb,tv"]},
  {name:"iOS client",extra:["--extractor-args","youtube:player_client=ios"]},
  {name:"IPv4 default clients",extra:["--force-ipv4"]}
 ];
 let last;
 for(const attempt of attempts){
  try{return await run([...attempt.extra,...args],Math.min(timeout,90000))}
  catch(e){
   if(!(e instanceof ApiError)||e.status!==502)throw e;
   last=e;
   console.warn("[yt-dlp] YouTube extraction failed with "+attempt.name+"; trying next fallback");
  }
 }
 throw last||new ApiError(502,"failed");
}
function makeFormats(d,audioOnly,source){const raw=d.formats||[],hs=[...new Set(raw.filter(f=>f.vcodec&&f.vcodec!=="none"&&Number(f.height)>0).map(f=>Number(f.height)))].sort((a,b)=>b-a),audio=raw.some(f=>f.acodec&&f.acodec!=="none"),out=[];if(source==="instagram"&&hs.length)hs.splice(1);if(!audioOnly)for(const h of hs)for(const c of VIDEO)out.push({id:"v"+h+"_"+c,type:"video",quality:h,container:c.toUpperCase(),label:source==="instagram"?"Original quality":h+"p"});if(audio||hs.length)for(const c of AUDIO)out.push({id:"a_"+c,type:"audio",container:c.toUpperCase(),label:c.toUpperCase()+" audio"});return out}
export async function mediaInfo(url,audioOnly=false){const source=new URL(url).hostname.toLowerCase().endsWith("instagram.com")?"instagram":"youtube",args=["--verbose","--dump-single-json","--skip-download","--no-check-formats","--no-warnings","--no-playlist","--",url],raw=source==="youtube"?await runYoutube(args):await run(args);let d;try{d=JSON.parse(raw)}catch{throw new ApiError(502,"failed")}if(d.entries||d._type==="playlist")throw new ApiError(422,"unsupported");const formats=makeFormats(d,audioOnly,source);if(!formats.length)throw new ApiError(502,"failed");return{source,title:String(d.title||"Media").slice(0,180),thumbnail:d.thumbnail||"",duration:Number(d.duration)||null,formats}}
export async function mediaDownload(url,id){if(typeof id!=="string"||id.length>40)throw new ApiError(400,"invalid");const info=await mediaInfo(url,false),f=info.formats.find(x=>x.id===id);if(!f)throw new ApiError(400,"invalid");const dir=await fs.promises.mkdtemp(path.join(os.tmpdir(),"vaeo-")),template=path.join(dir,"%(title).80s-%(id)s.%(ext)s"),args=["--no-warnings","--no-playlist","--no-progress","--socket-timeout","20","--retries","2","-o",template];if(f.type==="video"){const h=Number(f.quality),ext=f.container.toLowerCase();if(!Number.isInteger(h)||!VIDEO.has(ext))throw new ApiError(400,"invalid");args.push("-f","bestvideo[height<="+h+"]+bestaudio/best[height<="+h+"]","--merge-output-format",ext);if(ext!=="mkv")args.push("--remux-video",ext)}else{const ext=f.container.toLowerCase();if(!AUDIO.has(ext))throw new ApiError(400,"invalid");args.push("-f","bestaudio/best","-x","--audio-format",ext,"--audio-quality","0")}args.push("--",url);try{await (info.source==="youtube"?runYoutube(args,480000):run(args,480000));const names=await fs.promises.readdir(dir),name=names.find(n=>!n.endsWith(".part")&&!n.endsWith(".ytdl"));if(!name)throw new ApiError(502,"failed");const filepath=path.join(dir,name),st=await fs.promises.stat(filepath);if(!st.isFile()||st.size<1||st.size>1500000000)throw new ApiError(413,"failed");return{filepath,filename:safeName(info.title,path.extname(name).slice(1)||"bin")}}catch(e){await fs.promises.rm(dir,{recursive:true,force:true});throw e}}
export async function removeMediaFile(filepath){if(filepath?.startsWith(os.tmpdir()+path.sep))await fs.promises.rm(path.dirname(filepath),{recursive:true,force:true}).catch(()=>{})}

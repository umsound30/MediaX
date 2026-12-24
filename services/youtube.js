import {spawn} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {ApiError,safeName} from "../utils/validate.js";

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const BIN=path.join(ROOT,"bin");
const YTDLP=process.env.YTDLP_PATH||path.join(BIN,"yt-dlp");
const FFMPEG_DIR=process.env.FFMPEG_DIR||BIN;
const AUDIO=new Set(["mp3","m4a","opus","wav","flac"]);
const VIDEO=new Set(["mp4","mkv","webm"]);
const MIN_HEIGHT=360;
const MAX_HEIGHT=1080;

function run(args,timeout=36000) {
  return new Promise((resolve,reject)=>{
    const child=spawn(YTDLP,[
      "--ffmpeg-location",FFMPEG_DIR,
      "--js-runtimes","node",
      "--remote-components","ejs:npm",
      "--no-playlist",
      "--socket-timeout","8",
      "--retries","1",
      "--extractor-retries","1",
      ...args
    ],{stdio:["ignore","pipe","pipe"]});
    let stdout="",stderr="",settled=false;
    const finish=(error,value)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      error?reject(error):resolve(value);
    };
    const timer=setTimeout(()=>{
      child.kill("SIGKILL");
      finish(new ApiError(504,"server"));
    },timeout);
    child.stdout.on("data",chunk=>{
      stdout+=chunk;
      if(stdout.length>20_000_000){
        child.kill("SIGKILL");
        finish(new ApiError(502,"failed"));
      }
    });
    child.stderr.on("data",chunk=>{
      stderr=(stderr+chunk.toString()).slice(-16000);
      if(/http error (?:403|429)|too many requests|forbidden/i.test(stderr)) {
        console.warn("[youtube] Source temporarily rejected this request (403/429).");
        child.kill("SIGKILL");
        finish(new ApiError(503,"youtube_import"));
      }
    });
    child.on("error",()=>finish(new ApiError(503,"setup")));
    child.on("close",code=>{
      if(code===0)return finish(null,stdout.trim());
      const message=stderr.toLowerCase();
      if(/\b(private video|this video is private|video is private)\b/.test(message))
        return finish(new ApiError(403,"private"));
      if(/members.only|sign in|login required|log in to|authentication required|age.restricted/.test(message))
        return finish(new ApiError(403,"restricted"));
      if(/unsupported url/.test(message))
        return finish(new ApiError(422,"unsupported"));
      if(/http error 429|too many requests|http error 403|forbidden/.test(message))
        console.warn("[youtube] The source rejected the request (403/429).");
      else
        console.error("[youtube] Extraction failed:",stderr.slice(-2500));
      finish(new ApiError(502,"failed"));
    });
  });
}

function makeFormats(data,audioOnly=false) {
  const raw=Array.isArray(data.formats)?data.formats:[];
  const heights=[...new Set(raw
    .filter(item=>item.vcodec&&item.vcodec!=="none"&&Number(item.height)>=MIN_HEIGHT&&Number(item.height)<=MAX_HEIGHT)
    .map(item=>Number(item.height)))]
    .sort((a,b)=>b-a);
  const hasAudio=raw.some(item=>item.acodec&&item.acodec!=="none");
  const formats=[];
  if(!audioOnly) {
    for(const height of heights) {
      for(const container of VIDEO) {
        formats.push({
          id:"v"+height+"_"+container,
          type:"video",
          quality:height,
          container:container.toUpperCase(),
          label:height+"p"
        });
      }
    }
  }
  if(hasAudio||heights.length) {
    for(const container of AUDIO) {
      formats.push({
        id:"a_"+container,
        type:"audio",
        container:container.toUpperCase(),
        label:container.toUpperCase()+" audio"
      });
    }
  }
  return formats;
}

export async function getYoutubeInfo(url,audioOnly=false) {
  const raw=await run([
    "--dump-single-json",
    "--skip-download",
    "--no-check-formats",
    "--",
    url
  ],36000);
  let data;
  try{data=JSON.parse(raw);}catch{throw new ApiError(502,"failed");}
  if(data.entries||data._type==="playlist")throw new ApiError(422,"unsupported");
  const formats=makeFormats(data,audioOnly);
  if(!formats.length)throw new ApiError(422,"unsupported");
  return {
    source:"youtube",
    title:String(data.title||"Media").slice(0,180),
    thumbnail:data.thumbnail||"",
    duration:Number(data.duration)||null,
    formats
  };
}

export async function downloadYoutube(url,id,title,knownInfo) {
  if(typeof id!=="string"||id.length>40)throw new ApiError(400,"invalid");
  const info=knownInfo||await getYoutubeInfo(url,false);
  const format=info.formats.find(item=>item.id===id);
  if(!format)throw new ApiError(400,"invalid");

  const directory=await fs.promises.mkdtemp(path.join(os.tmpdir(),"vaeo-youtube-"));
  const template=path.join(directory,"%(title).80s-%(id)s.%(ext)s");
  const args=["--no-progress","-o",template];

  if(format.type==="video") {
    const height=Number(format.quality);
    const extension=format.container.toLowerCase();
    if(!Number.isInteger(height)||height<MIN_HEIGHT||height>MAX_HEIGHT||!VIDEO.has(extension))
      throw new ApiError(400,"invalid");
    args.push(
      "-f","bestvideo[height<="+height+"]+bestaudio/best[height<="+height+"]",
      "--merge-output-format",extension
    );
    if(extension!=="mkv")args.push("--remux-video",extension);
  } else {
    const extension=format.container.toLowerCase();
    if(!AUDIO.has(extension))throw new ApiError(400,"invalid");
    args.push("-f","bestaudio/best","-x","--audio-format",extension,"--audio-quality","0");
  }

  try {
    await run([...args,"--",url],480000);
    const names=await fs.promises.readdir(directory);
    const filename=names.find(name=>!name.endsWith(".part")&&!name.endsWith(".ytdl"));
    if(!filename)throw new ApiError(502,"failed");
    const filepath=path.join(directory,filename);
    const stat=await fs.promises.stat(filepath);
    if(!stat.isFile()||stat.size<1||stat.size>1_500_000_000)
      throw new ApiError(413,"failed");
    return {
      filepath,
      filename:safeName(title||info.title,path.extname(filename).slice(1)||"bin")
    };
  } catch(error) {
    await fs.promises.rm(directory,{recursive:true,force:true});
    throw error;
  }
}

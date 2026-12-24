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

/* Shared process runner. Instagram keeps its existing yt-dlp flow. */
function run(args,timeout=90000) {
  return new Promise((resolve,reject)=>{
    const child=spawn(YTDLP,[
      "--ffmpeg-location",FFMPEG_DIR,
      "--js-runtimes","node",
      "--remote-components","ejs:npm",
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
      if(stdout.length>20_000_000)child.kill("SIGKILL");
    });
    child.stderr.on("data",chunk=>{
      stderr=(stderr+chunk.toString()).slice(-500000);
    });
    child.on("error",()=>finish(new ApiError(503,"setup")));
    child.on("close",code=>{
      if(code===0)return finish(null,stdout.trim());
      const message=stderr.toLowerCase();
      if(/\b(private video|this video is private|video is private|private post|this post is private|private account)\b/.test(message))
        return finish(new ApiError(403,"private"));
      if(/members.only|sign in|login required|log in to|authentication required|age.restricted/.test(message))
        return finish(new ApiError(403,"restricted"));
      if(/unsupported url/.test(message))return finish(new ApiError(422,"unsupported"));
      console.error("[yt-dlp Instagram]",stderr.slice(-1600));
      finish(new ApiError(502,"failed"));
    });
  });
}

/*
 * YouTube-only pipeline.
 * Do not cycle through every YouTube client: Render currently receives
 * upstream 403/429 responses and the old fallback chain caused ~120s waits.
 * Two bounded, explicit client attempts keep metadata requests responsive.
 */
function runYoutubeOnce(args,timeout) {
  return new Promise((resolve,reject)=>{
    const child=spawn(YTDLP,[
      "--ffmpeg-location",FFMPEG_DIR,
      "--js-runtimes","node",
      "--remote-components","ejs:npm",
      "--no-playlist",
      "--verbose",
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
      console.error("[youtube] Attempt timed out; yt-dlp diagnostics:",stderr.slice(-5000));
      child.kill("SIGKILL");
      finish(new ApiError(504,"failed"));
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
        console.warn("[youtube] YouTube upstream rejected the request (403/429).");
      else
        console.error("[youtube] Extraction failed; yt-dlp diagnostics:",stderr.slice(-5000));
      finish(new ApiError(502,"failed"));
    });
  });
}

async function runYoutube(args,{timeout=36000}={}) {
  /*
   * YouTube-only client fallback sequence.
   * Start with yt-dlp's current default client selection, then try clients
   * that can expose a player response on different network environments.
   * Keep attempts bounded so the API does not sit open indefinitely.
   */
  const clients=[
    ["default",[]],
    ["tv_embedded",["--extractor-args","youtube:player_client=tv_embedded"]],
    ["mweb",["--extractor-args","youtube:player_client=mweb"]],
    ["ios",["--extractor-args","youtube:player_client=ios"]]
  ];
  let lastError;
  const perAttempt=Math.max(7000,Math.floor(timeout/clients.length));
  for(const [name,clientArgs] of clients) {
    try {
      return await runYoutubeOnce([...clientArgs,...args],perAttempt);
    } catch(error) {
      if(!(error instanceof ApiError)||![502,504].includes(error.status))throw error;
      lastError=error;
      console.warn("[youtube] Client attempt failed:",name);
    }
  }
  throw lastError||new ApiError(502,"failed");
}

function makeYoutubeFormats(data,audioOnly) {
  const raw=Array.isArray(data.formats)?data.formats:[];
  const heights=[...new Set(raw
    .filter(item=>item.vcodec&&item.vcodec!=="none"&&Number(item.height)>0)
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

function makeInstagramFormats(data,audioOnly) {
  const raw=data.formats||[];
  const heights=[...new Set(raw
    .filter(item=>item.vcodec&&item.vcodec!=="none"&&Number(item.height)>0)
    .map(item=>Number(item.height)))]
    .sort((a,b)=>b-a);
  const hasAudio=raw.some(item=>item.acodec&&item.acodec!=="none");
  const formats=[];
  if(heights.length)heights.splice(1);
  if(!audioOnly) {
    for(const height of heights) {
      for(const container of VIDEO) {
        formats.push({
          id:"v"+height+"_"+container,
          type:"video",
          quality:height,
          container:container.toUpperCase(),
          label:"Original quality"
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

async function getYoutubeInfo(url,audioOnly=false) {
  const args=[
    "--dump-single-json",
    "--skip-download",
    "--no-check-formats",
    "--",
    url
  ];
  const raw=await runYoutube(args,{timeout:36000});
  let data;
  try{data=JSON.parse(raw);}catch{throw new ApiError(502,"failed");}
  if(data.entries||data._type==="playlist")throw new ApiError(422,"unsupported");
  const formats=makeYoutubeFormats(data,audioOnly);
  if(!formats.length)throw new ApiError(502,"failed");
  return {
    source:"youtube",
    title:String(data.title||"Media").slice(0,180),
    thumbnail:data.thumbnail||"",
    duration:Number(data.duration)||null,
    formats
  };
}

async function downloadYoutube(url,id,title,knownInfo) {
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
    if(!Number.isInteger(height)||!VIDEO.has(extension))throw new ApiError(400,"invalid");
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
    // Downloads need a longer total deadline than metadata. Keep only two
    // client attempts and cap the combined extraction/download time.
    await runYoutube([...args,"--",url],{timeout:480000});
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

export async function mediaInfo(url,audioOnly=false) {
  const source=new URL(url).hostname.toLowerCase().endsWith("instagram.com")?"instagram":"youtube";
  if(source==="youtube")return getYoutubeInfo(url,audioOnly);

  const args=[
    "--dump-single-json",
    "--skip-download",
    "--no-check-formats",
    "--no-warnings",
    "--no-playlist",
    "--",
    url
  ];
  const raw=await run(args);
  let data;
  try{data=JSON.parse(raw);}catch{throw new ApiError(502,"failed");}
  if(data.entries||data._type==="playlist")throw new ApiError(422,"unsupported");
  const formats=makeInstagramFormats(data,audioOnly);
  if(!formats.length)throw new ApiError(502,"failed");
  return {
    source:"instagram",
    title:String(data.title||"Media").slice(0,180),
    thumbnail:data.thumbnail||"",
    duration:Number(data.duration)||null,
    formats
  };
}

export async function mediaDownload(url,id) {
  if(typeof id!=="string"||id.length>40)throw new ApiError(400,"invalid");
  const info=await mediaInfo(url,false);
  const format=info.formats.find(item=>item.id===id);
  if(!format)throw new ApiError(400,"invalid");
  if(info.source==="youtube")return downloadYoutube(url,id,info.title,info);

  const directory=await fs.promises.mkdtemp(path.join(os.tmpdir(),"vaeo-"));
  const template=path.join(directory,"%(title).80s-%(id)s.%(ext)s");
  const args=[
    "--no-warnings","--no-playlist","--no-progress",
    "--socket-timeout","20","--retries","2","-o",template
  ];
  if(format.type==="video") {
    const height=Number(format.quality);
    const extension=format.container.toLowerCase();
    if(!Number.isInteger(height)||!VIDEO.has(extension))throw new ApiError(400,"invalid");
    args.push("-f","bestvideo[height<="+height+"]+bestaudio/best[height<="+height+"]","--merge-output-format",extension);
    if(extension!=="mkv")args.push("--remux-video",extension);
  } else {
    const extension=format.container.toLowerCase();
    if(!AUDIO.has(extension))throw new ApiError(400,"invalid");
    args.push("-f","bestaudio/best","-x","--audio-format",extension,"--audio-quality","0");
  }
  args.push("--",url);
  try {
    await run(args,480000);
    const names=await fs.promises.readdir(directory);
    const filename=names.find(name=>!name.endsWith(".part")&&!name.endsWith(".ytdl"));
    if(!filename)throw new ApiError(502,"failed");
    const filepath=path.join(directory,filename);
    const stat=await fs.promises.stat(filepath);
    if(!stat.isFile()||stat.size<1||stat.size>1_500_000_000)
      throw new ApiError(413,"failed");
    return {
      filepath,
      filename:safeName(info.title,path.extname(filename).slice(1)||"bin")
    };
  } catch(error) {
    await fs.promises.rm(directory,{recursive:true,force:true});
    throw error;
  }
}

export async function removeMediaFile(filepath) {
  if(filepath?.startsWith(os.tmpdir()+path.sep))
    await fs.promises.rm(path.dirname(filepath),{recursive:true,force:true}).catch(()=>{});
}

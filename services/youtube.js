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
const MAX_BYTES=1_500_000_000;
const MAX_HEIGHT=1080;
const VIDEO_FORMATS=new Set(["mp4"]);
const AUDIO_FORMATS=new Set(["mp3"]);

function runYtDlp(args,timeout=90000,maxOutput=12_000_000){
  return new Promise((resolve,reject)=>{
    const child=spawn(YTDLP,["--ffmpeg-location",FFMPEG_DIR,"--js-runtimes","node","--remote-components","ejs:npm",...args],{stdio:["ignore","pipe","pipe"]});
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
      stdout+=chunk.toString();
      if(stdout.length>maxOutput){
        child.kill("SIGKILL");
        finish(new ApiError(413,"failed"));
      }
    });
    child.stderr.on("data",chunk=>{stderr=(stderr+chunk.toString()).slice(-120000);});
    child.on("error",()=>finish(new ApiError(503,"setup")));
    child.on("close",code=>{
      if(code===0)return finish(null,stdout.trim());
      const message=stderr.toLowerCase();
      // Sanitized diagnostics distinguish actual restrictions from generic verification failures.
      const diagnostic=stderr.slice(-2400).replace(/https?:\/\/[^\s]+/g,"[url]");
      console.warn("[yt-dlp YouTube diagnostic]",JSON.stringify({
        category:/\b(private video|this video is private|video is private|private account)\b/.test(message)?"private":
          /sign in to confirm (?:you are|you're|you’re) not a bot|confirm (?:you are|you're|you’re) not a bot|not a bot|unusual traffic|automated queries|verification required/.test(message)?"verification":
          /members.only|sign in|login required|log in to|authentication required|age.restricted|confirm your age/.test(message)?"restricted":"other",
        exitCode:code,
        stderr:diagnostic
      }));
      if(/\b(private video|this video is private|video is private|private account)\b/.test(message))
        return finish(new ApiError(403,"private"));
      if(/sign in to confirm (?:you are|you're|you’re) not a bot|confirm (?:you are|you're|you’re) not a bot|not a bot|unusual traffic|automated queries|verification required/.test(message))
        return finish(new ApiError(503,"youtube_verification"));
      if(/members.only|sign in|login required|log in to|authentication required|age.restricted|confirm your age/.test(message))
        return finish(new ApiError(403,"restricted"));
      if(/unsupported url/.test(message))return finish(new ApiError(422,"unsupported"));
      if(/requested format is not available|no video formats found/.test(message))
        return finish(new ApiError(422,"youtube_import"));
      console.error("[yt-dlp YouTube]",stderr.slice(-1600));
      finish(new ApiError(502,"youtube_import"));
    });
  });
}

function makeInfo(data,audioOnly){
  if(data.entries||data._type==="playlist")throw new ApiError(422,"unsupported");
  const raw=Array.isArray(data.formats)?data.formats:[];
  const heights=[...new Set(raw
    .filter(item=>item.vcodec&&item.vcodec!=="none"&&Number(item.height)>0&&Number(item.height)<=MAX_HEIGHT)
    .map(item=>Number(item.height)))]
    .sort((a,b)=>b-a);
  const hasAudio=raw.some(item=>item.acodec&&item.acodec!=="none")||heights.length>0;
  const formats=[];
  if(!audioOnly){
    for(const height of heights){
      formats.push({
        id:"v"+height+"_mp4",
        type:"video",
        quality:height,
        container:"MP4",
        label:height+"p"
      });
    }
  }
  if(hasAudio){
    formats.push({id:"a_mp3",type:"audio",container:"MP3",label:"MP3 audio"});
  }
  if(!formats.length)throw new ApiError(422,"youtube_import");
  return {
    source:"youtube",
    title:String(data.title||"YouTube video").slice(0,180),
    thumbnail:typeof data.thumbnail==="string"?data.thumbnail:"",
    duration:Number(data.duration)||null,
    formats
  };
}

export async function getYoutubeInfo(url,audioOnly=false){
  const raw=await runYtDlp([
    "--dump-single-json",
    "--skip-download",
    "--no-warnings",
    "--no-playlist",
    "--no-check-formats",
    "--",
    url
  ],90000,20_000_000);
  let data;
  try{data=JSON.parse(raw);}catch{throw new ApiError(502,"youtube_import");}
  return makeInfo(data,audioOnly);
}

export async function downloadYoutube(url,id,title,details){
  const info=details||await getYoutubeInfo(url,false);
  const format=info.formats.find(item=>item.id===id);
  if(!format)throw new ApiError(400,"invalid");

  if(format.type==="video"){
    const height=Number(format.quality);
    if(!Number.isInteger(height)||height<1||height>MAX_HEIGHT||!VIDEO_FORMATS.has(String(format.container).toLowerCase()))
      throw new ApiError(400,"invalid");
  }else if(format.type==="audio"){
    if(!AUDIO_FORMATS.has(String(format.container).toLowerCase()))throw new ApiError(400,"invalid");
  }else{
    throw new ApiError(400,"invalid");
  }

  const directory=await fs.promises.mkdtemp(path.join(os.tmpdir(),"vaeo-youtube-"));
  const template=path.join(directory,"%(title).80s-%(id)s.%(ext)s");
  const args=[
    "--no-warnings",
    "--no-playlist",
    "--no-progress",
    "--no-part",
    "--socket-timeout","20",
    "--retries","2",
    "-o",template
  ];

  if(format.type==="video"){
    const height=Number(format.quality);
    const extension=format.container.toLowerCase();
    if(!Number.isInteger(height)||height<1||height>MAX_HEIGHT||!VIDEO_FORMATS.has(extension))
      throw new ApiError(400,"invalid");
    args.push(
      "-f",
      "bestvideo[height<="+height+"]+bestaudio/best[height<="+height+"]",
      "--merge-output-format","mp4"
    );
  }else if(format.type==="audio"){
    const extension=format.container.toLowerCase();
    if(!AUDIO_FORMATS.has(extension))throw new ApiError(400,"invalid");
    args.push("-f","bestaudio/best","-x","--audio-format","mp3","--audio-quality","0");
  }else{
    throw new ApiError(400,"invalid");
  }

  args.push("--",url);
  try{
    await runYtDlp(args,480000,2_000_000);
    const names=await fs.promises.readdir(directory);
    const filename=names.find(name=>!name.endsWith(".part")&&!name.endsWith(".ytdl"));
    if(!filename)throw new ApiError(502,"failed");
    const filepath=path.join(directory,filename);
    const stat=await fs.promises.stat(filepath);
    if(!stat.isFile()||stat.size<1||stat.size>MAX_BYTES)
      throw new ApiError(413,"failed");
    return {
      filepath,
      filename:safeName(title||info.title,path.extname(filename).slice(1)||"mp4")
    };
  }catch(error){
    await fs.promises.rm(directory,{recursive:true,force:true});
    throw error;
  }
}

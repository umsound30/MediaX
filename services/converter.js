import {spawn} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {fileURLToPath} from "node:url";
import {ApiError,safeName} from "../utils/validate.js";

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const FFMPEG=process.env.FFMPEG_PATH||path.join(ROOT,"bin","ffmpeg");
const VIDEO=new Set(["mp4","mkv","webm"]);
const AUDIO=new Set(["mp3","m4a","opus","wav","flac"]);

function execute(args,timeout=600000){
  return new Promise((resolve,reject)=>{
    const child=spawn(FFMPEG,args,{stdio:["ignore","ignore","pipe"]});
    let stderr="",settled=false;
    const finish=(err,value)=>{if(settled)return;settled=true;clearTimeout(timer);err?reject(err):resolve(value)};
    const timer=setTimeout(()=>{child.kill("SIGKILL");finish(new ApiError(504,"failed"))},timeout);
    child.stderr.on("data",b=>{stderr=(stderr+b.toString()).slice(-8000)});
    child.on("error",()=>finish(new ApiError(503,"setup")));
    child.on("close",code=>{
      if(code===0)return finish(null,true);
      console.error("[youtube-import] FFmpeg conversion failed:",stderr.slice(-2500));
      finish(new ApiError(422,"conversion"));
    });
  });
}

export async function convertUploadedMedia(file,format){
  if(!file?.path||!file.size){if(file?.path)await fs.promises.rm(file.path,{force:true});throw new ApiError(400,"invalid");}
  const ext=String(format||"").toLowerCase();
  const isAudio=AUDIO.has(ext);
  if(!isAudio&&!VIDEO.has(ext)){await fs.promises.rm(file.path,{force:true});throw new ApiError(400,"invalid");}
  const dir=await fs.promises.mkdtemp(path.join(os.tmpdir(),"vaeo-import-"));
  const output=path.join(dir,"converted."+ext);
  try{
    const args=["-hide_banner","-loglevel","error","-y","-i",file.path,"-map_metadata","-1"];
    if(isAudio){
      args.push("-vn");
      const codecs={mp3:["-c:a","libmp3lame","-q:a","2"],m4a:["-c:a","aac","-b:a","192k"],opus:["-c:a","libopus","-b:a","160k"],wav:["-c:a","pcm_s16le"],flac:["-c:a","flac"]};
      args.push(...codecs[ext]);
    }else if(ext==="mp4"){
      args.push("-c:v","libx264","-preset","veryfast","-crf","23","-c:a","aac","-b:a","160k","-movflags","+faststart");
    }else if(ext==="mkv"){
      args.push("-c:v","libx264","-preset","veryfast","-crf","23","-c:a","aac","-b:a","160k");
    }else{
      args.push("-c:v","libvpx-vp9","-deadline","realtime","-cpu-used","5","-c:a","libopus","-b:a","128k");
    }
    args.push(output);
    await execute(args);
    const stat=await fs.promises.stat(output);
    if(!stat.isFile()||stat.size<1||stat.size>1_000_000_000)throw new ApiError(413,"failed");
    const base=path.parse(file.originalname||"media").name;
    return {filepath:output,filename:safeName(base,ext)};
  }catch(error){
    await fs.promises.rm(dir,{recursive:true,force:true});
    throw error;
  }finally{
    await fs.promises.rm(file.path,{force:true}).catch(()=>{});
  }
}

export async function removeConvertedFile(filepath){
  if(filepath?.startsWith(path.join(os.tmpdir(),"vaeo-import-")+path.sep))
    await fs.promises.rm(path.dirname(filepath),{recursive:true,force:true}).catch(()=>{});
}

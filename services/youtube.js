import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import {ApiError,safeName} from "../utils/validate.js";

const ACTOR_URL="https://api.apify.com/v2/acts/streamers~youtube-video-downloader/run-sync-get-dataset-items";
const MAX_BYTES=1_500_000_000;
const CACHE_TTL=8*60*1000;
const cache=new Map();

function getCached(url) {
  const value=cache.get(url);
  if(!value||value.expires<Date.now()){cache.delete(url);return null;}
  return value;
}

async function runActor(url) {
  const token=process.env.APIFY_TOKEN;
  if(!token)throw new ApiError(503,"setup");
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),27000);
  try {
    const response=await fetch(ACTOR_URL+"?token="+encodeURIComponent(token)+"&timeout=22",{
      method:"POST",
      headers:{"Content-Type":"application/json","Accept":"application/json"},
      body:JSON.stringify({
        videos:[{url}],
        storeInKVStore:true,
        preferredQuality:"1080p",
        preferredFormat:"mp4",
        filenameTemplateParts:["title"]
      }),
      signal:controller.signal
    });
    if(!response.ok) {
      const body=(await response.text()).slice(0,1200);
      console.error("[apify] Actor request failed:",response.status,body);
      if(response.status===401||response.status===403)throw new ApiError(503,"setup");
      if(response.status===408||body.includes("TIMED-OUT")||body.includes("run-failed"))throw new ApiError(504,"youtube_import");
      if(response.status===429)throw new ApiError(503,"youtube_import");
      throw new ApiError(502,"failed");
    }
    const items=await response.json();
    if(!Array.isArray(items)||!items.length)throw new ApiError(502,"failed");
    const item=items.find(value=>value&&typeof value==="object")||{};
    if(item.error||item.status==="failed"||item.success===false) {
      console.warn("[apify] Actor could not process this video:",String(item.error||item.message||"unavailable").slice(0,300));
      throw new ApiError(422,"youtube_import");
    }
    return item;
  } catch(error) {
    if(error instanceof ApiError)throw error;
    if(error.name==="AbortError")throw new ApiError(504,"youtube_import");
    console.error("[apify] Request error:",error.message);
    throw new ApiError(502,"failed");
  } finally {
    clearTimeout(timer);
  }
}

export async function getYoutubeInfo(url,audioOnly=false) {
  let cached=getCached(url);
  if(!cached) {
    const item=await runActor(url);
    const title=String(item.title||item.videoTitle||item.name||"YouTube video").slice(0,180);
    const videoUrl=typeof item.downloadedFileUrl==="string"?item.downloadedFileUrl:null;
    const audioUrl=typeof item.audioOnlyUrl==="string"?item.audioOnlyUrl:null;
    const thumbnail=typeof item.thumbnail==="string"?item.thumbnail:
      typeof item.thumbnailUrl==="string"?item.thumbnailUrl:"";
    const quality=String(item.quality||item.resolution||"1080p");
    cached={item,title,videoUrl,audioUrl,thumbnail,quality,expires:Date.now()+CACHE_TTL};
    cache.set(url,cached);
  }
  const formats=[];
  if(!audioOnly&&cached.videoUrl) {
    formats.push({id:"v1080_mp4",type:"video",quality:1080,container:"MP4",label:cached.quality+" (up to 1080p)"});
  }
  if(cached.audioUrl) {
    formats.push({id:"a_original",type:"audio",container:"M4A",label:"Available audio"});
  }
  if(!formats.length)throw new ApiError(422,"youtube_import");
  return {
    source:"youtube",
    title:cached.title,
    thumbnail:cached.thumbnail,
    duration:Number(cached.item.duration||cached.item.durationSeconds)||null,
    formats
  };
}

async function saveRemoteFile(url,directory,filename) {
  let parsed;
  try{parsed=new URL(url);}catch{throw new ApiError(502,"failed");}
  if(parsed.protocol!=="https:")throw new ApiError(502,"failed");
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),240000);
  try {
    const response=await fetch(parsed,{signal:controller.signal,redirect:"follow"});
    if(!response.ok||!response.body)throw new ApiError(502,"failed");
    const declared=Number(response.headers.get("content-length")||0);
    if(declared>MAX_BYTES)throw new ApiError(413,"failed");
    const filepath=path.join(directory,filename);
    let received=0;
    const limiter=new (await import("node:stream")).Transform({
      transform(chunk,_encoding,callback){
        received+=chunk.length;
        if(received>MAX_BYTES)return callback(new ApiError(413,"failed"));
        callback(null,chunk);
      }
    });
    await pipeline(Readable.fromWeb(response.body),limiter,fs.createWriteStream(filepath,{flags:"wx"}));
    if(received<1)throw new ApiError(502,"failed");
    return filepath;
  } catch(error) {
    if(error instanceof ApiError)throw error;
    if(error.name==="AbortError")throw new ApiError(504,"server");
    throw new ApiError(502,"failed");
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadYoutube(url,id,title) {
  const cached=getCached(url);
  if(!cached)throw new ApiError(409,"youtube_import");
  let remote,extension;
  if(id==="v1080_mp4"){remote=cached.videoUrl;extension="mp4";}
  else if(id==="a_original"){remote=cached.audioUrl;extension="m4a";}
  else throw new ApiError(400,"invalid");
  if(!remote)throw new ApiError(422,"youtube_import");
  const directory=await fs.promises.mkdtemp(path.join(os.tmpdir(),"vaeo-apify-"));
  try {
    const filepath=await saveRemoteFile(remote,directory,"media."+extension);
    return {filepath,filename:safeName(title||cached.title,extension)};
  } catch(error) {
    await fs.promises.rm(directory,{recursive:true,force:true});
    throw error;
  }
}

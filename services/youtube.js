import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {Readable,Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import {ApiError,safeName,isMediaUrl} from "../utils/validate.js";

const API="https://api.apify.com/v2";
const DEFAULT_ACTOR="streamers~youtube-video-downloader";
const QUALITY_OPTIONS=new Set(["144p","240p","360p","480p","720p","1080p","1440p","2160p"]);
function actorId(){
  let value=String(process.env.YT_ACTOR||DEFAULT_ACTOR).trim();
  if(value.startsWith("https://")||value.startsWith("http://")){
    try{
      const parsed=new URL(value);
      const host=parsed.hostname.toLowerCase();
      if(host!=="apify.com"&&!host.endsWith(".apify.com"))throw new Error("invalid actor URL");
      value=parsed.pathname.split("/").filter(Boolean).slice(0,2).join("~");
    }catch{throw new ApiError(503,"setup");}
  }
  value=value.split("/").filter(Boolean).join("~");
  if(!value||[...value].some(ch=>!/[a-zA-Z0-9_~-]/.test(ch)))throw new ApiError(503,"setup");
  return value;
}
function preferredQuality(){
  const value=(process.env.YT_PREFERRED_QUALITY||"1080p").trim();
  return QUALITY_OPTIONS.has(value)?value:"1080p";
}
const MAX_BYTES=1_500_000_000;
const CACHE_TTL=8*60*1000;
const JOB_TTL=12*60*1000;
const jobs=new Map();
const cache=new Map();
const active=new Map();

// Log configuration presence only; never print or expose the secret value.
console.info("[apify] APIFY_TOKEN configured:",Boolean(String(process.env.APIFY_TOKEN||"").trim()));
console.info("[apify] YT_ACTOR configuration valid:",(()=>{try{actorId();return true;}catch{return false;}})());

function token(){const value=String(process.env.APIFY_TOKEN||"").trim();if(!value)throw new ApiError(503,"setup");return value;}
function apiUrl(pathname){return API+pathname+(pathname.includes("?")?"&":"?")+"token="+encodeURIComponent(token());}
function getCached(url){const value=cache.get(url);if(!value||value.expires<Date.now()){cache.delete(url);return null;}return value;}
function normalizeItem(items){
  if(!Array.isArray(items)||!items.length)throw new ApiError(422,"youtube_import");
  const root=items.find(v=>v&&typeof v==="object"&&(v.downloadedFileUrl||v.videoUrl||v.downloadUrl||v.audioOnlyUrl||v.audioUrl))||items.find(v=>v&&typeof v==="object")||{};
  const item=root.result&&typeof root.result==="object"?{...root,...root.result}:root;
  const videoUrl=[item.downloadedFileUrl,item.videoUrl,item.downloadUrl].find(v=>typeof v==="string"&&/^https:\/\//i.test(v))||null;
  const audioUrl=[item.audioOnlyUrl,item.audioUrl].find(v=>typeof v==="string"&&/^https:\/\//i.test(v))||null;
  const thumbnail=typeof item.thumbnail==="string"?item.thumbnail:typeof item.thumbnailUrl==="string"?item.thumbnailUrl:"";
  const title=String(item.title||item.videoTitle||item.name||"YouTube video").slice(0,180);
  const quality=String(item.quality||item.resolution||"Available quality");
  const duration=Number(item.duration||item.durationSeconds)||null;
  if(!videoUrl&&!audioUrl)throw new ApiError(422,"youtube_import");
  for(const url of [videoUrl,audioUrl])if(url&&!isMediaUrl(url))throw new ApiError(502,"failed");
  return {item,title,videoUrl,audioUrl,thumbnail,quality,duration,expires:Date.now()+CACHE_TTL};
}
function toInfo(value,audioOnly){
  const formats=[];
  if(!audioOnly&&value.videoUrl)formats.push({id:"v1080_mp4",type:"video",quality:1080,container:"MP4",label:value.quality});
  if(value.audioUrl)formats.push({id:"a_original",type:"audio",container:"M4A",label:"Available audio"});
  if(!formats.length)throw new ApiError(422,"youtube_import");
  return {source:"youtube",title:value.title,thumbnail:value.thumbnail,duration:value.duration,formats};
}
async function fetchJson(url,options={},timeout=12000){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeout);
  try{
    const response=await fetch(url,{...options,signal:controller.signal,headers:{Accept:"application/json",...(options.headers||{})}});
    const raw=await response.text();
    let body={};try{body=raw?JSON.parse(raw):{};}catch{}
    if(!response.ok){
      const detail=JSON.stringify(body).slice(0,700);
      console.error("[apify] HTTP "+response.status+": "+detail);
      if(response.status===401||response.status===403){console.error("[apify] authentication/permission rejected (HTTP "+response.status+"). Check the server token and Apify account permissions.");throw new ApiError(502,"youtube_import");}
      if(response.status===429)throw new ApiError(503,"youtube_import");
      throw new ApiError(502,"youtube_import");
    }
    return body;
  }catch(error){
    if(error instanceof ApiError)throw error;
    if(error.name==="AbortError")throw new ApiError(504,"youtube_import");
    console.error("[apify] API request failed:",error.message);
    throw new ApiError(502,"youtube_import");
  }finally{clearTimeout(timer);}
}
export async function startYoutubeInfo(url,audioOnly=false){
  const cached=getCached(url);
  if(cached)return {status:"complete",data:toInfo(cached,audioOnly)};
  const existing=active.get(url);
  if(existing&&jobs.has(existing))return {status:"processing",jobId:existing};
  const input={
    videos:[{url}],
    storeInKVStore:true,
    preferredQuality:preferredQuality(),
    preferredFormat:"mp4",
    filenameTemplateParts:["title"]
  };
  const run=await fetchJson(apiUrl("/acts/"+encodeURIComponent(actorId())+"/runs?timeout=300"),{
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify(input)
  },12000);
  const runData=run.data||run;
  if(!runData.id)throw new ApiError(502,"youtube_import");
  console.info("[apify] started YouTube actor run",runData.id,"using",actorId());
  const jobId=crypto.randomUUID();
  jobs.set(jobId,{id:jobId,runId:runData.id,url,audioOnly,created:Date.now(),lastPoll:0,polling:null,status:"RUNNING"});
  active.set(url,jobId);
  return {status:"processing",jobId};
}
export async function getYoutubeInfoJob(jobId){
  const job=jobs.get(jobId);
  if(!job||Date.now()-job.created>JOB_TTL){jobs.delete(jobId);throw new ApiError(404,"youtube_import");}
  if(job.status==="SUCCEEDED"&&job.result)return {status:"complete",data:toInfo(job.result,job.audioOnly)};
  if(job.status==="FAILED"||job.status==="ABORTED"||job.status==="TIMED-OUT")throw new ApiError(422,"youtube_import");
  if(job.polling)return job.polling;
  if(Date.now()-job.lastPoll<1500)return {status:"processing",jobId};
  job.lastPoll=Date.now();
  job.polling=(async()=>{
    const run=await fetchJson(apiUrl("/actor-runs/"+encodeURIComponent(job.runId)),{},10000);
    const data=run.data||run;
    job.status=String(data.status||"RUNNING").toUpperCase();
    if(job.status==="SUCCEEDED"){
      const datasetId=data.defaultDatasetId;
      if(!datasetId)throw new ApiError(502,"youtube_import");
      const items=await fetchJson(apiUrl("/datasets/"+encodeURIComponent(datasetId)+"/items?clean=true&format=json"),{},12000);
      job.result=normalizeItem(items);
      cache.set(job.url,job.result);
      active.delete(job.url);
      return {status:"complete",data:toInfo(job.result,job.audioOnly)};
    }
    if(["FAILED","ABORTED","TIMED-OUT"].includes(job.status)){
      active.delete(job.url);
      // Keep the failure reason in Render logs so actor-side errors are diagnosable.
      try{
        const log=await fetch(apiUrl("/logs/"+encodeURIComponent(job.runId)),{headers:{Accept:"text/plain"},signal:AbortSignal.timeout(8000)});
        const detail=log.ok?(await log.text()).slice(-2500):"Actor log unavailable (HTTP "+log.status+")";
        console.error("[apify] run "+job.runId+" ended "+job.status+": "+detail);
      }catch(error){
        console.error("[apify] run "+job.runId+" ended "+job.status+"; log fetch failed: "+error.message);
      }
      throw new ApiError(422,"youtube_import");
    }
    return {status:"processing",jobId};
  })().finally(()=>{job.polling=null;});
  return job.polling;
}
export async function getYoutubeInfo(url,audioOnly=false){
  const cached=getCached(url);
  if(cached)return toInfo(cached,audioOnly);
  const started=await startYoutubeInfo(url,audioOnly);
  if(started.status==="complete")return started.data;
  throw new ApiError(202,"processing");
}
async function saveRemoteFile(url,directory,filename){
  if(!isMediaUrl(url))throw new ApiError(502,"failed");
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),240000);
  try{
    const response=await fetch(url,{signal:controller.signal,redirect:"follow"});
    if(!response.ok||!response.body)throw new ApiError(502,"failed");
    const declared=Number(response.headers.get("content-length")||0);
    if(declared>MAX_BYTES)throw new ApiError(413,"failed");
    let received=0;
    const limiter=new Transform({transform(chunk,_encoding,callback){received+=chunk.length;if(received>MAX_BYTES)return callback(new ApiError(413,"failed"));callback(null,chunk);}});
    const filepath=path.join(directory,filename);
    await pipeline(Readable.fromWeb(response.body),limiter,fs.createWriteStream(filepath,{flags:"wx"}));
    if(received<1)throw new ApiError(502,"failed");
    return filepath;
  }catch(error){
    if(error instanceof ApiError)throw error;
    if(error.name==="AbortError")throw new ApiError(504,"server");
    throw new ApiError(502,"failed");
  }finally{clearTimeout(timer);}
}
export async function downloadYoutube(url,id,title){
  const cached=getCached(url);
  if(!cached)throw new ApiError(409,"youtube_import");
  let remote,extension;
  if(id==="v1080_mp4"){remote=cached.videoUrl;extension="mp4";}
  else if(id==="a_original"){remote=cached.audioUrl;extension="m4a";}
  else throw new ApiError(400,"invalid");
  if(!remote)throw new ApiError(422,"youtube_import");
  const directory=await fs.promises.mkdtemp(path.join(os.tmpdir(),"vaeo-apify-"));
  try{
    const filepath=await saveRemoteFile(remote,directory,"media."+extension);
    return {filepath,filename:safeName(title||cached.title,extension)};
  }catch(error){
    await fs.promises.rm(directory,{recursive:true,force:true});
    throw error;
  }
}

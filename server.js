import "dotenv/config";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import multer from "multer";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {ApiError,classify} from "./utils/validate.js";
import {mediaInfo,mediaDownload,removeMediaFile} from "./services/media.js";
import {convertUploadedMedia} from "./services/converter.js";
const __dirname=path.dirname(fileURLToPath(import.meta.url)),app=express(),origins=(process.env.ALLOWED_ORIGINS||"").split(",").map(s=>s.trim()).filter(Boolean);
app.set("trust proxy",1);app.disable("x-powered-by");
app.use(helmet({contentSecurityPolicy:{directives:{"default-src":["'self'"],"script-src":["'self'","'unsafe-inline'"],"style-src":["'self'","'unsafe-inline'","https://fonts.googleapis.com"],"font-src":["https://fonts.gstatic.com"],"img-src":["'self'","data:","https:"],"connect-src":["'self'","https://mediax-l89g.onrender.com"],"upgrade-insecure-requests":null}}}));
app.use(cors({origin:(o,cb)=>cb(null,!o||origins.includes(o)||o==="https://vaeo.vercel.app")}));app.use(express.json({limit:"2kb"}));
const limit=n=>rateLimit({windowMs:60000,limit:n,standardHeaders:true,legacyHeaders:false,handler:(_q,r)=>r.status(429).json({error:"rate"})});
app.use("/api/media",limit(20));app.use("/api/media/download",limit(3));
const wrap=fn=>(q,r,n)=>Promise.resolve(fn(q,r)).catch(n),files=new Map();
setInterval(()=>{for(const[k,v]of files)if(v.exp<Date.now()){files.delete(k);removeMediaFile(v.filepath)}},60000).unref();
function parse(body){if(body?.authorized!==true)throw new ApiError(403,"permission");const c=classify(body?.url);if(!c)throw new ApiError(400,"invalid");if(c.source==="unsupported")throw new ApiError(422,"unsupported");return c}
const upload=multer({dest:os.tmpdir(),limits:{fileSize:300*1024*1024,files:1},fileFilter:(_q,file,cb)=>cb(null,/^(video|audio)\//i.test(file.mimetype))});
app.get("/api/health",(_q,r)=>r.json({ok:true,configured:true,provider:"authorized-file-converter",formats:true}));
app.post("/api/youtube/metadata",limit(10),wrap(async(q,r)=>{
  const c=classify(q.body?.url);
  if(!c||c.source!=="youtube")throw new ApiError(400,"invalid");
  let response;
  try{response=await fetch("https://www.youtube.com/oembed?url="+encodeURIComponent(c.url)+"&format=json",{signal:AbortSignal.timeout(8000)});}
  catch{throw new ApiError(502,"metadata");}
  if(!response.ok)throw new ApiError(404,"metadata");
  const data=await response.json();
  r.json({title:String(data.title||"").slice(0,180),author:String(data.author_name||"").slice(0,100),thumbnail:data.thumbnail_url||"",provider:"YouTube oEmbed"});
}));
app.post("/api/media/info",wrap(async(q,r)=>{const c=parse(q.body),audio=q.body.mode==="audio";if(c.source==="youtube")throw new ApiError(422,"youtube_import");if(audio)throw new ApiError(422,"unsupported");r.json(await mediaInfo(c.url,audio))}));
app.post("/api/media/download",wrap(async(q,r)=>{const c=parse(q.body);if(c.source==="youtube")throw new ApiError(422,"youtube_import");const f=await mediaDownload(c.url,String(q.body.format||"")),token=crypto.randomBytes(20).toString("hex");files.set(token,{...f,exp:Date.now()+600000});r.json({downloadUrl:"/api/media/file/"+token,filename:f.filename})}));
app.post("/api/youtube/convert",limit(2),(q,r,next)=>upload.single("media")(q,r,error=>{
  if(error){if(q.file?.path)fs.promises.rm(q.file.path,{force:true});return r.status(error.code==="LIMIT_FILE_SIZE"?413:400).json({error:error.code==="LIMIT_FILE_SIZE"?"file_too_large":"invalid"})}
  next();
}),wrap(async(q,r)=>{
  if(q.body?.authorized!=="true"){if(q.file?.path)await fs.promises.rm(q.file.path,{force:true});throw new ApiError(403,"permission");}
  if(!q.file)throw new ApiError(400,"invalid");
  const format=String(q.body.format||"");
  const converted=await convertUploadedMedia(q.file,format);
  const token=crypto.randomBytes(20).toString("hex");
  files.set(token,{...converted,exp:Date.now()+600000});
  r.json({downloadUrl:"/api/media/file/"+token,filename:converted.filename});
}));
app.get("/api/media/file/:token",wrap(async(q,r)=>{const f=files.get(q.params.token);if(!f||f.exp<Date.now())throw new ApiError(404,"failed");files.delete(q.params.token);const s=fs.createReadStream(f.filepath);s.on("error",()=>r.destroy());s.on("close",()=>removeMediaFile(f.filepath));r.setHeader("Content-Type","application/octet-stream");r.setHeader("Content-Length",String((await fs.promises.stat(f.filepath)).size));r.setHeader("Content-Disposition",`attachment; filename="${f.filename.replace(/"/g,"")}"; filename*=UTF-8''${encodeURIComponent(f.filename)}`);r.setHeader("Cache-Control","no-store");s.pipe(r)}));
app.use(express.static(path.join(__dirname,"frontend")));
app.use((e,_q,r,_n)=>{if(r.headersSent)return r.destroy();if(e instanceof ApiError)return r.status(e.status).json({error:e.code});console.error(e);r.status(500).json({error:"server"})});
const port=Number(process.env.PORT)||3000;app.listen(port,()=>console.log("Vaeo media server listening on "+port));

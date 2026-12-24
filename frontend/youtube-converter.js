function youtubeImport(audioOnly){
var root=el("div","box dl");
root.innerHTML='<label class="lb" for="yt-file">Video or audio file</label><input id="yt-file" type="file" accept="video/*,audio/*" style="width:100%;padding:12px;border:1px solid var(--border);border-radius:6px;background:var(--panel);color:var(--text)">'+
'<div class="sel"><div><label for="yt-format">Output format</label><select id="yt-format">'+(audioOnly?'<option value="mp3">MP3</option><option value="m4a">M4A</option><option value="opus">OPUS</option><option value="wav">WAV</option><option value="flac">FLAC</option>':'<option value="mp4">MP4</option><option value="mkv">MKV</option><option value="webm">WEBM</option>')+'</select></div></div>'+
'<label class="permission"><input class="permit" type="checkbox"> I own this file or have permission to convert it.</label>'+
'<div class="act"><button type="button" class="btn convert">Convert file</button></div><div class="out" aria-live="polite"></div>';
var file=$("#yt-file",root),format=$("#yt-format",root),permit=$(".permit",root),go=$(".convert",root),out=$(".out",root);
function showError(title,detail){out.innerHTML="";var m=el("div","msg err"),d=el("div");d.appendChild(el("strong","",title));d.appendChild(el("p","",detail));m.appendChild(d);out.appendChild(m)}
go.onclick=async function(){
if(!permit.checked)return showError("Permission required","Confirm that you own this file or have permission to convert it.");
if(!file.files||!file.files[0])return showError("Choose a file","Select a video or audio file first.");
if(file.files[0].size>300*1024*1024)return showError("File too large","The current upload limit is 300 MB.");
await READY;if(!LIVE||!CONFIGURED)return showError("Server unavailable","The Vaeo conversion service is not ready. Please try again later.");
go.disabled=true;out.innerHTML="";var m=el("div","msg processing");m.appendChild(el("div","sp"));var d=el("div");d.appendChild(el("strong","","Converting your file"));d.appendChild(el("p","","Uploading and preparing the selected format…"));m.appendChild(d);out.appendChild(m);
try{
var body=new FormData();body.append("media",file.files[0]);body.append("format",format.value);body.append("authorized","true");
var response=await fetch(API_BASE+"/api/youtube/convert",{method:"POST",body:body});
if(!response.ok){var error={};try{error=await response.json()}catch(e){};var messages={file_too_large:"The file exceeds the 300 MB upload limit.",conversion:"This file could not be converted. Try another supported media file.",permission:"Please confirm you have permission to convert this file.",rate:"Too many conversions. Wait a minute and try again."};throw new Error(messages[error.error]||"Conversion failed. Please try another file.")}
var result=await response.json(),a=document.createElement("a");a.href=API_BASE+result.downloadUrl;a.download=result.filename||"";document.body.appendChild(a);a.click();a.remove();
out.innerHTML="";var ok=el("div","msg"),od=el("div");od.appendChild(el("strong","","Conversion complete"));od.appendChild(el("p","","Your converted file is ready and the download has started."));ok.appendChild(od);out.appendChild(ok);
}catch(error){showError("Conversion failed",error.message||"Please try again.")}
finally{go.disabled=false}
};
return root;
}

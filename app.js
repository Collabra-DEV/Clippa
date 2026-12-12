$('#studio .heading').after(progressPanel);
const clock=s=>{s=Math.max(0,Math.ceil(s));return Math.floor(s/60)+':'+String(s%60).padStart(2,'0')};
let progressStart=0,progressTimer=null;
function paintProgress(stage,percent,title,detail,eta){
  $('#progressTitle').textContent=title;$('#progressDetail').textContent=detail;
  $('#overallProgress').value=Math.max(Number($('#overallProgress').value),percent);
  $('#progressPercent').textContent=Math.round($('#overallProgress').value)+'%';
  $('#remainingTime').textContent=eta==null?'Estimating time remaining…':(stage==='upload'?'Upload remaining: ~':'Estimated remaining: ~')+clock(eta);
  const stages=['upload','prepare','analyze','cut'];
  document.querySelectorAll('.processing-stages li').forEach(li=>{li.classList.toggle('active',li.dataset.stage===stage);li.classList.toggle('done',stages.indexOf(li.dataset.stage)<stages.indexOf(stage)||stage==='ready')});
  progressPanel.classList.toggle('analyzing',stage==='analyze');
}
function startProgress(){progressPanel.hidden=false;$('#overallProgress').value=0;progressStart=Date.now();clearInterval(progressTimer);progressTimer=setInterval(()=>{$('#elapsedTime').textContent=clock((Date.now()-progressStart)/1000)},1000);paintProgress('upload',0,'Uploading your video','Connecting to the server…',null);progressPanel.scrollIntoView({behavior:'smooth',block:'center'})}
function uploadWithProgress(form){return new Promise((resolve,reject)=>{
  const xhr=new XMLHttpRequest();const started=Date.now();
  xhr.upload.addEventListener('progress',e=>{if(!e.lengthComputable)return;const fraction=e.loaded/e.total;const elapsed=(Date.now()-started)/1000;const eta=e.loaded>0&&elapsed>1?(e.total-e.loaded)/(e.loaded/elapsed):null;paintProgress('upload',fraction*20,'Uploading your video',Math.round(fraction*100)+'% uploaded · '+(e.loaded/1048576).toFixed(1)+' / '+(e.total/1048576).toFixed(1)+' MB',eta)});
  xhr.upload.addEventListener('load',()=>paintProgress('upload',20,'Checking your video','Upload sent. The server is validating the file…',null));
  xhr.addEventListener('load',()=>{let data;try{data=JSON.parse(xhr.responseText)}catch{return reject(new Error('Unexpected server response. Check your Render logs.'))}if(xhr.status<200||xhr.status>=300)return reject(new Error(typeof data.detail==='string'?data.detail:'Upload failed (HTTP '+xhr.status+').'));resolve(data)});
  xhr.addEventListener('error',()=>reject(new Error('Connection lost during upload. Please check your internet and Render status.')));
  xhr.addEventListener('timeout',()=>reject(new Error('Upload timed out after 20 minutes. Please try a smaller video.')));
  xhr.open('POST','/api/clips');xhr.timeout=20*60*1000;xhr.send(form);
})}
function appendClip(clip,index){
  const card=document.createElement('article');
  card.className='card';
  const title=document.createElement('h3');
  title.textContent=clip.title;
  const meta=document.createElement('p');
  meta.textContent=Number(clip.start).toFixed(1)+'s – '+Number(clip.end).toFixed(1)+'s';
  if(clip.captioned===false)meta.textContent+=' · No captions generated';
  const player=document.createElement('video');
  player.controls=true;
  player.playsInline=true;
  player.preload=index===0?'metadata':'none';
  player.src=clip.url;
  player.addEventListener('error',()=>{meta.textContent+=' · Preview unavailable. Try downloading.'},{once:true});
  const link=document.createElement('a');
  link.className='primary';
  link.href=clip.url;
  link.download='clippa-'+(index+1)+'.mp4';
  link.textContent='Download MP4';
  card.append(title,meta,player,link);
  $('#clipResults').append(card);
}
let jobRunning=false;
$('#generate').onclick=async()=>{
  if(jobRunning)return;
  const f=$('#file').files[0];if(!f)return toast('Choose your video file first.');
  if(f.size>200*1024*1024)return toast('Choose a video no larger than 200 MB.');
  if(!$('#aiConsent').checked)return toast('Please confirm permission to send this video to Gemini.');
  const form=new FormData();form.append('video',f);form.append('length',{'15–30 seconds':30,'30–60 seconds':60,'60–90 seconds':90}[$('#length').value]);form.append('format',$('#format').value);
  form.append('caption',{'Off':'off','Bold':'bold','Clean':'clean','Word by word':'word'}[$('#caption').value]);
  jobRunning=true;$('#generate').disabled=true;$('#file').disabled=true;$('#account').disabled=true;
  $('#clipResults').replaceChildren();$('#jobStatus').textContent='';startProgress();
  try{
    const data=await uploadWithProgress(form);if(!data.job)throw new Error('Server did not return a job.');
    const deadline=Date.now()+35*60*1000;let failures=0,rendered=0;
    while(Date.now()<deadline){
      await new Promise(r=>setTimeout(r,2000));let job;
      try{const res=await fetch('/api/jobs/'+encodeURIComponent(data.job),{cache:'no-store',signal:AbortSignal.timeout(20000)});job=await res.json();if(!res.ok)throw new Error(job.detail||'Job expired or server restarted.');failures=0}catch(e){if(++failures>=4)throw e;$('#progressDetail').textContent='Connection interrupted. Retrying…';continue}
      const clips=job.clips||[];
      while(rendered<clips.length){appendClip(clips[rendered],rendered);rendered++}
      if(job.status==='error')throw new Error(job.message);
      const stage=job.stage||'prepare';
      paintProgress(stage,job.progress||20,job.message||'Processing…',stage==='analyze'?'Gemini is reviewing your video. Its completion time is estimated.':job.stageProgress==null?'Waiting for progress…':job.stageProgress+'% of this stage complete',job.etaSeconds);
      if(job.status==='ready'){
        paintProgress('ready',100,'Your clips are ready!','Download your clips below. Temporary exports expire in about an hour.',0);$('#jobStatus').textContent='Your clips are ready to download.';return;
      }
    }
    throw new Error('Processing took too long. Try a shorter video.');
  }catch(e){$('#progressTitle').textContent='Processing stopped';$('#progressDetail').textContent=e.message;$('#remainingTime').textContent='Please try again';progressPanel.classList.remove('analyzing');$('#jobStatus').textContent=e.message}
  finally{clearInterval(progressTimer);jobRunning=false;$('#generate').disabled=false;$('#file').disabled=false;$('#account').disabled=false}
};
fetch('/api/status',{cache:'no-store'}).then(r=>r.json()).then(s=>{if(!jobRunning&&s.configured===false)$('#jobStatus').textContent='Video processing is unavailable until the Gemini API key is configured.'}).catch(()=>{if(!jobRunning)$('#jobStatus').textContent='Check your Render Web Service connection.'});

$('#homeSignIn').onclick=()=>{if(session){show('projects');loadProjects()}else authOpen()};

window.addEventListener("beforeunload",event=>{if(jobRunning){event.preventDefault();event.returnValue=""}});

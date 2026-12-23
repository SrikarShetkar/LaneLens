import {useEffect,useRef,useState} from 'react';
import {Activity, ArrowRight, CarFront, CheckCircle2, ChevronRight, CircleGauge, Clock, Download, FileText, Film, Focus, Gauge, MapPin, RotateCcw, ScanLine, ShieldCheck, UploadCloud, X} from 'lucide-react';
import {createSpeedTracker,validateGates,platePattern,normalizePlate,createPrototypeChallan} from '../lib/browserSpeed.js';
import {loadDetector,recognizeVehiclePlate,vehicleCrop,terminateOcr} from '../lib/browserVision.js';
import './BrowserMonitoring.css';

const fmt=n=>Number.isFinite(n)?n.toFixed(1):'—';
const stamp=n=>`${Math.floor(n/60)}:${String(Math.floor(n%60)).padStart(2,'0')}`;
const clamp=(x,a,b)=>Math.min(b,Math.max(a,x));
const sampleInterval=.2, maxSeconds=30;

function drawFrame(canvas,video,points,tracks=[]){
  if(!canvas||!video||!video.videoWidth)return;
  const w=Math.min(video.videoWidth,960),h=Math.round(w*video.videoHeight/video.videoWidth);
  if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
  const ctx=canvas.getContext('2d');
  ctx.drawImage(video,0,0,w,h);
  ctx.lineWidth=Math.max(2,w/350);
  points.forEach((p,i)=>{
    const color=i<2?'#34d399':'#fbbf24';ctx.fillStyle=color;ctx.strokeStyle=color;
    ctx.beginPath();ctx.arc(p.x*w,p.y*h,5,0,Math.PI*2);ctx.fill();
    if(i%2===1){
      const a=points[i-1];ctx.beginPath();ctx.moveTo(a.x*w,a.y*h);ctx.lineTo(p.x*w,p.y*h);ctx.stroke();
      ctx.font='bold 14px sans-serif';ctx.fillStyle=color;ctx.fillText(i===1?'GATE A':'GATE B',a.x*w+8,a.y*h-9);
    }
  });
  for(const t of tracks){
    const [x,y,bw,bh]=t.bbox;ctx.strokeStyle=t.finished?'#fbbf24':'#60a5fa';ctx.strokeRect(x*w,y*h,bw*w,bh*h);
    ctx.fillStyle='#0e1727';ctx.fillRect(x*w,y*h-21,Math.min(w-x*w,115),21);ctx.fillStyle='#fff';ctx.font='12px sans-serif';ctx.fillText(`#${t.id} ${t.class}`,x*w+4,y*h-6);
    ctx.fillStyle='#fff';ctx.beginPath();ctx.arc((x+bw/2)*w,(y+bh)*h,3,0,Math.PI*2);ctx.fill();
  }
}
function seek(video,at){
  const desired=clamp(at,0,Math.max(0,video.duration-.02));
  if(Math.abs(video.currentTime-desired)<.005&&video.readyState>=2)return Promise.resolve();
  return new Promise((resolve,reject)=>{
    const cleanup=()=>{clearTimeout(timer);video.removeEventListener('seeked',ok);video.removeEventListener('error',bad);};
    const ok=()=>{cleanup();resolve();};const bad=()=>{cleanup();reject(new Error('Unable to decode this video. Use an MP4 or WebM clip.'));};
    const timer=setTimeout(bad,10000);video.addEventListener('seeked',ok,{once:true});video.addEventListener('error',bad,{once:true});video.currentTime=desired;
  });
}
function downloadPrintRecord(challan){
  const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const rows=[['Reference',challan.reference],['Registration',challan.registration],['Vehicle',challan.vehicle],['Estimated speed',challan.speedKmh+' km/h'],['Sampling lower estimate',challan.conservativeSpeedKmh+' km/h'],['Configured limit',challan.limitKmh+' km/h'],['Relative video timestamp',challan.mediaTimeSeconds+' seconds'],['Calibration distance',challan.calibration.distanceMeters+' m'],['Travel time',challan.calibration.travelTimeSeconds+' seconds'],['Generated (UTC)',challan.generatedAt],['Plate verification',challan.plateSource]];
  const evidence=challan.evidence;
  const image=[evidence?.vehicleImage,evidence?.ocrVehicleImage,evidence?.plateCrop].filter((value,i,arr)=>value?.startsWith('data:image/jpeg;base64,')&&arr.indexOf(value)===i).map(value=>'<img style="max-width:100%;max-height:300px;margin:6px" src="'+esc(value)+'" alt="Vehicle evidence">').join('');
  const html='<!doctype html><html lang="en"><meta charset="utf-8"><title>'+esc(challan.reference)+'</title><style>body{font-family:Arial,sans-serif;margin:36px;color:#17233b}h1{margin:0 0 8px}aside{background:#fff1d5;border:1px solid #d9a530;padding:12px;margin:20px 0;font-weight:bold}table{border-collapse:collapse;width:100%;margin:18px 0}td{border-bottom:1px solid #ddd;padding:10px}td:first-child{font-weight:bold;width:40%}small{color:#66738c}@media print{body{margin:12mm}}</style><body><h1>LaneLens · Prototype challan</h1><aside>INTERNAL DEMONSTRATION ONLY — NOT AN OFFICIAL NOTICE</aside><table>'+rows.map(([k,v])=>'<tr><td>'+esc(k)+'</td><td>'+esc(v)+'</td></tr>').join('')+'</table><h2>Vehicle evidence</h2>'+image+'<p><small>Estimated speed from user-calibrated video gates. No legal fine, owner lookup, or government submission. Independently validate measurement accuracy and authorization before actual enforcement.</small></p></body></html>';
  const url=URL.createObjectURL(new Blob([html],{type:'text/html'}));const a=document.createElement('a');a.href=url;a.download=challan.reference+'.html';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);
}
function downloadFile(challan){
  const content={...challan,notice:'Internal testing only. No fine or government submission. Video timestamp is relative to the uploaded clip.'};
  const url=URL.createObjectURL(new Blob([JSON.stringify(content,null,2)],{type:'application/json'}));
  const a=document.createElement('a');a.href=url;a.download=challan.reference+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);
}

export default function BrowserMonitoring(){
  const fileRef=useRef(null),videoRef=useRef(null),canvasRef=useRef(null),abort=useRef(false),urlRef=useRef(null),busyRef=useRef(false);
  const [file,setFile]=useState(null),[duration,setDuration]=useState(0),[position,setPosition]=useState(0),[startAt,setStartAt]=useState(0),[runId,setRunId]=useState(null),[points,setPoints]=useState([]),[distance,setDistance]=useState('20'),[limit,setLimit]=useState('50'),[ack,setAck]=useState(false);
  const [phase,setPhase]=useState('idle'),[progress,setProgress]=useState(0),[error,setError]=useState(''),[events,setEvents]=useState([]),[challans,setChallans]=useState([]),[selected,setSelected]=useState(null),[plate,setPlate]=useState(''),[confirmed,setConfirmed]=useState(false),[view,setView]=useState('monitor'),[detected,setDetected]=useState(0),[rendering,setRendering]=useState(false);
  const active=phase==='loading'||phase==='analyzing'||phase==='ocr'||phase==='stopping';
  const violations=events.filter(e=>e.overspeed);
  const current=events.find(e=>e.trackId===selected);
  const alreadyRecorded=!!current&&challans.some(c=>c.runId===runId&&c.trackId===current.trackId);
  const clipEnd=Math.min(duration,startAt+maxSeconds);
  const ready=!!file&&duration>0&&clipEnd-startAt>=.8&&validateGates(points)&&Number(distance)>=2&&Number(distance)<=150&&Number(limit)>=5&&Number(limit)<=200&&ack&&!active&&!rendering;
  useEffect(()=>()=>{abort.current=true;if(urlRef.current)URL.revokeObjectURL(urlRef.current);void terminateOcr();},[]);
  useEffect(()=>{if(!active)drawFrame(canvasRef.current,videoRef.current,points);},[points]);
  useEffect(()=>{setPlate(current?.plate||'');setConfirmed(false);},[selected]);

  function resetMeasurements(){setEvents([]);setSelected(null);setDetected(0);setProgress(0);setPhase('idle');setRunId(null);}
  function chooseFile(next){
    if(!next||busyRef.current||rendering)return;
    if(!/\.(mp4|webm|mov|m4v)$/i.test(next.name)&&!next.type.startsWith('video/')){setError('Select an MP4, WebM, MOV or M4V video.');return;}
    if(next.size>500*1024*1024){setError('Choose a video smaller than 500 MB.');return;}
    if(urlRef.current)URL.revokeObjectURL(urlRef.current);
    urlRef.current=URL.createObjectURL(next);
    setFile(next);setDuration(0);setPosition(0);setStartAt(0);setPoints([]);setAck(false);resetMeasurements();setError('');
    videoRef.current.src=urlRef.current;videoRef.current.load();
  }
  function loaded(){
    const v=videoRef.current;
    if(!Number.isFinite(v.duration)||v.duration<=0){setError('This clip has no usable duration.');return;}
    setDuration(v.duration);drawFrame(canvasRef.current,v,points);
  }
  async function scrub(at){
    if(active||rendering)return;
    setRendering(true);
    try{await seek(videoRef.current,Number(at));setPosition(videoRef.current.currentTime);drawFrame(canvasRef.current,videoRef.current,points);}catch(e){setError(e.message);}finally{setRendering(false);}
  }
  function addPoint(e){
    if(!file||!duration||active||rendering||points.length>=4)return;
    const r=e.currentTarget.getBoundingClientRect();
    resetMeasurements();setPoints(p=>[...p,{x:clamp((e.clientX-r.left)/r.width,0,1),y:clamp((e.clientY-r.top)/r.height,0,1)}]);setAck(false);
  }
  async function analyze(){
    if(!ready||busyRef.current)return;
    busyRef.current=true;abort.current=false;setError('');resetMeasurements();const id=crypto.randomUUID();setRunId(id);setPhase('loading');
    const v=videoRef.current,canvas=canvasRef.current,frame=document.createElement('canvas');
    const results=[],crops=new Map(),ids=new Set(),candidateFrames=new Map();
    try{
      const model=await loadDetector();
      if(abort.current){setPhase('cancelled');return;}
      setPhase('analyzing');
      const tracker=createSpeedTracker({points,distance:Number(distance),limit:Number(limit),interval:sampleInterval});
      const count=Math.max(1,Math.ceil((clipEnd-startAt)/sampleInterval));
      for(let i=0;i<count;i++){
        if(abort.current)break;
        await seek(v,startAt+i*sampleInterval);
        if(abort.current)break;
        frame.width=Math.min(v.videoWidth,640);frame.height=Math.round(frame.width*v.videoHeight/v.videoWidth);
        frame.getContext('2d').drawImage(v,0,0,frame.width,frame.height);
        const predictions=await model.detect(frame,30,.5);
        const normalized=predictions.map(p=>({...p,bbox:p.bbox.map((a,j)=>a/(j%2===0?frame.width:frame.height))}));
        const out=tracker.update(normalized,v.currentTime);
        for(const tr of out.tracks){
          ids.add(tr.id);
          if(!tr.first||tr.finished||tr.ambiguous)continue;
          const area=tr.bbox[2]*tr.bbox[3],prev=candidateFrames.get(tr.id);
          if(candidateFrames.size<48||prev) {
            if(!prev||area>prev.area*1.2)candidateFrames.set(tr.id,{area,canvas:vehicleCrop(v,tr.bbox)});
          }
        }
        for(const event of out.events){
          const crop=vehicleCrop(v,event.bbox);
          results.push({...event,calibration:{distanceMeters:Number(distance),points:points.map(p=>({...p})),sampleIntervalSeconds:sampleInterval,windowStartSeconds:startAt,windowEndSeconds:clipEnd},image:crop.toDataURL('image/jpeg',.87),plate:'',ocrStatus:event.overspeed?'Waiting for OCR':'Not required'});
          if(event.overspeed&&crops.size<12)crops.set(event.trackId,[crop,candidateFrames.get(event.trackId)?.canvas].filter(Boolean));
          candidateFrames.delete(event.trackId);
        }
        drawFrame(canvas,v,points,out.tracks);setPosition(v.currentTime);setProgress(Math.round((i+1)/count*80));setDetected(ids.size);
        if(out.events.length)setEvents([...results]);
        // Yield to render progress, even when the detector uses a fast backend.
        if(i%2===0)await new Promise(resolve=>setTimeout(resolve,0));
      }
      if(abort.current){setPhase('cancelled');setEvents([]);return;}
      const candidates=results.filter(e=>e.overspeed);
      if(candidates.length)setPhase('ocr');
      for(let i=0;i<candidates.length;i++){
        const event=candidates[i];if(abort.current)break;
        if(i>=12){event.ocrStatus='Review required — OCR cap reached';continue;}
        try{
          let recognized={plate:'',confidence:0};
          for(const image of crops.get(event.trackId)||[]){
            if(abort.current)break;
            const result=await recognizeVehiclePlate(image);
            if(result.plate&&result.confidence>recognized.confidence)recognized={...result,ocrEvidence:image.toDataURL('image/jpeg',.87)};
            if(recognized.confidence>=80)break;
          }
          Object.assign(event,recognized,{ocrStatus:recognized.plate?'OCR candidate':'Plate unreadable — review required'});
        }
        catch{event.ocrStatus='OCR unavailable — inspect evidence';}
        setEvents([...results]);setProgress(Math.round(80+20*(i+1)/candidates.length));
      }
      if(abort.current){setPhase('cancelled');setEvents([]);return;}
      setEvents([...results]);setProgress(100);setPhase('complete');if(candidates.length)setSelected(candidates[0].trackId);
    }catch(e){if(abort.current){setEvents([]);setPhase('cancelled');}else{setError(e.message||'Analysis failed. Please retry with a shorter clip and check internet access for the model.');setEvents([]);setPhase('error');}}
    finally{busyRef.current=false;}
  }
  function stop(){abort.current=true;setPhase('stopping');setEvents([]);setSelected(null);}
  function issue(){
    if(!current||phase!=='complete'||alreadyRecorded)return;
    try{const challan=createPrototypeChallan(current,plate,confirmed);setChallans(c=>[...c,{...challan,runId,trackId:current.trackId,sourceVideo:file.name,calibration:{...current.calibration,travelTimeSeconds:Math.round(current.seconds*1000)/1000,direction:current.direction},evidence:{vehicleImage:current.image,ocrVehicleImage:current.ocrEvidence||null,plateCrop:current.crop||null}}]);setView('challans');}
    catch(e){setError(e.message);}
  }
  const status=phase==='loading'?'Loading CV model':phase==='analyzing'?'Detecting & tracking':phase==='ocr'?'Reading number plates':phase==='complete'?'Analysis complete':phase==='cancelled'?'Stopped':phase==='stopping'?'Stopping after current operation':phase==='error'?'Analysis failed':'Ready for calibration';
  return <div className="ll-browser">
    <header className="ll-header">
      <div className="ll-brand"><div className="ll-logo"><Focus size={27}/></div><div><strong>LaneLens</strong><span>Road intelligence</span></div></div>
      <nav className="ll-nav"><button className={view==='monitor'?'nav-active':''} onClick={()=>setView('monitor')}><ScanLine size={17}/> Monitoring</button><button className={view==='challans'?'nav-active':''} disabled={active} onClick={()=>setView('challans')}><FileText size={17}/> Challans <span>{challans.length}</span></button></nav>
      <div className="ll-privacy"><ShieldCheck size={16}/> Local video processing</div>
    </header>
    <main className="ll-main">
      <div className="ll-heading"><div><div className="ll-kicker">TRAFFIC MONITORING / VIDEO ANALYTICS</div><h1>{view==='monitor'?'Vehicle speed monitoring':'Prototype challans'}</h1><p>{view==='monitor'?'Detect vehicles, measure calibrated speed, and review number-plate evidence.':'Review the internal records generated from measured violations.'}</p></div><div className="ll-mode"><span/> Browser CV mode</div></div>
      <div className="ll-metrics">
        {[{icon:CarFront,name:'Vehicles tracked',value:detected},{icon:Gauge,name:'Speeds measured',value:events.length},{icon:Activity,name:'Overspeed candidates',value:violations.length},{icon:FileText,name:'Prototype challans',value:challans.length}].map(({icon:Icon,name,value})=><div className="ll-metric" key={name}><Icon size={21}/><div><span>{name}</span><strong>{value}</strong></div></div>)}
      </div>
      {error&&<div className="ll-alert" role="alert">{error}<button aria-label="Dismiss error" onClick={()=>setError('')}><X size={16}/></button></div>}
      <div hidden={view!=='monitor'}>
      <div className="ll-workspace">
        <section className="ll-panel ll-video-panel">
          <div className="ll-panel-head"><div><h2>Video workspace</h2><p>{file?file.name:'Upload a stationary road-camera recording'}</p></div><button className="ll-secondary" disabled={active||rendering} onClick={()=>fileRef.current.click()}><UploadCloud size={16}/>{file?'Replace':'Upload video'}</button></div>
          <input type="file" hidden accept="video/*,.mp4,.webm,.mov,.m4v" ref={fileRef} onChange={e=>{chooseFile(e.target.files[0]);e.target.value='';}}/>
          <video ref={videoRef} className="ll-hidden-video" muted playsInline preload="metadata" onLoadedData={loaded} onError={()=>setError('This video cannot be decoded by your browser. Try MP4 (H.264) or WebM.')}/>
          <div className={'ll-canvas-wrap '+(!file?'ll-empty':'')} onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();chooseFile(e.dataTransfer.files[0]);}}>
            {!file&&<div className="ll-drop"><div className="ll-upload-icon"><Film size={36}/></div><h3>Drop a road video here</h3><p>MP4 or WebM recommended · Up to 30 seconds per analysis</p><button className="ll-primary" onClick={()=>fileRef.current.click()}>Select video <ArrowRight size={16}/></button><small>Your video stays on this device.</small></div>}
            <canvas ref={canvasRef} className={file?'ll-canvas':'ll-hidden-video'} onClick={addPoint} aria-label="Video preview and calibration canvas"/>
            {file&&duration>0&&!active&&points.length<4&&<div className="ll-overlay-tip">Click {points.length%2===0?'start':'end'} point of gate {points.length<2?'A':'B'}</div>}
          </div>
          {duration>0&&<div className="ll-timeline"><Clock size={17}/><input aria-label="Video position" type="range" min={0} max={duration} step=".1" value={position} disabled={active||rendering} onChange={e=>scrub(e.target.value)}/><span>{stamp(position)} / {stamp(duration)}</span></div>}
          {duration>0&&<div className="ll-window"><label>Analysis start (seconds) <input aria-label="Analysis start (seconds)" type="number" min="0" max={Math.max(0,Math.floor((duration-.8)*10)/10)} step=".1" value={startAt} disabled={active||rendering} onChange={e=>{const value=Number(e.target.value);if(Number.isFinite(value)){resetMeasurements();setStartAt(clamp(value,0,Math.max(0,duration-.8)));}}}/></label><span>Analyze {stamp(startAt)}–{stamp(clipEnd)} · max 30s</span></div>}
          <div className="ll-progress"><div><span className={active?'ll-status active':'ll-status'}>{status}</span><span>{progress}%</span></div><div className="ll-bar"><div style={{width:progress+'%'}}/></div></div>
        </section>
        <aside className="ll-panel ll-calibration">
          <div className="ll-panel-head"><div><h2>Speed calibration</h2><p>Define a real-world measurement zone.</p></div><CircleGauge size={24}/></div>
          <div className="ll-instructions"><span className="ll-step">1</span><div><strong>Mark two gates</strong><p>Click two endpoints across one lane for each gate. Vehicles must cross both gates.</p></div></div>
          <div className="ll-gates"><div><i className="ll-dot green"/><span>Gate A</span><b>{Math.min(points.length,2)}/2</b></div><div><i className="ll-dot amber"/><span>Gate B</span><b>{Math.max(0,points.length-2)}/2</b></div></div>
          <button className="ll-reset" disabled={active||!points.length} onClick={()=>{resetMeasurements();setPoints([]);setAck(false);}}><RotateCcw size={15}/> Clear gates</button>
          {points.length===4&&!validateGates(points)&&<p className="ll-text-error">Gates overlap or are too close. Clear and redraw.</p>}
          <div className="ll-instructions"><span className="ll-step">2</span><div><strong>Enter measured distance</strong><p>Use the actual road distance along the lane.</p></div></div>
          <label>Gate separation <div className="ll-input"><input type="number" min={2} max={150} value={distance} disabled={active} onChange={e=>{resetMeasurements();setDistance(e.target.value);setAck(false);}}/><span>m</span></div></label>
          <label>Configured speed limit <div className="ll-input"><input type="number" min={5} max={200} value={limit} disabled={active} onChange={e=>{resetMeasurements();setLimit(e.target.value);}}/><span>km/h</span></div></label>
          <label className="ll-checkbox"><input type="checkbox" checked={ack} disabled={active} onChange={e=>{resetMeasurements();setAck(e.target.checked);}}/><span>I confirmed the camera is stationary and measured the gate separation.</span></label>
          {active?<button className="ll-secondary ll-full" disabled={phase==='stopping'} onClick={stop}>Stop analysis</button>:<button className="ll-primary ll-full" disabled={!ready||busyRef.current} onClick={analyze}><ScanLine size={17}/> Analyze video <ArrowRight size={16}/></button>}
          <p className="ll-note">Speed = distance ÷ travel time × 3.6. A candidate is flagged only when the sampling-based lower speed estimate exceeds the configured limit.</p>
        </aside>
      </div>
      <section className="ll-panel ll-results">
        <div className="ll-panel-head"><div><h2>Vehicle measurements</h2><p>Actual results from the selected clip. Select an overspeed candidate to inspect evidence.</p></div><span className="ll-count">{events.length} measurements</span></div>
        {events.length===0?<div className="ll-results-empty"><ScanLine size={26}/><strong>{phase==='complete'?'No reliable gate crossings found':'No measurements yet'}</strong><span>{phase==='complete'?'Try a clearer stationary-camera video with vehicles crossing both gates, or adjust the gate placement.':'Calibrate and run analysis to see measured vehicles.'}</span></div>:<div className="ll-table-wrap"><table><thead><tr><th>Vehicle</th><th>Media time</th><th>Est. speed</th><th>Lower estimate</th><th>Plate / OCR</th><th>Status</th><th></th></tr></thead><tbody>{events.map(e=><tr key={e.trackId}><td><strong>#{e.trackId}</strong> <span className="ll-cap">{e.vehicle}</span></td><td>{fmt(e.at)} s</td><td><strong>{fmt(e.speed)}</strong> km/h</td><td>{fmt(e.lower)} km/h</td><td>{e.plate||'—'}<small>{e.ocrStatus}</small></td><td><span className={e.overspeed?'ll-pill warning':'ll-pill safe'}>{e.overspeed?'Overspeed':'Within / uncertain'}</span></td><td><button className="ll-link" disabled={!e.overspeed||phase!=='complete'} onClick={()=>setSelected(e.trackId)}>Review <ChevronRight size={15}/></button></td></tr>)}</tbody></table></div>}
      </section>
      {current&&phase==='complete'&&<section className="ll-panel ll-review">
        <div className="ll-panel-head"><div><h2>Candidate #{current.trackId} · Evidence review</h2><p>Visually verify the plate before generating a prototype challan.</p></div><button className="ll-secondary" onClick={()=>setSelected(null)}><X size={16}/> Close</button></div>
        <div className="ll-review-grid"><div className="ll-evidence"><img src={current.image} alt="Detected vehicle crop from the uploaded video"/>{current.ocrEvidence&&current.ocrEvidence!==current.image&&<img src={current.ocrEvidence} alt="Alternate vehicle evidence used for OCR"/>}{current.crop&&<img src={current.crop} alt="OCR plate candidate"/>}</div>
        <div><div className="ll-speed-summary"><strong>{fmt(current.speed)} <small>km/h</small></strong><span>Configured limit {current.limit} km/h · lower estimate {fmt(current.lower)} km/h</span></div><p>{current.plate?`OCR candidate: ${current.plate} (${Math.round(current.confidence||0)}% OCR confidence)`:'No readable plate was returned. Enter a registration only if it is clearly visible in the evidence.'}</p>
        <label>Vehicle registration<div className="ll-input"><input value={plate} onChange={e=>{setPlate(normalizePlate(e.target.value));setConfirmed(false);}} placeholder="e.g. TS09AB1234"/></div></label>
        <label className="ll-checkbox"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/><span>I visually verified this registration against the actual vehicle crop.</span></label>
        <button className="ll-primary ll-full" disabled={!confirmed||!platePattern.test(plate)||alreadyRecorded} onClick={issue}><FileText size={17}/>{alreadyRecorded?'Prototype challan recorded':'Generate prototype challan'}</button>
        <p className="ll-note">Internal prototype record only; no official notice, fine collection, owner lookup, or government submission.</p></div></div>
      </section>}
      </div>{view==='challans'&&<section className="ll-panel ll-results"><div className="ll-panel-head"><div><h2>Generated records</h2><p>Records and evidence are retained across clips in this tab until it is closed or refreshed. Export before leaving. These are not legally issued challans.</p></div><button className="ll-secondary" onClick={()=>setView('monitor')}><ScanLine size={16}/> Back to monitoring</button></div>{!challans.length?<div className="ll-results-empty"><FileText size={28}/><strong>No prototype challans generated</strong><span>Analyze a video, review an overspeed candidate and verify its registration.</span></div>:<div className="ll-table-wrap"><table><thead><tr><th>Reference</th><th>Registration</th><th>Speed</th><th>Limit</th><th>Record type</th><th/></tr></thead><tbody>{challans.map(c=><tr key={c.reference}><td><strong>{c.reference}</strong></td><td>{c.registration}</td><td>{fmt(c.speedKmh)} km/h</td><td>{c.limitKmh} km/h</td><td><span className="ll-pill warning">Prototype</span></td><td><button className="ll-secondary" onClick={()=>downloadFile(c)}><Download size={16}/> Export evidence</button> <button className="ll-secondary" onClick={()=>downloadPrintRecord(c)}><FileText size={16}/> Challan document</button></td></tr>)}</tbody></table></div>}</section>}
      <footer className="ll-footer"><ShieldCheck size={16}/> Prototype for internal review. Camera geometry, timing, OCR and actual enforcement requirements must be independently validated. Model files download on first use; footage and recognition stay in this browser session.</footer>
    </main>
  </div>;
}

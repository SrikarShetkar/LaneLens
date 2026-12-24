import {useEffect,useRef,useState} from 'react';
import {Camera, Circle, Square, X} from 'lucide-react';
import fixWebmDuration from 'fix-webm-duration';

const MAX_RECORDING_SECONDS=30;
export function recordingMime(Recorder){
  if(!Recorder?.isTypeSupported)return '';
  return ['video/webm;codecs=vp8','video/webm','video/mp4;codecs=avc1.42001E','video/mp4'].find(type=>Recorder.isTypeSupported(type))||'';
}
export default function DeviceCamera({onFile,onClose}){
  const preview=useRef(null),stream=useRef(null),recorder=useRef(null),timer=useRef(null),started=useRef(0),mounted=useRef(false),cancelled=useRef(false),elapsedRef=useRef(0);
  const [state,setState]=useState('requesting'),[elapsed,setElapsed]=useState(0),[message,setMessage]=useState('');
  function release(){
    clearInterval(timer.current);
    stream.current?.getTracks().forEach(track=>track.stop());
    stream.current=null;
  }
  function stop(){
    const rec=recorder.current;
    if(rec?.state==='recording'){
      elapsedRef.current=performance.now()-started.current;
      clearInterval(timer.current);setState('processing');rec.stop();release();
    }
  }
  function close(){
    cancelled.current=true;
    if(recorder.current?.state==='recording')recorder.current.stop();
    release();onClose();
  }
  useEffect(()=>{
    mounted.current=true;cancelled.current=false;
    let disposed=false;
    async function open(){
      if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder){
        setState('error');setMessage('Camera recording is not supported here. Use the upload option or your phone’s camera app.');return;
      }
      try{
        const s=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:'environment'},width:{ideal:1280},height:{ideal:720},frameRate:{ideal:25,max:30}}});
        if(disposed){s.getTracks().forEach(track=>track.stop());return;}
        stream.current=s;preview.current.srcObject=s;
        await preview.current.play();
        if(disposed)return;
        setState('ready');
        s.getVideoTracks().forEach(track=>track.addEventListener('ended',()=>{
          if(disposed||cancelled.current)return;
          if(recorder.current?.state==='recording')stop();
          else{release();setState('error');setMessage('Camera disconnected. Close and reopen the camera to retry.');}
        }));
      }catch(e){
        if(disposed)return;
        release();setState('error');
        setMessage(e.name==='NotAllowedError'?'Camera permission denied. Allow access in browser settings, or upload a video.':'Could not access the camera. Check whether another app is using it, or upload a video.');
      }
    }
    void open();
    return ()=>{disposed=true;mounted.current=false;cancelled.current=true;if(recorder.current?.state==='recording')recorder.current.stop();release();};
  },[]);
  function start(){
    if(state!=='ready'||!stream.current)return;
    try{
      const mimeType=recordingMime(window.MediaRecorder);
      const rec=new MediaRecorder(stream.current,{...(mimeType?{mimeType}:{}),videoBitsPerSecond:2500000});
      recorder.current=rec;
      const chunks=[];
      rec.ondataavailable=e=>{if(e.data?.size)chunks.push(e.data);};
      rec.onerror=()=>{cancelled.current=true;release();if(mounted.current){setState('error');setMessage('Recording failed. Close and retry or upload a video.');}};
      rec.onstop=async()=>{
        if(cancelled.current||!mounted.current)return;
        try{
          const ms=elapsedRef.current||performance.now()-started.current;
          const type=rec.mimeType||chunks[0]?.type||'video/webm';
          let blob=new Blob(chunks,{type});
          if(ms<800||!blob.size)throw new Error('Record at least one second. Close and reopen the camera to retry.');
          if(type.includes('webm'))blob=await fixWebmDuration(blob,ms,{logger:false});
          if(cancelled.current||!mounted.current)return;
          const ext=type.includes('mp4')?'mp4':'webm';
          onFile(new File([blob],`LaneLens-camera-${new Date().toISOString().replace(/[:.]/g,'-')}.${ext}`,{type}));
        }catch(e){if(mounted.current){setState('error');setMessage(e.message||'Could not prepare this recording.');}}
      };
      started.current=performance.now();elapsedRef.current=0;
      rec.start(500);setElapsed(0);setState('recording');
      timer.current=setInterval(()=>{
        const seconds=(performance.now()-started.current)/1000;
        setElapsed(Math.min(MAX_RECORDING_SECONDS,seconds));
        if(seconds>=MAX_RECORDING_SECONDS)stop();
      },100);
    }catch{release();setState('error');setMessage('This browser could not start recording. Try Chrome, Edge or Safari, or upload a video.');}
  }
  return <section className="ll-camera" aria-label="Device camera recording">
    <div className="ll-camera-head"><span><Camera size={18}/> Device camera</span><button className="ll-secondary" onClick={close}><X size={16}/> {state==='recording'?'Cancel recording':'Close camera'}</button></div>
    <div className="ll-camera-preview"><video ref={preview} autoPlay muted playsInline aria-label="Live camera preview"/>
      {state==='recording'&&<span className="ll-rec-label"><i/> REC · {Math.floor(elapsed)} / {MAX_RECORDING_SECONDS}s</span>}
      {state==='requesting'&&<div className="ll-camera-message">Allow camera access to continue.</div>}
      {state==='processing'&&<div className="ll-camera-message">Preparing recorded video…</div>}
      {state==='error'&&<div className="ll-camera-message" role="alert">{message}</div>}
    </div>
    <div className="ll-camera-actions">
      {state==='ready'&&<button className="ll-primary" onClick={start}><Circle size={18} fill="currentColor"/> Start recording</button>}
      {state==='recording'&&<button className="ll-primary ll-stop" onClick={stop}><Square size={16} fill="currentColor"/> Stop & use recording</button>}
      <p>Up to 30 seconds · No microphone · Saved on this device. For speed estimation, keep the camera fixed and measure the road gate distance.</p>
    </div>
  </section>;
}

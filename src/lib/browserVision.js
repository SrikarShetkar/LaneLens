import workerUrl from 'tesseract.js/dist/worker.min.js?url';
import {findPlate} from './browserSpeed.js';
let detectorPromise;
export async function loadDetector() {
  if (!detectorPromise) detectorPromise = (async()=>{
    const tf=await import('@tensorflow/tfjs');
    const coco=await import('@tensorflow-models/coco-ssd');
    await tf.ready();
    return coco.load({base:'lite_mobilenet_v2'});
  })().catch(e=>{detectorPromise=null;throw e;});
  return detectorPromise;
}
let workerPromise;
async function ocrWorker() {
  if(!workerPromise) workerPromise=(async()=>{
    const {createWorker,PSM}=await import('tesseract.js');
    const worker=await createWorker('eng',1,{workerPath:workerUrl,workerBlobURL:false});
    await worker.setParameters({tessedit_char_whitelist:'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',tessedit_pageseg_mode:PSM.SPARSE_TEXT});
    return worker;
  })().catch(e=>{workerPromise=null;throw e;});
  return workerPromise;
}
// Work locally with the vehicle crop, center/lower plate candidates. No footage upload.
export function vehicleCrop(video,bbox){
  const [x,y,w,h]=bbox, canvas=document.createElement('canvas');
  const sw=video.videoWidth,sh=video.videoHeight;
  const sx=Math.max(0,x*sw),sy=Math.max(0,y*sh),cw=Math.max(1,Math.min(w*sw,sw-sx)),ch=Math.max(1,Math.min(h*sh,sh-sy));
  const factor=Math.min(2,900/Math.max(cw,ch));
  canvas.width=Math.max(1,Math.round(cw*factor));canvas.height=Math.max(1,Math.round(ch*factor));
  canvas.getContext('2d').drawImage(video,sx,sy,cw,ch,0,0,canvas.width,canvas.height);
  return canvas;
}
function plateCandidate(source,rel) {
  const [x,y,w,h]=rel, c=document.createElement('canvas');
  const sw=source.width*w,sh=source.height*h,scale=Math.min(5,Math.max(1,480/sw));
  c.width=Math.max(1,Math.round(sw*scale));c.height=Math.max(1,Math.round(sh*scale));
  const ctx=c.getContext('2d');ctx.filter='grayscale(1) contrast(1.7)';ctx.drawImage(source,source.width*x,source.height*y,sw,sh,0,0,c.width,c.height);
  return c;
}
export async function recognizeVehiclePlate(source) {
  const worker=await ocrWorker();
  let best={plate:'',confidence:0,raw:'',crop:null};
  for(const rel of [[.13,.48,.74,.48],[.22,.27,.56,.65],[0,0,1,1]]){
    const crop=plateCandidate(source,rel),{data}=await worker.recognize(crop);
    const plate=findPlate(data.text);
    if(plate && data.confidence>=35 && data.confidence>best.confidence)best={plate,confidence:data.confidence,raw:data.text,crop:crop.toDataURL('image/jpeg',.85)};
    if(best.confidence>=80)break;
  }
  return best;
}
export async function terminateOcr(){
  const pending=workerPromise;workerPromise=null;
  if(pending)try{await (await pending).terminate();}catch{}
}

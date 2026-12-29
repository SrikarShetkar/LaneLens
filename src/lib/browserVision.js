import workerUrl from 'tesseract.js/dist/worker.min.js?url';
import {findPlate} from './browserSpeed.js';
let detectorPromise;
export async function loadDetector() {
  if (!detectorPromise) detectorPromise = (async()=>{
    const tf=await import('@tensorflow/tfjs');
    const coco=await import('@tensorflow-models/coco-ssd');
    await tf.ready();
    return coco.load({base:'lite_mobilenet_v2',modelUrl:'/vision/model.json'});
  })().catch(e=>{detectorPromise=null;throw e;});
  return detectorPromise;
}
let workerPromise;
async function ocrWorker() {
  if(!workerPromise) workerPromise=(async()=>{
    const {createWorker,PSM}=await import('tesseract.js');
    const worker=await createWorker('eng',1,{workerPath:workerUrl,workerBlobURL:false,corePath:location.origin+'/vision',langPath:location.origin+'/vision'});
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
// Bright, horizontally elongated connected regions are additional plate
// candidates (white/yellow plates). Bounded downscaled scan; no detection claim.
function brightPlateRegions(source){
  const c=document.createElement('canvas');
  c.width=Math.min(320,source.width);c.height=Math.max(1,Math.round(source.height*c.width/source.width));
  const ctx=c.getContext('2d',{willReadFrequently:true});ctx.drawImage(source,0,0,c.width,c.height);
  const {data}=ctx.getImageData(0,0,c.width,c.height),w=c.width,h=c.height;
  const mask=new Uint8Array(w*h), queue=new Int32Array(w*h),regions=[];
  for(let i=0;i<mask.length;i++){
    const r=data[4*i],g=data[4*i+1],b=data[4*i+2];
    mask[i]=((Math.min(r,g,b)>150&&Math.max(r,g,b)-Math.min(r,g,b)<65)||(r>165&&g>135&&b<r*.8))?1:0;
  }
  for(let i=0;i<mask.length;i++){
    if(!mask[i])continue;
    let head=0,tail=1,minX=w,maxX=0,minY=h,maxY=0;
    queue[0]=i;mask[i]=0;
    while(head<tail){
      const n=queue[head++],x=n%w,y=Math.floor(n/w);
      minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y);
      for(const j of [x>0?n-1:-1,x<w-1?n+1:-1,y>0?n-w:-1,y<h-1?n+w:-1]){
        if(j>=0&&mask[j]){mask[j]=0;queue[tail++]=j;}
      }
    }
    const rw=maxX-minX+1,rh=maxY-minY+1,ratio=rw/rh;
    if(ratio<1.9||ratio>8||rw<w*.15||rh<h*.045||rw>w*.92||rh>h*.4||tail/(rw*rh)<.35)continue;
    const margin=Math.max(1,Math.round(rh*.06));
    const x=Math.max(0,minX-margin),y=Math.max(0,minY-margin);
    regions.push({rel:[x/w,y/h,(Math.min(w,maxX+margin+1)-x)/w,(Math.min(h,maxY+margin+1)-y)/h],score:tail*(1-Math.abs(4-ratio)/10)});
  }
  return regions.sort((a,b)=>b.score-a.score).slice(0,2).map(r=>r.rel);
}
export async function recognizeVehiclePlate(source) {
  const worker=await ocrWorker();
  const {PSM}=await import('tesseract.js');
  let best={plate:'',confidence:0,raw:'',crop:null};
  // Try a tight single-line crop as well as sparse multi-line text.
  // This remains a heuristic: no plate is accepted without visual review.
  for(const [rel,mode] of [
    ...brightPlateRegions(source).map(rel=>[rel,PSM.SINGLE_LINE]),
    [[.13,.48,.74,.48],PSM.SPARSE_TEXT],
    [[.12,.56,.76,.32],PSM.SINGLE_LINE],
    [[.2,.25,.6,.6],PSM.SPARSE_TEXT],
    [[0,0,1,1],PSM.SPARSE_TEXT]
  ]){
    const crop=plateCandidate(source,rel);
    await worker.setParameters({tessedit_pageseg_mode:mode});
    const {data}=await worker.recognize(crop);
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

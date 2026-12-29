// Normalized image coordinates, media timestamps, and independently measured gate distance.
export const VEHICLE_CLASSES = new Set(['car', 'truck', 'bus', 'motorcycle']);
export const normalizePlate = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const platePattern = /^(?:[A-Z]{2}\d{2}[A-Z]{1,3}\d{4}|\d{2}BH\d{4}[A-Z]{1,2})$/;
export function findPlate(text) {
  const compact = normalizePlate(text);
  if (platePattern.test(compact)) return compact;
  const candidates = compact.match(/[A-Z]{2}\d{2}[A-Z]{1,3}\d{4}|\d{2}BH\d{4}[A-Z]{1,2}/g) || [];
  return candidates.length === 1 ? candidates[0] : '';
}
const cross = (a, b) => a.x * b.y - a.y * b.x;
const sub = (a, b) => ({x:a.x-b.x,y:a.y-b.y});
export function intersectionFraction(start, end, gate) {
  const r = sub(end,start), s = sub(gate[1],gate[0]);
  const denominator = cross(r,s);
  if (Math.abs(denominator) < 1e-9) return null;
  const q = sub(gate[0],start);
  const t = cross(q,s)/denominator, u = cross(q,r)/denominator;
  return t > 0 && t <= 1 && u >= 0 && u <= 1 ? t : null;
}
export function validateGates(points) {
  if (!Array.isArray(points) || points.length !== 4 || points.some(p=>!p||!Number.isFinite(p.x)||!Number.isFinite(p.y)||p.x<0||p.x>1||p.y<0||p.y>1)) return false;
  if (Math.hypot(points[0].x-points[1].x,points[0].y-points[1].y) < .08 || Math.hypot(points[2].x-points[3].x,points[2].y-points[3].y) < .08) return false;
  const a = sub(points[1],points[0]), b = sub(points[3],points[2]);
  const denom = cross(a,b);
  if (Math.abs(denom) > 1e-9) {
    const q = sub(points[2],points[0]), t = cross(q,b)/denom,u = cross(q,a)/denom;
    if(t >= 0 && t <= 1 && u >= 0 && u <= 1) return false;
  }
  const midA = {x:(points[0].x+points[1].x)/2,y:(points[0].y+points[1].y)/2};
  const midB = {x:(points[2].x+points[3].x)/2,y:(points[2].y+points[3].y)/2};
  return Math.hypot(midA.x-midB.x,midA.y-midB.y) >= .04;
}
function iou(a,b) {
  const x = Math.max(0,Math.min(a[0]+a[2],b[0]+b[2])-Math.max(a[0],b[0]));
  const y = Math.max(0,Math.min(a[1]+a[3],b[1]+b[3])-Math.max(a[1],b[1]));
  return x*y/(a[2]*a[3]+b[2]*b[3]-x*y || 1);
}
const ground = box => ({x:box[0]+box[2]/2,y:box[1]+box[3]});
function createTracker({points,distance,limit,interval=.2,plateOnly=false,minScore=.5}) {
  if (![.25,.5].includes(minScore) || (!plateOnly && (!validateGates(points) || !Number.isFinite(distance) || distance < 2 || distance > 150 ||
      !Number.isFinite(limit) || limit < 5 || limit > 200)) || !Number.isFinite(interval) || interval <= 0) throw new Error('Invalid calibration.');
  const gates=plateOnly?[]:[points.slice(0,2),points.slice(2,4)];
  let tracks=[], nextId=1, lastTime=-Infinity;
  return {
    update(detections,time) {
      if (!Number.isFinite(time) || time<=lastTime) throw new Error('Frame timestamps must strictly increase.');
      lastTime=time;
      tracks=tracks.filter(track=>time-track.time<=Math.max(.65,interval*2.5));
      const boxes=detections.filter(d=>VEHICLE_CLASSES.has(d.class) && d.score>=minScore && d.bbox.length===4 && d.bbox.every(Number.isFinite) && d.bbox[2]>0 && d.bbox[3]>0);
      const pairs=[];
      for(let i=0;i<tracks.length;i++) for(let j=0;j<boxes.length;j++){
        const old=tracks[i], det=boxes[j], p=ground(old.bbox),q=ground(det.bbox);
        const displacement=Math.hypot(p.x-q.x,p.y-q.y), overlap=iou(old.bbox,det.bbox);
        if (old.class===det.class && displacement<=Math.min(.16,Math.max(.055,old.bbox[2]*.9,old.bbox[3]*.9)) && (overlap>.06 || displacement<.055)) pairs.push({i,j,score:overlap*2+1-displacement/.16});
      }
      pairs.sort((a,b)=>b.score-a.score);
      const usedT=new Set(),usedD=new Set(),events=[],visible=[];
      for(const {i,j,score} of pairs){
        if(usedT.has(i)||usedD.has(j)) continue;
        usedT.add(i);usedD.add(j);
        const tr=tracks[i],det=boxes[j], curr=ground(det.bbox),previous=ground(tr.bbox);
        // If assignment is nearly tied, do not measure this track.
        if(pairs.some(p=>(p.i===i&&p.j!==j||p.j===j&&p.i!==i)&&Math.abs(p.score-score)<.1))tr.ambiguous=true;
        if(time-tr.time>interval*1.7)tr.ambiguous=true;
        tr.samples++;
        const crossings=gates.map((gate,index)=>({index,fraction:intersectionFraction(previous,curr,gate)})).filter(c=>c.fraction!==null).sort((a,b)=>a.fraction-b.fraction);
        for(const {index,fraction} of crossings){
          const at=tr.time+fraction*(time-tr.time);
          if(!tr.first){tr.first={gate:index,time:at};continue;}
          if(tr.finished)continue;
          // Re-crossing the first gate invalidates this measurement (turnaround or jitter).
          if(tr.first.gate===index){tr.ambiguous=true;continue;}
          tr.finished=true;
          const seconds=at-tr.first.time, speed=distance/seconds*3.6, lower=distance/(seconds+interval)*3.6, upper=seconds>interval?distance/(seconds-interval)*3.6:Infinity;
          if(!tr.ambiguous && tr.samples>=4 && seconds>=Math.max(.6,interval*3) && Number.isFinite(speed) && speed>=2 && speed<=250){
            events.push({trackId:tr.id,vehicle:det.class,seconds,speed,lower,upper,limit,overspeed:lower>limit,at,frameTime:time,bbox:[...det.bbox],direction:tr.first.gate===0?'A → B':'B → A'});
          }
        }
        tr.bbox=det.bbox;tr.time=time;tr.score=det.score;visible.push(tr);
      }
      boxes.forEach((d,j)=>{if(!usedD.has(j)){const track={id:nextId++,class:d.class,bbox:d.bbox,time,score:d.score,samples:1,first:null,finished:false,ambiguous:false};tracks.push(track);visible.push(track);}});
      return {tracks:visible,events};
    }
  };
}
export function createSpeedTracker(options){return createTracker(options);}
// Plate scans track vehicles without fabricating calibration or speed.
export function createPlateTracker(interval=.2,minScore=.5){return createTracker({plateOnly:true,interval,minScore});}
export function createPrototypeChallan(event,plate,confirmed) {
  const registration=normalizePlate(plate);
  if(!event?.overspeed || !Number.isFinite(event.speed) || !Number.isFinite(event.limit) || !Number.isFinite(event.at) || !Number.isFinite(event.lower) || event.lower<=event.limit || !platePattern.test(registration) || !confirmed) throw new Error('A measured overspeed and visually confirmed registration are required.');
  return {reference:'LL-DEMO-'+globalThis.crypto.randomUUID().split('-')[0].toUpperCase(),type:'PROTOTYPE CHALLAN — NOT AN OFFICIAL NOTICE',registration,vehicle:event.vehicle,speedKmh:Math.round(event.speed*10)/10,conservativeSpeedKmh:Math.round(event.lower*10)/10,limitKmh:event.limit,mediaTimeSeconds:Math.round(event.at*100)/100,generatedAt:new Date().toISOString(),plateSource:event.plate&&registration===event.plate?'OCR, manually confirmed':'Operator corrected from evidence'};
}

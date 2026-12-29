import test from 'node:test';
import assert from 'node:assert/strict';
import {intersectionFraction,validateGates,createSpeedTracker,createPlateTracker,findPlate,createPrototypeChallan} from '../../src/lib/browserSpeed.js';
const gates=[{x:.1,y:.3},{x:.9,y:.3},{x:.1,y:.7},{x:.9,y:.7}];
test('interpolated crossing uses a finite gate segment',()=>{
 assert.ok(Math.abs(intersectionFraction({x:.5,y:.2},{x:.5,y:.4},gates.slice(0,2))-.5)<1e-8);
 assert.equal(intersectionFraction({x:.95,y:.2},{x:.95,y:.4},gates.slice(0,2)),null);
 assert.equal(validateGates(gates),true);
 assert.equal(validateGates([gates[0],gates[3],gates[1],gates[2]]),false);
});
function measure(limit,direction=1){
 const tracker=createSpeedTracker({points:gates,distance:20,limit,interval:.2});
 const events=[];
 for(let i=0;i<=12;i++){
  const bottom=direction===1?.16+i*.06:.84-i*.06;
  events.push(...tracker.update([{class:'car',score:.9,bbox:[.43,bottom-.18,.14,.18]}],i*.2).events);
 }
 return events;
}
test('calibrated 20m / 1.333s estimates 54 km/h and gates overspeed conservatively',()=>{
 const [result,...remaining]=measure(40);assert.equal(remaining.length,0);
 assert.ok(Math.abs(result.speed-54)<.01);assert.equal(result.overspeed,true);
 assert.equal(measure(50)[0].overspeed,false);
 assert.ok(Math.abs(measure(40,-1)[0].speed-54)<.01);
});
test('one-gate and short/ambiguous tracks do not create measurements',()=>{
 const tracker=createSpeedTracker({points:gates,distance:20,limit:40});
 for(let i=0;i<5;i++)assert.equal(tracker.update([{class:'car',score:.9,bbox:[.43,.04+i*.05,.14,.18]}],i*.2).events.length,0);
});
test('challan requires confirmed registration and conservative overspeed',()=>{
 const event=measure(40)[0];
 assert.equal(findPlate('TS 09 AB 1234'),'TS09AB1234');
 assert.equal(findPlate('21 BH 1234 AA'),'21BH1234AA');
 assert.throws(()=>createPrototypeChallan(event,'bad',true));
 assert.throws(()=>createPrototypeChallan(event,'TS09AB1234',false));
 assert.throws(()=>createPrototypeChallan({...event,overspeed:false},'TS09AB1234',true));
 assert.match(createPrototypeChallan(event,'TS09AB1234',true).type,/NOT AN OFFICIAL NOTICE/);
});

test('invalid coordinates and gate reversal cannot produce a measurement',()=>{
 assert.equal(validateGates([{x:NaN,y:.3},...gates.slice(1)]),false);
 assert.equal(validateGates([{x:-.1,y:.3},...gates.slice(1)]),false);
 const tracker=createSpeedTracker({points:gates,distance:20,limit:40});
 const bottoms=[.16,.22,.28,.34,.28,.22,.28,.34,.40,.46,.52,.58,.64,.70,.76];
 const results=bottoms.flatMap((bottom,i)=>tracker.update([{class:'car',score:.9,bbox:[.43,bottom-.18,.14,.18]}],i*.2).events);
 assert.deepEqual(results,[]);
});
test('non-finite measurement cannot create a prototype record',()=>{
 const event=measure(40)[0];
 for(const field of ['speed','limit','at','lower'])assert.throws(()=>createPrototypeChallan({...event,[field]:NaN},'ZZ99AA1234',true));
});

test('plate-only tracking has real track IDs but never creates a speed or overspeed event',()=>{
 const tracker=createPlateTracker(.2);
 const tracks=new Set();
 for(let i=0;i<10;i++){
  const out=tracker.update([{class:'car',score:.9,bbox:[.43,.1+i*.025,.14,.18]},{class:'person',score:.99,bbox:[.1,.1,.1,.2]}],i*.2);
  out.tracks.forEach(track=>tracks.add(track.id));
  assert.deepEqual(out.events,[]);
 }
 assert.equal(tracks.size,1);
 assert.throws(()=>createPrototypeChallan({vehicle:'car',overspeed:false},'ZZ99AA1234',true));
});

test('only the YOLO configuration accepts vehicle scores below 0.5',()=>{
 const car={class:'car',score:.42,bbox:[.43,.1,.14,.18]};
 assert.equal(createPlateTracker().update([car],0).tracks.length,0);
 assert.equal(createPlateTracker(.2,.25).update([car],0).tracks.length,1);
 assert.equal(createPlateTracker(.2,.25).update([{...car,score:.24}],0).tracks.length,0);
 assert.throws(()=>createPlateTracker(.2,0));
});

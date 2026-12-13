((root)=>{
'use strict';
const Base=typeof module!=='undefined'&&module.exports?require('./student-number-window-local.js'):root.PilotRoster;
const Anchors=typeof module!=='undefined'&&module.exports?require('./header-anchor-translation-local.js'):root.PilotHeaderAnchors;
const drift=(a,b)=>Math.hypot(a.dxMm-b.dxMm,a.dyMm-b.dyMm);
function read(gray,w,h,T,diag={}){
 const first=Base.read(gray,w,h,T,diag);
 diag.translation=null;
 if(first.kind!=='not-id-sheet'||typeof T!=='function')return first;
 const info={attempted:true,agreement:false,dxMm:null,dyMm:null,fourPassed:false,elapsedMs:null};
 diag.translation=info;
 const began=performance.now();
 try{
  const marks=Anchors.measure(gray,w,h,T)?.filter(Boolean)??[];
  if(marks.length<3||marks.some((a,i)=>marks.slice(i+1).some(b=>drift(a,b)>.25)))return first;
  info.agreement=true;
  const med=(axis)=>{const s=marks.map(x=>x[axis]).sort((a,b)=>a-b);return (s[(s.length-1)>>1]+s[s.length>>1])/2;};
  const dxMm=med('dxMm'),dyMm=med('dyMm');
  info.dxMm=dxMm;info.dyMm=dyMm;
  if(Math.hypot(dxMm,dyMm)>1)return first;
  const d={},next=Base.read(gray,w,h,(x,y)=>T(x+dxMm,y+dyMm),d);
  info.fourPassed=d.header?.length===4&&d.header.every(h=>h.good);
  if(!info.fourPassed)return first;
  return next.kind==='number'?{...next,translation:{dxMm,dyMm}}:next;
 }catch{return first;}finally{info.elapsedMs=Math.round((performance.now()-began)*1000)/1000;}
}
function forWindow(frames){
 const corrected=frames.filter(r=>r?.kind==='number'&&r.translation);
 const inconsistent=corrected.some((a,i)=>corrected.slice(i+1).some(b=>drift(a.translation,b.translation)>.25));
 return {inconsistent,ids:inconsistent?frames.map(r=>r?.kind==='number'&&r.translation?{kind:'not-id-sheet'}:r):frames};
}
const api=Object.freeze({read,forWindow});if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.PilotIDTranslation=api;
})(typeof globalThis!=='undefined'?globalThis:this);

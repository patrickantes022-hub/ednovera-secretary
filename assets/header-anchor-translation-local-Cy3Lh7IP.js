((root)=>{
'use strict';
const marks=[[35,14.8],[93,14.8],[35,23.6],[93,23.6]];


const round=(n,scale=100)=>Math.round(n*scale)/scale;
function measure(gray,w,h,T){
 if(typeof T!=='function'||w<2||h<2||gray.length!==w*h)return null;
 const at=(x,y)=>{const [u,v]=T(x,y);if(!Number.isFinite(u+v)||u<0||v<0||u>=w-1||v>=h-1)return NaN;
 const i=Math.floor(u),j=Math.floor(v),a=u-i,b=v-j,p=j*w+i;
 return (1-b)*((1-a)*gray[p]+a*gray[p+1])+b*((1-a)*gray[p+w]+a*gray[p+w+1]);};


 const offsets=(limit,step)=>Array.from({length:1+Math.round(2*limit/step)},(_,i)=>round(-limit+i*step));
 const range=offsets(2.25,.25);
 const anchors=marks.map(([x,y])=>{
   const plane=[];for(const dy of range)for(const dx of range){const v=at(x+dx,y+dy);if(!Number.isFinite(v))return null;plane.push({dx,dy,v});}
   const levels=plane.map(p=>p.v).sort((a,b)=>a-b),dark=levels[Math.floor(levels.length*.08)],light=levels[Math.floor(levels.length*.83)],contrast=light-dark;
   if(contrast<32)return null;
   const pts=plane.filter(p=>p.v<dark+.5*contrast);
   if(pts.length<10||pts.some(p=>Math.abs(p.dx)===2.25||Math.abs(p.dy)===2.25))return null;
   const dx=pts.reduce((n,p)=>n+p.dx,0)/pts.length,dy=pts.reduce((n,p)=>n+p.dy,0)/pts.length;
   return Math.hypot(dx,dy)<=1.5?{dxMm:round(dx),dyMm:round(dy),contrast:round(contrast)}:null;
 });
 return anchors;
}
const api=Object.freeze({measure});if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.PilotHeaderAnchors=api;
})(typeof globalThis!=='undefined'?globalThis:this);

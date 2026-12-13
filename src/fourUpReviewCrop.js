const reviewAngles=Array.from({length:16},(_,i)=>[Math.cos(i*Math.PI/8),Math.sin(i*Math.PI/8)]);
function reviewProjection(frame,L){
  const {q,gray,w,h}=frame;
  if(!q||gray?.length!==w*h||w<2||h<2)return null;
  const map=globalThis.PilotOMR.homography(L.marks,q);if(!map)return null;
  const sample=(x,y)=>{const [u,v]=map(x,y),ix=Math.floor(u),iy=Math.floor(v);return ix>=0&&ix<w&&iy>=0&&iy<h?gray[iy*w+ix]:NaN;};
  return {sample};
}
function reviewCropQuality(projection,L,i){
  const {sample}=projection,row=L.rows[i],r=L.radius,contrasts=[];
  const median=items=>[...items].sort((a,b)=>a-b)[Math.floor(items.length/2)];
  for(const [x,y] of row){
    const at=(u,v,k)=>sample(x+u*r*k,y+v*r*k);
    const surrounding=reviewAngles.map(([u,v])=>at(u,v,1.32));
    const outline=reviewAngles.map(([u,v])=>Math.min(at(u,v,.8),at(u,v,.95),at(u,v,1.08)));
    const core=[sample(x,y),...reviewAngles.map(([u,v])=>at(u,v,.24)),...reviewAngles.map(([u,v])=>at(u,v,.48))];
    if([...surrounding,...outline,...core].some(v=>!Number.isFinite(v)))return null;
    const paper=median(surrounding),contrast=paper-median(outline);
    // White stock is normal; clipping is a hotspot brighter than nearby paper,
    // or a saturated area where the expected printed outline has washed out.
    if(contrast<24||outline.filter(v=>v>=249).length>=4||
      (paper<=243&&core.filter(v=>v>=249).length>=2))return null;
    contrasts.push(contrast);
  }
  const typical=median(contrasts),weakest=Math.min(...contrasts);
  return weakest>=.5*typical?typical+weakest:null;
}
function chooseRowPreview(frames,L,i){
  let best=null, high=-Infinity;
  for(const frame of frames){
    const p=reviewProjection(frame,L);if(!p)continue;
    const quality=reviewCropQuality(p,L,i);
    if(quality!==null&&quality>=high){best=p;high=quality;}
  }
  return best;
}
export function rowCrop(frames,L,i){
  const p=chooseRowPreview(frames,L,i);if(!p)return null;
  const row=L.rows[i],[first,y]=row[0],last=row.at(-1)[0],dy=L.radius+.25;
  const minX=first-L.radius-1,maxX=last+L.radius+1,dw=240,dh=Math.round(dw*2*dy/(maxX-minX));
  const crop=document.createElement("canvas");crop.width=dw;crop.height=dh;
  crop.setAttribute("role","img");crop.setAttribute("aria-label","Camera crop for item "+(i+1));
  const cc=crop.getContext("2d"),out=cc.createImageData(dw,dh);
  for(let j=0;j<dh;j++)for(let k=0;k<dw;k++){
    const px=p.sample(minX+(k+.5)*(maxX-minX)/dw,y-dy+(j+.5)*2*dy/dh);
    if(!Number.isFinite(px))return null;
    const dst=(j*dw+k)*4;out.data[dst]=out.data[dst+1]=out.data[dst+2]=px;out.data[dst+3]=255;
  }
  cc.putImageData(out,0,0);return crop;
}

export const hasRowPreview = (frames, layout, item) => Boolean(chooseRowPreview(frames, layout, item));

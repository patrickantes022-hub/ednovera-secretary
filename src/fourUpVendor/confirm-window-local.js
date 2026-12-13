((root)=>{
'use strict';
const MAX_FRAMES=6, WINDOW_MS=600, MIN_SAMPLE_GAP_MS=90;
function classify(frames,index){
  let value, votes=0, conflict=false, unsafe=false, abstained=false, hasDouble=false;
  for(const frame of frames){
    const x=frame.readings[index];
    const cause=frame.rowDiagnostics?.find(d=>d.item===index+1)?.cause;
    if(x==='Double'){hasDouble=true;continue;}
    if(x==='Unclear'){abstained=true;unsafe ||= cause!=='row-untrusted'&&cause!=='in-between-darkness';continue;}
    if(!['A','B','C','D','E','Skipped'].includes(x)){unsafe=true;continue;}
    if(value===undefined)value=x;
    if(value===x)votes++;else conflict=true;
  }
  if(hasDouble)return 'Double';
  if(conflict||unsafe||votes<2||(value==='Skipped'&&abstained))return 'Unclear';
  return value;
}
function resolve(frames){return Array.from({length:60},(_,i)=>classify(frames,i));}
const api={MAX_FRAMES,WINDOW_MS,MIN_SAMPLE_GAP_MS,resolve};
if(typeof module!=='undefined'&&module.exports)module.exports=api;
else root.PilotConfirm=Object.freeze(api);
})(typeof window==='undefined'?globalThis:window);

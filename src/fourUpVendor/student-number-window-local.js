

((root)=>{
'use strict';
const xs=Array.from({length:10},(_,i)=>41+5.2*i),ys=[14.8,19.2,23.6],anchors=[[35,14.8],[93,14.8],[35,23.6],[93,23.6]];
const angles=Array.from({length:12},(_,i)=>[Math.cos(i*Math.PI/6),Math.sin(i*Math.PI/6)]);
const med=a=>[...a].sort((x,y)=>x-y)[a.length>>1];
function read(gray,w,h,T,diag){
 if(diag){diag.header=[];diag.rows=[];diag.pixelsPerMm=null;}
 if(typeof T!=='function')return {kind:'not-id-sheet'};
 const pixel=(x,y)=>{
   const [u,v]=T(x,y),i=Math.round(u),j=Math.round(v);
   return Number.isFinite(i+j)&&i>=0&&j>=0&&i<w&&j<h?gray[j*w+i]:NaN;
 };
 const samples=(x,y,r)=>angles.map(([a,b])=>pixel(x+a*r,y+b*r));
 const center=(x,y,r)=>med([pixel(x,y),...samples(x,y,r)]);
 const finite=a=>a.every(Number.isFinite);
 if(diag){const a=T(41,19.2),b=T(46.2,19.2);const scale=Math.hypot(a[0]-b[0],a[1]-b[1])/5.2;diag.pixelsPerMm=Number.isFinite(scale)?Math.round(scale*100)/100:null;}
 const refs=anchors.map(([x,y])=>{
   const ins=[pixel(x,y),pixel(x-.40,y-.40),pixel(x+.40,y-.40),pixel(x-.40,y+.40),pixel(x+.40,y+.40)];
   const outs=samples(x,y,1.65);
   const ink=med(ins),paper=med(outs),range=paper-ink;
   const ref={ink,paper,range,good:finite([...ins,...outs])&&range>=48&&ins.every(z=>paper-z>=Math.max(32,.54*range))&&outs.filter(z=>z-ink>=Math.max(27,.60*range)).length>=10};
   if(diag)diag.header.push({good:ref.good,range:Number.isFinite(range)?range:null,inside:ins.filter(z=>paper-z>=Math.max(32,.54*range)).length,outside:outs.filter(z=>z-ink>=Math.max(27,.60*range)).length});return ref;
 });
 if(refs.some(x=>!x.good))return {kind:'not-id-sheet'};
 let digits='',reasons=[];
 for(let j=0;j<3;j++){
   const y=ys[j];const ranges=refs.map(r=>r.range);const ref=med(ranges);
   const bubble=xs.map((x,i)=>{
     const rim=samples(x,y,2.05);const bg=med(rim),mid=center(x,y,.62);
     const dark=angles.map(([a,b])=>Math.min(...[1.32,1.50,1.68].map(r=>pixel(x+r*a,y+r*b))));
     const hits=dark.filter(v=>bg-v>=Math.max(14,.20*ref)).length;
     const good=finite([...rim,mid,...dark])&&hits>=6&&bg-Math.min(...dark)>=Math.max(24,.32*ref);
     return {i,good,bg,mid,hits,score:(bg-mid)/ref};
   });
   if(diag){const scores=bubble.map(b=>b.score).filter(Number.isFinite).sort((a,b)=>b-a);const round=n=>Number.isFinite(n)?Math.round(n*1000)/1000:null;diag.rows.push({code:"ok",peak:round(scores[0]),second:round(scores[1]),gap:round(scores[0]-scores[1]),outlines:Math.min(...bubble.map(b=>b.hits)),contrast:ref});}
   if(bubble.some(b=>!b.good)){if(diag)diag.rows[j].code="unclear-grid";reasons.push({position:j+1,kind:'unclear-grid'});continue;}
   const paper=med(bubble.map(b=>b.bg));
   if(bubble.some(b=>paper-b.bg>=Math.max(15,.19*ref)&&paper-b.mid>=.22*ref)){if(diag)diag.rows[j].code='unclear-overfill';reasons.push({position:j+1,kind:'unclear-overfill'});continue;}
   const ranked=bubble.sort((a,b)=>b.score-a.score),[high,runner]=ranked;
   if(high.score<.16)reasons.push({position:j+1,kind:'blank'});
   else if(runner.score>=.37)reasons.push({position:j+1,kind:'double'});
   else if(high.score<.49||runner.score>=.20||high.score-runner.score<.32)reasons.push({position:j+1,kind:'unclear-mark'});
   else digits+=high.i;
 }
 if(diag)for(const reason of reasons)diag.rows[reason.position-1].code=reason.kind;
 return reasons.length?{kind:'review',reasons}:{kind:'number',number:digits};
}
function match(frames,roster,seen){
 if(!Array.isArray(frames)||frames.length<2||frames.some(r=>r?.kind!=='number'))return {kind:'review',code:'unreadable',reason:'Student number missing or unclear. Shade one digit in each row.'};
 const number=frames[0].number;
 if(!/^\d{3}$/.test(number)||frames.some(r=>r.number!==number))return {kind:'review',code:'disagreement',reason:'Camera frames disagree on the student number. Hold still and scan again.'};
 const matches=roster.filter(row=>row.number===number);
 if(matches.length!==1)return {kind:'review',code:matches.length?'duplicate-roster':'unknown-number',reason:matches.length?'Student number appears twice in this class.':'Student number '+number+' is not on this class roster. Check the shaded digits and scan again.',number};
 if(seen.has(number))return {kind:'review',code:'repeat-scan',reason:'This student already has a scan in this class during this session.',number};
 return {kind:'matched',number,student:matches[0]};
}
const rosters=Object.freeze({
 'practice-a':Object.freeze([{number:'027',name:'Ari Santos (fictional)'},{number:'104',name:'Mika Reyes (fictional)'}]),
 'practice-b':Object.freeze([{number:'027',name:'Jo Cruz (fictional)'},{number:'302',name:'Sami Flores (fictional)'}])
});

function idWindowState(frames){
 const clean=[];
 let unsafe=false;
 for(const f of frames){
   if(f?.kind==='number'&&typeof f.number==='string'&&/^[0-9]{3}$/.test(f.number)){clean.push(f);continue;}
   // These frames are supplied only by a verified answer-grid window for one sheet.
   if(f?.kind==='not-id-sheet')continue;
   if(f?.kind==='review'&&Array.isArray(f.reasons)&&f.reasons.length>0&&f.reasons.every(r=>r?.kind==='unclear-grid'))continue;
   unsafe=true;
 }
 if(clean.some(f=>f.number!==clean[0].number))return {state:'blocked',code:'disagreement',clean};
 if(unsafe)return {state:'blocked',code:'unreadable',clean};
 return {state:clean.length>=2?'ready':'waiting',code:'unreadable',clean};
}
function matchWindow(frames,roster,seen){
 const s=idWindowState(frames);
 if(s.state==='ready')return match(s.clean,roster,seen);
 if(s.code==='disagreement')return {kind:'review',code:s.code,reason:'Camera frames disagree on the student number. Hold still and scan again.'};
 return {kind:'review',code:'unreadable',reason:'Student number missing or unclear. Shade one digit in each row.'};
}
function canFinish(answers,frames,checkStudentNumber){
 return answers.every(a=>a!=='Unclear')&&(!checkStudentNumber||idWindowState(frames).state!=='waiting');
}

const api={read,match,rosters,idWindowState,matchWindow,canFinish};if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.PilotRoster=Object.freeze(api);
})(typeof window==='undefined'?globalThis:window);



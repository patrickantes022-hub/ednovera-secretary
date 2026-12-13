import type { AnswerLearner, AnswerSession, AnswerSheet } from "./format";
import { app, click, escape, setCamera, show } from "./view";
import { assessmentMarks, fourUpLearner, fourUpRow, type ConfirmedMark, type PilotMark } from "./fourUpAdapter";
import layout from "./fourUpLayout.json";
import { hasRowPreview, rowCrop } from "./fourUpReviewCrop.js";
import optics from "./fourUpVendor/omr-grid-cut-accuracy-local.js?url&no-inline";
import confirmation from "./fourUpVendor/confirm-window-local.js?url&no-inline";
import rosterReader from "./fourUpVendor/student-number-window-local.js?url&no-inline";
import header from "./fourUpVendor/header-anchor-translation-local.js?url&no-inline";
import translation from "./fourUpVendor/student-number-translation-local.js?url&no-inline";

type Point = {x:number;y:number};
type Id = {kind:string;number?:string;translation?:unknown;reasons?:unknown[]};
type Shape = {ok:true;q:Point[];readings:PilotMark[]} | {ok:false;reason:string};
type Frame = Extract<Shape,{ok:true}> & {rowDiagnostics?:unknown[];id:Id;gray:Uint8Array;w:number;h:number};
type MapPoint = (x:number,y:number)=>[number,number];
const pilot=globalThis as unknown as {
  PilotOMR: {read(g:Uint8Array,w:number,h:number,l:typeof layout,p:{timelineProbe:boolean;rowDiagnostics?:unknown[]}):Shape;
    homography(m:number[][],q:Point[]):MapPoint|undefined};
  PilotConfirm: {MAX_FRAMES:number;WINDOW_MS:number;MIN_SAMPLE_GAP_MS:number;resolve(f:Frame[]):PilotMark[]};
  PilotRoster: {canFinish(a:PilotMark[],ids:Id[],check:boolean):boolean;idWindowState(ids:Id[]):{state:string;clean:Id[]}};
  PilotIDTranslation: {read(g:Uint8Array,w:number,h:number,t:MapPoint|undefined,p:object):Id;forWindow(r:Id[]):{ids:Id[]}};
};

let readerReady: Promise<void> | undefined;
function loadPilot() {
  if (!readerReady) readerReady = (async () => {
    for (const url of [optics, confirmation, rosterReader, header, translation]) {
      await new Promise<void>((resolve, reject) => {
        const tag=document.createElement("script");
        tag.src=url;
        tag.onload=()=>{tag.remove();resolve();};
        tag.onerror=()=>{tag.remove();reject(new Error("Four-up reader unavailable"));};
        document.head.append(tag);
      });
    }
    if (!pilot.PilotOMR || !pilot.PilotConfirm || !pilot.PilotRoster || !pilot.PilotIDTranslation) {
      throw new Error("Four-up reader incomplete");
    }
  })().catch(error=>{readerReady=undefined;throw error;});
  return readerReady;
}

export function openFourUp(session:AnswerSession, section:string, already:(row:AnswerSheet)=>boolean,
  commit:(row:AnswerSheet)=>Promise<void>, back:()=>void, notice="") {
  const label=session.sections.find(s=>s.i===section)?.l;
  const banner='<p class="session-banner">'+escape(session.title)+' · '+escape(label??"")+' · '+session.items+' items</p>';
  const retry=(note="")=>openFourUp(session,section,already,commit,back,note);
  show('<button id="four-back">Back to test</button><h1>Scan a 60-item four-up sheet</h1>'+banner+
    '<p>Use bright, even light. Keep the sheet flat and avoid shadows or glare. Keep all four corner squares in view.</p>'+
    '<p id="four-hint" role="status">'+escape(notice||"Open the camera when the correct sheet is ready.")+'</p>'+
    '<div class="sheet-camera"><video class="sheet-video" muted autoplay playsinline aria-label="Four-up camera preview"></video></div>'+
    '<button id="four-start" class="primary">Open camera</button>');
  click("four-back",back);
  const video=app.querySelector<HTMLVideoElement>("video")!;
  const hint=app.querySelector<HTMLElement>("#four-hint")!;
  const start=app.querySelector<HTMLButtonElement>("#four-start")!;
  let stream:MediaStream|undefined,closed=false,timer:number|undefined,watchdog:number|undefined,callback:number|undefined;
  const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d",{willReadFrequently:true});
  const stop=()=>{
    closed=true; if(timer!==undefined)clearTimeout(timer); if(watchdog!==undefined)clearTimeout(watchdog);
    if(callback!==undefined)video.cancelVideoFrameCallback?.(callback);
    stream?.getTracks().forEach(t=>t.stop());video.srcObject=null;canvas.width=canvas.height=0;
  };
  setCamera(stop);
  const fail=(note:string)=>retry(note);

  function review(frames:Frame[], settled:PilotMark[]) {
    let marks:PilotMark[];
    try { marks=assessmentMarks(session,frames.map(f=>f.readings),settled); }
    catch(error){return fail((error as Error).message);}
    const {state,clean}=pilot.PilotRoster.idWindowState(pilot.PilotIDTranslation.forWindow(frames.map(f=>f.id)).ids);
    const candidate=fourUpLearner(session,section,state==="ready"?clean[0].number:undefined);
    const values=marks.map((m):ConfirmedMark|undefined=>m==="A"||m==="B"||m==="C"||m==="D"?m:undefined);
    for(let i=session.items;i<60;i++) if(!hasRowPreview(frames,layout,i)) return fail("Item "+(i+1)+" is outside this assessment and cannot be verified blank. No answers were saved.");
    const blanks=marks.flatMap((m,i)=>m==="Skipped"?[i]:[]);
    const crops=new Map(blanks.map(i=>[i,rowCrop(frames,layout,i)]));
    if(blanks.some(i=>!crops.get(i)))return fail("An apparent blank has no reliable preview. Nothing was saved. Scan again in even light or use the existing manual workflow.");
    let learner:AnswerLearner|undefined=candidate;
    const roster=session.learners.filter(l=>l.s===section);
    show('<button id="four-discard">Discard scan</button><h1>Review and save this scan</h1>'+banner+
      '<p>'+(candidate?'Matched '+escape(candidate.n)+'. Confirm the name and answers against the paper.':
        "No reliable match. Choose a learner in this section only after checking the paper.")+'</p>'+
      '<label for="four-learner">Learner</label><select id="four-learner"><option value="">Choose the learner</option>'+
        roster.map(l=>'<option value="'+escape(l.c)+'"'+(l===candidate?' selected':'')+'>'+String(l.k).padStart(3,"0")+' · '+escape(l.n)+'</option>').join("")+'</select>'+
      (session.items<60?'<label><input id="four-tail" type="checkbox"> I checked items '+(session.items+1)+'–60 on the paper. They are blank.</label>':'<span></span>')+
      '<p id="four-review-status" role="status"></p><ol id="four-answers"></ol>'+
      '<button id="four-save" class="primary" disabled>Confirm and save scan</button><p id="four-problem" role="alert"></p>');
    const list=app.querySelector<HTMLOListElement>("#four-answers")!;
    const chooser=app.querySelector<HTMLSelectElement>("#four-learner")!;
    const status=app.querySelector<HTMLElement>("#four-review-status")!;
    const problem=app.querySelector<HTMLElement>("#four-problem")!;
    const save=app.querySelector<HTMLButtonElement>("#four-save")!;
    const discard=app.querySelector<HTMLButtonElement>("#four-discard")!;
    const tail=app.querySelector<HTMLInputElement>("#four-tail");
    let saving=false;
    function update(){
      const remaining=values.filter(v=>v===undefined).length;
      const row=learner&&fourUpRow(session,section,learner,values);
      const duplicate=Boolean(row&&already(row));
      status.textContent=remaining?remaining+" item(s) need a decision. Nothing has been saved.":
        duplicate?"This learner already has a saved or pending scan. This scan cannot replace it.":"Check the learner and answers, then confirm.";
      save.disabled=saving||!row||duplicate||Boolean(tail&&!tail.checked);
    }
    for(let i=0;i<marks.length;i++){
      const li=document.createElement("li"), label=document.createElement("label"), select=document.createElement("select");
      const crop=crops.get(i);
      label.textContent="Item "+(i+1)+(marks[i]==="Skipped"?" — apparent blank; check the paper":marks[i]==="Unclear"?" — unclear":marks[i]==="Double"?" — double mark":"");
      if(crop)li.append(crop);
      for(const [v,name] of [["","Choose…"],["A","A"],["B","B"],["C","C"],["D","D"],["-","Left blank"],["*","Double / invalid"]]){
        const option=document.createElement("option");option.value=v;option.textContent=name;select.append(option);
      }
      select.value=values[i]??"";
      select.onchange=()=>{values[i]=select.value as ConfirmedMark||undefined;update();};
      label.append(select);li.append(label);list.append(li);
    }
    chooser.onchange=()=>{learner=roster.find(l=>l.c===chooser.value);update();};
    if(tail)tail.onchange=update;
    discard.onclick=()=>{if(!saving)retry("Discarded. No answers were saved.");};
    save.onclick=async()=>{
      const row=learner&&fourUpRow(session,section,learner,values);
      if(!row||saving||already(row)||(tail&&!tail.checked))return;
      saving=true;save.disabled=discard.disabled=true;chooser.disabled=true;
      for(const field of list.querySelectorAll("select"))field.disabled=true;
      try { await commit(row); }
      catch(error) { problem.textContent=(error as Error).message; saving=false;discard.disabled=chooser.disabled=false;
        for(const field of list.querySelectorAll("select"))field.disabled=false;update(); }
    };
    update();
  }

  start.onclick=async()=>{
    if(closed||start.disabled)return;
    start.disabled=true;
    try{
      if(!ctx||!navigator.mediaDevices?.getUserMedia)throw new Error("Camera access is unavailable.");
      await loadPilot();if(closed)return;
      stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:"environment"},width:{ideal:1920},height:{ideal:1080}}});
      if(closed){stream.getTracks().forEach(t=>t.stop());return;}
      video.srcObject=stream;await video.play();if(closed)return;
      let windowFrames:Frame[]=[], opened=0, last=0,lastVideo=-1,firstSeen:number|undefined;
      const started=performance.now(), confirm=pilot.PilotConfirm;
      function tick(){
        if(closed)return;
        const now=performance.now();
        if(windowFrames.length && now-opened>=confirm.WINDOW_MS){
          const complete=windowFrames;windowFrames=[];
          if(complete.length>=2&&now-last<=200){review(complete,confirm.resolve(complete));return;}
        }
        if(now-(firstSeen??started) >= (firstSeen===undefined?10000:5000)){
          fail("No reliable scan was confirmed. Nothing was saved. Check the corners and lighting.");return;
        }
        watchdog=window.setTimeout(tick,70);
      }
      function queue(){
        if(closed)return;
        if(video.requestVideoFrameCallback)callback=video.requestVideoFrameCallback(read);
        else timer=window.setTimeout(read,55);
      }
      function read(){
        if(closed)return;
        const context=ctx!;
        try {
          if(!video.videoWidth||video.currentTime===lastVideo){queue();return;}
          lastVideo=video.currentTime;
          const size=Math.min(1,1600/Math.max(video.videoWidth,video.videoHeight));
          const w=Math.round(size*video.videoWidth),h=Math.round(size*video.videoHeight);
          if(canvas.width!==w)canvas.width=w;if(canvas.height!==h)canvas.height=h;
          context.drawImage(video,0,0,w,h);
          const data=context.getImageData(0,0,w,h).data,gray=new Uint8Array(w*h);
          for(let i=0;i<gray.length;i++)gray[i]=(77*data[i*4]+150*data[i*4+1]+29*data[i*4+2])>>8;
          const profile:{timelineProbe:boolean;rowDiagnostics?:unknown[]}={timelineProbe:true};
          const read=pilot.PilotOMR.read(gray,w,h,layout,profile),now=performance.now();
          if(!read.ok){windowFrames=[];hint.textContent=read.reason;queue();return;}
          firstSeen??=now;
          const anchor=windowFrames[0], same=anchor&&anchor.w===w&&anchor.h===h&&
            anchor.q.every((p,i)=>Math.hypot(p.x-read.q[i].x,p.y-read.q[i].y)<Math.min(w,h)*.045);
          if(anchor&&same&&now-opened>=confirm.WINDOW_MS&&windowFrames.length>=2&&now-last<=200){
            review(windowFrames,confirm.resolve(windowFrames));return;
          }
          if(!same||now-opened>=confirm.WINDOW_MS){windowFrames=[];opened=now;}
          if(!windowFrames.length||now-last>=confirm.MIN_SAMPLE_GAP_MS){
            const id=pilot.PilotIDTranslation.read(gray,w,h,pilot.PilotOMR.homography(layout.marks,read.q),{});
            windowFrames.push({...read,gray,w,h,id,rowDiagnostics:profile.rowDiagnostics});last=now;
            const answers=confirm.resolve(windowFrames), ids=pilot.PilotIDTranslation.forWindow(windowFrames.map(f=>f.id)).ids;
            if(windowFrames.length>=confirm.MAX_FRAMES||(windowFrames.length>=2&&pilot.PilotRoster.canFinish(answers,ids,true))){
              review(windowFrames,answers);return;
            }
          }
          hint.textContent="Form found. Hold still.";queue();
        }catch{fail("The camera image could not be checked. Nothing was saved.");}
      }
      queue();watchdog=window.setTimeout(tick,70);
    }catch{if(!closed)fail("Could not start the camera. Nothing was saved.");}
  };
}

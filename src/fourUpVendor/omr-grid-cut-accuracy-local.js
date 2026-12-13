/* Isolated scanner pilot. No uploads, Ednovera integration or persistence. */
(function(global){
const clamp=(x,lo,hi)=>Math.min(hi,Math.max(lo,x));
const directions=Array.from({length:12},(_,i)=>[Math.cos(i*Math.PI/6),Math.sin(i*Math.PI/6)]);
const outlineRadii=[.86,.94,1,1.06,1.12];
function markerCandidates(g,w,h){
  const scale=Math.min(1,600/Math.max(w,h)), dw=Math.round(w*scale), dh=Math.round(h*scale);

  const dark=new Uint8Array(dw*dh), queue=new Int32Array(dw*dh), small=new Uint8Array(dw*dh);
  const stride=dw+1, sum=new Int32Array(stride*(dh+1));
  const xs=Array.from({length:dw},(_,x)=>Math.round(x*(w-1)/(dw-1)));
  for(let y=0;y<dh;y++){const sy=Math.round(y*(h-1)/(dh-1))*w; let row=0;
    for(let x=0;x<dw;x++){const v=g[sy+xs[x]];small[y*dw+x]=v;row+=v;sum[(y+1)*stride+x+1]=sum[y*stride+x+1]+row;}
  }
  const win=clamp(Math.round(Math.min(dw,dh)*.054),10,28);
  for(let y=0;y<dh;y++){
    const a=Math.max(0,y-win)*stride,b=Math.min(dh,y+win+1)*stride;
    const nr=(b-a)/stride;
    for(let x=0;x<dw;x++){
      const l=Math.max(0,x-win),r=Math.min(dw,x+win+1);
      const local=(sum[b+r]-sum[b+l]-sum[a+r]+sum[a+l])/((r-l)*nr);
      dark[y*dw+x]=local-small[y*dw+x]>=Math.max(17,local*.125);
    }
  }
  const list=[];
  for(let i=0;i<dark.length;i++){
    if(!dark[i])continue;
    let n=1,p=0,x0=dw,x1=0,y0=dh,y1=0,sx=0,sy=0; dark[i]=0;queue[0]=i;
    while(p<n){
      const k=queue[p++],x=k%dw,y=(k/dw)|0;
      x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);sx+=x;sy+=y;
      if(x>0&&dark[k-1]){dark[k-1]=0;queue[n++]=k-1;}
      if(x<dw-1&&dark[k+1]){dark[k+1]=0;queue[n++]=k+1;}
      if(y>0&&dark[k-dw]){dark[k-dw]=0;queue[n++]=k-dw;}
      if(y<dh-1&&dark[k+dw]){dark[k+dw]=0;queue[n++]=k+dw;}
    }
    const a=x1-x0+1,b=y1-y0+1,fill=n/(a*b);
    if(a>=6&&b>=6&&a<=65&&b<=65&&a/b>.54&&a/b<1.85&&fill>.61&&x0>1&&y0>1&&x1<dw-2&&y1<dh-2) list.push({x:sx/n*(w-1)/(dw-1),y:sy/n*(h-1)/(dh-1),n,fill});
  }
  return list.sort((a,b)=>b.n*b.fill-a.n*a.fill).slice(0,16);
}
function homography(src,dst){
  const a=[];
  for(let i=0;i<4;i++){
    let [x,y]=src[i],{x:u,y:v}=dst[i];
    a.push([x,y,1,0,0,0,-u*x,-u*y,u],[0,0,0,x,y,1,-v*x,-v*y,v]);
  }
  for(let k=0;k<8;k++){
    let j=k;for(let i=k+1;i<8;i++)if(Math.abs(a[i][k])>Math.abs(a[j][k]))j=i;
    if(Math.abs(a[j][k])<1e-9)return null;
    [a[k],a[j]]=[a[j],a[k]]; const d=a[k][k];for(let c=k;c<9;c++)a[k][c]/=d;
    for(let i=0;i<8;i++)if(i!==k){const m=a[i][k];for(let c=k;c<9;c++)a[i][c]-=m*a[k][c];}
  }
  const [A,B,C,D,E,F,G,H]=a.map(r=>r[8]);
  return (x,y)=>{const z=G*x+H*y+1;return [(A*x+B*y+C)/z,(D*x+E*y+F)/z];};
}
function read(g,w,h,L,profile){
  let candidates=markerCandidates(g,w,h);
  let depth=0;const stage=(level,name)=>{if(profile&&level>=depth){depth=level;profile.stage=name;}};
  if(profile)profile.cornerCandidates=candidates.length;
  stage(0,'too-few-corners');if(candidates.length<4)return {ok:false,reason:'Show all four black corner marks.'};
  const at=(x,y)=>g[clamp(Math.round(y),0,h-1)*w+clamp(Math.round(x),0,w-1)];
  const avg=(T,x,y,r)=>{
    let s=0,n=0;for(let i=-2;i<=2;i++)for(let j=-2;j<=2;j++)if(i*i+j*j<=5){s+=at(...T(x+i*r/2,y+j*r/2));n++;}
    return s/n;
  };
  stage(1,'shape');const hypotheses=[];
  for(let a=0;a<candidates.length-3;a++)for(let b=a+1;b<candidates.length-2;b++)for(let c=b+1;c<candidates.length-1;c++)for(let d=c+1;d<candidates.length;d++){
    let points=[a,b,c,d].map(i=>candidates[i]);
    let sizes=points.map(p=>p.n); if(Math.max(...sizes)>Math.min(...sizes)*1.65)continue;
    const cx=points.reduce((s,p)=>s+p.x,0)/4,cy=points.reduce((s,p)=>s+p.y,0)/4;
    points.sort((p,q)=>Math.atan2(p.y-cy,p.x-cx)-Math.atan2(q.y-cy,q.x-cx));
    const sides=points.map((p,i)=>Math.hypot(p.x-points[(i+1)%4].x,p.y-points[(i+1)%4].y));
    if(Math.min(...sides)<Math.min(w,h)*.30 || Math.max(...sides)/Math.min(...sides)>2.45)continue;
    let area=0;for(let i=0;i<4;i++){let p=points[i],q=points[(i+1)%4];area+=p.x*q.y-p.y*q.x;}
    area=Math.abs(area)/2;
    if(area<w*h*.18)continue;
    if(profile)profile.shapePassed=true;
    stage(2,'orientation');
    for(let j=0;j<4;j++){
      const q=points.slice(j).concat(points.slice(0,j)),T=homography(L.marks,q); if(!T)continue;
      let c0=T(...L.orientation);
      if(!c0.every(Number.isFinite))continue;
      const oDark=avg(T,...L.orientation,.58),oPaper=avg(T,L.orientation[0]+2.6,L.orientation[1],.55);
      if(oPaper-oDark<27)continue;
      const dx=L.marks[1][0]-L.marks[0][0],dy=L.marks[2][1]-L.marks[1][1];
      const sx=(sides[j]+sides[(j+2)%4])/(2*dx),sy=(sides[(j+1)%4]+sides[(j+3)%4])/(2*dy);
      if(sx/sy<.66||sx/sy>1.51||Math.min(sx,sy)*L.radius*2<12)continue;
      stage(3,'corner-squares');const half=L.markerSize/2;
      const stats=L.marks.map(([x,y],i)=>{
        const probes=[[-.77,-.77],[.77,-.77],[-.77,.77],[.77,.77],[0,0]];
        const d=probes.map(([a,b])=>at(...T(x+a*half,y+b*half)));
        const r=half+1.25;
        const ring=[[-1,0],[1,0],[0,-1],[0,1]].map(([a,b])=>at(...T(x+a*r,y+b*r))).sort((a,b)=>a-b);
        const paper=(ring[1]+ring[2])/2,ink=d.reduce((sum,v)=>sum+v,0)/d.length;
        const [u,v]=T(x,y),[a,b]=T(x+L.markerSize,y),[c,e]=T(x,y+L.markerSize);
        const estimated=Math.abs((a-u)*(e-v)-(b-v)*(c-u))*Math.min(1,600/Math.max(w,h))**2;
        const ratio=q[i].n/estimated;
        if(paper-ink<38 || d.some(g=>paper-g<Math.max(23,(paper-ink)*.55)) ||
           ring.filter(g=>g-ink>=26).length<3 || ratio<.47 || ratio>1.55)return null;
        return {paper,ink,contrast:paper-ink};
      });
      if(stats.some(x=>!x))continue;
      if(oPaper-oDark<stats[3].contrast*.42){stage(3,'orientation-contrast');continue;}
      hypotheses.push({T,q,stats,area,cx,cy}); break;
    }
  }
  if(!hypotheses.length)return {ok:false,reason:'Keep one whole form in view. Try brighter, even lighting if all four marks are visible.'};
  stage(4,'grid');hypotheses.sort((a,b)=>b.area-a.area);

  const median=v=>{const a=v.sort((x,y)=>x-y);return (a[Math.floor((a.length-1)/2)]+a[Math.ceil((a.length-1)/2)])/2;};
  function evaluateGrid({T,q,stats}){
  let reliableRows=0;
  const observe=([x,y])=>{
      const core=avg(T,x,y,L.radius*.61);
      const bg=median(directions.map(([i,j])=>at(...T(x+L.radius*1.23*i,y+L.radius*1.23*j))));
      const cx=clamp((x-L.marks[0][0])/(L.marks[1][0]-L.marks[0][0]),0,1);
      const cy=clamp((y-L.marks[0][1])/(L.marks[3][1]-L.marks[0][1]),0,1);
      const blend=k=>stats[0][k]*(1-cx)*(1-cy)+stats[1][k]*cx*(1-cy)+stats[2][k]*cx*cy+stats[3][k]*(1-cx)*cy;
      const reference=blend('contrast')*clamp(bg/Math.max(blend('paper'),1),.72,1.15);
      let outline=0;
      const threshold=Math.max(11,.14*reference);
      // Each direction is dark if any of its original five samples is dark.
      // Only five directions are required; stop once that same decision is known.
      for(const [i,j] of directions){
        for(const r of outlineRadii){
          if(bg-at(...T(x+r*L.radius*i,y+r*L.radius*j))>=threshold){outline++;break;}
        }
        if(outline>=5)break;
      }
      return {paper:bg,core,reference,outline,good:reference>=32&&outline>=5};
  };
  const alignedRows=[], rowDiagnostics=profile?[]:null;
  const itemScores=profile?.itemProbe?[]:null;
  const readings=L.rows.map((row,index)=>{
    const observations=row.map(observe);
    const reliablePaper=observations.map(m=>m.paper).sort((a,b)=>a-b);
    const rowPaper=reliablePaper[Math.floor(reliablePaper.length*.65)];
    const aligned=observations.every(m=>m.good); alignedRows[index]=aligned; if(aligned)reliableRows++;
    const sample=(cause,scores)=>{if(itemScores)itemScores[index]=[cause,scores[0],scores[1]];};
    const report=(cause,scores)=>{sample(cause,scores);if(rowDiagnostics)rowDiagnostics.push({item:index+1,cause,minContrast:Math.min(...observations.map(m=>m.reference)),minOutlineHitsUpTo5:Math.min(...observations.map(m=>m.outline)),darkest:scores[0],secondDarkest:scores[1]});return 'Unclear';};
    if(!aligned){
      if(!rowDiagnostics)return 'Unclear';
      const scores=observations.map(m=>clamp((m.paper-m.core)/Math.max(m.reference,1),0,1)).sort((a,b)=>b-a);
      return report('row-untrusted',scores);
    }
    const overfill=observations.some(m=>rowPaper-m.paper>Math.max(12,m.reference*.19)&&rowPaper-m.core>m.reference*.20);
    const touching=row.slice(0,-1).some(([x,y],i)=>{
      const mid=(x+row[i+1][0])/2,contrast=(observations[i].reference+observations[i+1].reference)/2;
      return avg(T,mid,y,.32)<rowPaper-Math.max(19,contrast*.35);
    });
    const order=observations.map((v,i)=>[clamp(((overfill?Math.max(rowPaper,v.paper):v.paper)-v.core)/Math.max(v.reference,1),0,1),i]).sort((a,b)=>b[0]-a[0]);
    const [v,i]=order[0],u=order[1][0];
    if(v>=.48&&u>=.42){sample('double',[v,u]);return 'Double';}
    if(overfill||touching)return report(overfill&&touching?'overfill-and-touching':overfill?'overfill':'touching',[v,u]);
    if(v<.18){sample('skipped',[v,u]);return 'Skipped';}
    if(v>=.48&&u<.24){sample('single',[v,u]);return L.letters[i];}
    return report('in-between-darkness',[v,u]);
  });
  if(reliableRows<48){if(profile?.timelineProbe)profile.maxReliable=Math.max(profile.maxReliable??0,reliableRows);stage(5,'fewer-than-48-rows');return {ok:false,reason:'The form is visible, but the answer circles are too faint or blurry to read.'};}
  // Check edge rows and the blank spaces immediately outside them to reject row shifts.
  const edgeRowHasBubbles=row=>row.filter(p=>observe(p).good).length>=row.length-1;
  for(let first=0;first<L.rows.length;){
    const x=L.rows[first][0][0];
    let last=first;
    while(last+1<L.rows.length&&L.rows[last+1][0][0]===x)last++;
    const top=L.rows[first], bottom=L.rows[last];
    const above=top.map(([x,y],i)=>[x,2*y-L.rows[first+1][i][1]]);
    const below=bottom.map(([x,y],i)=>[x,2*y-L.rows[last-1][i][1]]);
    if(!alignedRows[first]||!alignedRows[last]||edgeRowHasBubbles(above)||edgeRowHasBubbles(below))
      {stage(6,"grid-edge");if(profile?.timelineProbe){
 const pack=(kind,item,row)=>{const m=row.map(observe),n=m.filter(p=>p.good).length;
 if(kind<2?n===m.length:n<m.length-1)return null;
 return [kind,item,n,Math.min(...m.map(p=>p.outline)),Math.round(Math.min(...m.map(p=>p.reference))),Math.round(Math.max(...m.map(p=>p.paper-p.core)))];};
 (profile.badEdges??=[]).push(...[pack(0,first+1,top),pack(1,last+1,bottom),pack(2,first+1,above),pack(3,last+1,below)].filter(Boolean));
}return {ok:false,edgeRejected:true,reason:"Could not verify the first and last answer rows."};}
    first=last+1;
  }
  return {ok:true,q,readings,rowDiagnostics,itemScores};
  }
  let winner=null,edgeFailure=null;
  for(const candidate of hypotheses.slice(0,6)){
    const checked=evaluateGrid(candidate);
    if(!checked.ok){if(checked.edgeRejected)edgeFailure=checked;continue;}
    if(winner){
      const separation=Math.max(...winner.q.map((p,i)=>Math.hypot(p.x-checked.q[i].x,p.y-checked.q[i].y)));
      if(separation>Math.min(w,h)*.027){stage(7,'multiple-forms');return {ok:false,reason:'More than one form appears in view. Show one cut form at a time.'};}
      continue;
    }
    winner=checked;
  }
  if(winner){stage(8,"accepted");const {rowDiagnostics,itemScores,...result}=winner;if(profile)profile.rowDiagnostics=rowDiagnostics;if(profile?.itemProbe)profile.itemScores=itemScores;return result;}
  return winner??edgeFailure??{ok:false,reason:'The form is visible, but the answer circles are too faint or blurry to read.'};
}
function combine(a,b){return a.map((x,i)=>x==='Double'||b[i]==='Double'?'Double': x===b[i]?x:'Unclear');}
global.PilotOMR={read,combine,homography};
})(typeof window==='undefined'?globalThis:window);


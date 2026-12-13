import { expect,test,type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { deflateSync } from "fflate";
import { PNG } from "pngjs";
import { qrImage } from "../qr-image";
import { decryptAnswers,type AnswerSession } from "../../src/format";

const session:AnswerSession={format:1,kind:"answer-session",set:414,title:"Fictional four-up test",items:60,choices:4,
sheet:"MASTER",key:"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",paperVersion:3,sections:[{i:"ABC",l:"Class A"},{i:"DEF",l:"Class B"}],
learners:[{c:"ABLE",n:"Fictional A",s:"ABC",k:27},{c:"BALE",n:"Fictional B",s:"ABC",k:104},{c:"CALE",n:"Fictional C",s:"DEF",k:104}]};

async function prepare(page:Page,s:AnswerSession,q:1|2|"1-59"){
 await page.addInitScript(({data})=>{
   Object.defineProperty(window,"copiedAnswers",{value:{text:""}});
   Object.defineProperty(navigator.clipboard,"writeText",{value:async (text:string)=>{(window as unknown as {copiedAnswers:{text:string}}).copiedAnswers.text=text;}});
   Object.defineProperty(navigator.mediaDevices,"getUserMedia",{value:async()=>{
      const im=await createImageBitmap(new Blob([Uint8Array.from(atob(data),x=>x.charCodeAt(0))],{type:"image/png"}));
      const c=Object.assign(document.createElement("canvas"),{width:im.width,height:im.height}),g=c.getContext("2d")!;
      g.drawImage(im,0,0);const stream=c.captureStream(30),track=stream.getVideoTracks()[0],stop=track.stop.bind(track);
      Object.assign(window,{fourUpTestTrack:track});
      const t=setInterval(()=>{g.drawImage(im,0,0);track.requestFrame?.();},33);
      track.stop=()=>{clearInterval(t);im.close();stop();};return stream;
   }});
 },{data:(await readFile("tests/fixtures/four-up-q"+q+".png")).toString("base64")});
 await page.goto("./");
 await page.getByRole("button",{name:"Check answer sheets",exact:true}).click();
 await page.getByRole("button",{name:"Scan test code",exact:true}).click();
 const zipped=Buffer.from(deflateSync(Buffer.from(JSON.stringify(s))));
 const hash=createHash("sha256").update(zipped).digest("hex").slice(0,8);
 const {pixels,width}=qrImage("EDNANS1."+hash+".1.1."+zipped.toString("base64url"));
 await page.locator("#qr-photo-file").setInputFiles({name:"fictional-session.png",mimeType:"image/png",
    buffer:PNG.sync.write({width,height:width,data:Buffer.from(pixels)})});
 await page.getByLabel("4-digit PIN",{exact:true}).fill("1264");
 await page.getByLabel("Repeat PIN",{exact:true}).fill("1264");
 await page.getByRole("button",{name:"Save test",exact:true}).click();
}
async function scan(page:Page){
 await page.getByRole("button",{name:"Scan a 60-item four-up sheet",exact:true}).click();
 await page.getByRole("button",{name:"Class A",exact:true}).click();
 await page.getByRole("button",{name:"Open camera",exact:true}).click();
}
test.describe("opt-in only",()=>{
test.skip(process.env.VITE_FOUR_UP_60!=="true","The four-up route is off in the default build");
test("new route requires blank decisions and explicit save, then sends the existing encrypted MASTER row",async({page})=>{
 await prepare(page,session,2);
 await expect(page.getByRole("link",{name:"Open blank four-up PDF"})).toHaveAttribute("href",/60-item-four-up.pdf$/);
 await expect(page.getByRole("button",{name:"Scan answer sheets",exact:true})).toBeVisible();
 await scan(page);
 await expect(page.getByRole("heading",{name:"Review and save this scan"})).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>(window as unknown as {fourUpTestTrack:MediaStreamTrack}).fourUpTestTrack?.readyState)).toBe("ended");
 await expect(page.locator("#four-learner")).toHaveValue("BALE");
 const save=page.getByRole("button",{name:"Confirm and save scan"});
 await expect(save).toBeDisabled();
 for(const n of [4,22,43]) {await expect(page.getByLabel(new RegExp("^Item "+n+" — apparent blank"))).toHaveValue("");
   await page.getByLabel(new RegExp("^Item "+n+" — apparent blank")).selectOption("-");}
 for(const n of [10,28,55]) await page.getByLabel(new RegExp("^Item "+n+" — double mark")).selectOption("*");
 await expect(save).toBeEnabled();
 // Discarding a fully reviewed but unconfirmed result still must not save it.
 await page.getByRole("button",{name:"Discard scan"}).click();
 await page.getByRole("button",{name:"Back to test"}).click();
 await expect(page.getByRole("button",{name:"Send to the laptop"})).toBeDisabled();
 await scan(page);
 for(const [i,v] of [[4,"-"],[22,"-"],[43,"-"],[10,"*"],[28,"*"],[55,"*"]] as const)
   await page.getByLabel(new RegExp("^Item "+i+" —")).selectOption(v);
 await page.getByRole("button",{name:"Confirm and save scan"}).click();
 await expect(page.getByRole("status")).toHaveText(/Confirmed and saved/);
 await page.getByRole("button",{name:"Open camera",exact:true}).click();
 await expect(page.getByRole("heading",{name:"Review and save this scan"})).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>(window as unknown as {fourUpTestTrack:MediaStreamTrack}).fourUpTestTrack?.readyState)).toBe("ended");
 for(const [i,v] of [[4,"-"],[22,"-"],[43,"-"],[10,"*"],[28,"*"],[55,"*"]] as const)
   await page.getByLabel(new RegExp("^Item "+i+" —")).selectOption(v);
 await expect(page.getByRole("button",{name:"Confirm and save scan"})).toBeDisabled();
 await expect(page.getByRole("status")).toHaveText(/cannot replace/i);
 await page.getByRole("button",{name:"Discard scan"}).click();
 await page.getByRole("button",{name:"Back to test"}).click();
 await page.getByRole("button",{name:"Send to the laptop"}).click();
 await page.getByRole("button",{name:"Copy text",exact:true}).click();
 const text=await page.evaluate(()=>(window as unknown as {copiedAnswers:{text:string}}).copiedAnswers.text);
 expect(text).toContain("EDNOVERA ANSWERS v1");
 const plain=decryptAnswers(session,Buffer.from(text.split(/\r?\n/).slice(1).join("\n").split("END")[0].replace(/\s/g,""),"base64"));
 const a=Array.from({length:60},(_,i)=>"BCDA"[i%4]); for(const n of [4,22,43])a[n-1]="-";for(const n of [10,28,55])a[n-1]="*";
 expect(JSON.parse(plain)).toEqual({format:1,kind:"answers",set:414,sheets:[{s:"ABC",k:104,a:a.join("")}]});
});
test("a marked item beyond the QR item count is refused before review or saving",async({page})=>{
 await prepare(page,{...session,items:59},1);await scan(page);
 await expect(page.getByRole("status")).toContainText("This assessment has 59 items. Item 60 is marked");
 await expect(page.getByRole("button",{name:"Confirm and save scan"})).toHaveCount(0);
 await page.getByRole("button",{name:"Back to test"}).click();
 await expect(page.getByRole("button",{name:"Send to the laptop"})).toBeDisabled();
});


test("a reliably blank unused row still requires paper confirmation",async({page})=>{
 await prepare(page,{...session,items:59},"1-59");await scan(page);
 await expect(page.getByRole("heading",{name:"Review and save this scan"})).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>(window as unknown as {fourUpTestTrack:MediaStreamTrack}).fourUpTestTrack?.readyState)).toBe("ended");
 const tail=page.locator("#four-tail"),save=page.getByRole("button",{name:"Confirm and save scan"});
 await expect(tail).not.toBeChecked();
 await expect(save).toBeDisabled();
 await tail.check();
 await expect(save).toBeEnabled();
 await save.click();
 await expect(page.getByRole("status")).toHaveText(/Confirmed and saved/);
});


});

test("default route keeps the existing scanner and hides four-up",async({page})=>{
 test.skip(process.env.VITE_FOUR_UP_60==="true","This assertion is for the default build");
 await prepare(page,session,2);
 await expect(page.getByRole("button",{name:"Scan answer sheets",exact:true})).toBeVisible();
 await expect(page.getByRole("button",{name:"Scan a 60-item four-up sheet",exact:true})).toHaveCount(0);
 await expect(page.getByRole("link",{name:"Open blank four-up PDF"})).toHaveCount(0);
});

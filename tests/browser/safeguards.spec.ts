import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { deflateSync } from "fflate";
import { PNG } from "pngjs";
import vectors from "../../format/TEST_VECTORS.json" with { type: "json" };
import { decryptAnswers, type AnswerSession } from "../../src/format";
import { LETTERS, sheetGeometry, type SheetConfig } from "../../src/omr/layout";
import { sheetSvg } from "../../src/omr/sheetSvg";
import { qrImage } from "../qr-image";
import { makeRng } from "../unit/omr/helpers/rng";
import { renderPaper, renderPhoto, type Mark } from "../unit/omr/helpers/synth";

const base: AnswerSession = JSON.parse(vectors.answerSheets.session.json);
const session: AnswerSession = { ...base, sheet: "MASTER", title: "Science · Test 1", items: 20, paperVersion: 3,
  sections: [{ i: base.sections[0].i, l: "Maple" }], learners: base.learners.filter(learner => learner.s === base.sections[0].i) };
const config: SheetConfig = { kind: "MASTER", items: 20, choices: 4, version: 3 };
const [first, second] = session.learners;
const filled = Array.from({ length: session.items }, (_, index) => index % 4);
const answers = filled.map(index => LETTERS[index]).join("");
const banner = "Science · Test 1 · Maple";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function sheetPhoto(context: BrowserContext, marks: Mark[], number: string) {
  const renderer = await context.newPage();
  const ppm = 4;
  const { width: sheetWidth, height: sheetHeight } = sheetGeometry(config.version);
  const printed = await renderer.evaluate(async ({ svg, w, h }) => {
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h });
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0, w, h);
    const rgba = ctx.getImageData(0, 0, w, h).data;
    let ink = "";
    for (let offset = 0; offset < rgba.length; offset += 4) ink += String.fromCharCode(255 - rgba[offset]);
    return btoa(ink);
  }, { svg: sheetSvg(config, { subject: "Science", term: 1, test: "Test 1" }), w: Math.round(sheetWidth * ppm), h: Math.round(sheetHeight * ppm) });
  await renderer.close();
  const rng = makeRng(818);
  const ink = Float32Array.from(Buffer.from(printed, "base64"), value => value / 255);
  const paper = renderPaper({ config, answers: marks, classNumber: number }, "dark", rng, ppm, ink);
  const { width, height, data } = renderPhoto(paper, { rot: 4, keystone: .06, w: 1050, h: 800 }, rng);
  return { name: "fictional-sheet.png", mimeType: "image/png", buffer: PNG.sync.write({ width, height, data: Buffer.from(data) }) };
}

function sessionPhoto(value: AnswerSession) {
  const zipped = Buffer.from(deflateSync(Buffer.from(JSON.stringify(value))));
  const hash = createHash("sha256").update(zipped).digest("hex").slice(0, 8);
  const { pixels, width } = qrImage(`EDNANS1.${hash}.1.1.${zipped.toString("base64url")}`);
  return { name: "fictional-session.png", mimeType: "image/png",
    buffer: PNG.sync.write({ width, height: width, data: Buffer.from(pixels) }) };
}

/** A fictional camera: no live stream unless a sheet is given. Copied files are kept on the page. */
async function fakeDevice(page: Page, live?: string) {
  await page.addInitScript(live => {
    const transfer = { copy: "" };
    Object.assign(window, { transfer });
    Object.defineProperty(navigator.clipboard, "writeText", { value: async (text: string) => { transfer.copy = text; } });
    Object.defineProperty(window, "ImageCapture", { configurable: true, value: undefined });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: async () => {
      if (!live) throw new Error("No live camera in this fixture");
      const load = async (data: string) => createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: "image/png" }));
      let image: ImageBitmap | undefined = await load(live);
      const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
      const context = canvas.getContext("2d")!;
      const draw = () => {
        context.fillStyle = "#a8a8a8";
        context.fillRect(0, 0, canvas.width, canvas.height);
        if (image) context.drawImage(image, 0, 0);
      };
      Object.assign(window, { showSheet: async (data?: string) => { image = data ? await load(data) : undefined; draw(); } });
      draw();
      const stream = canvas.captureStream(24);
      const timer = setInterval(draw, 40);
      const track = stream.getVideoTracks()[0];
      const stop = track.stop.bind(track);
      track.stop = () => { clearInterval(timer); stop(); };
      return stream;
    } });
  }, live);
}

async function install(page: Page) {
  await page.goto("./");
  await button(page, "Check answer sheets").click();
  await button(page, "Scan test code").click();
  await page.locator("#qr-photo-file").setInputFiles(sessionPhoto(session));
  await page.getByLabel("4-digit PIN").fill("1264");
  await page.getByLabel("Repeat PIN").fill("1264");
  await button(page, "Save test").click();
  await expect(button(page, "Scan answer sheets")).toBeVisible();
}

async function openTest(page: Page) {
  await button(page, "Check answer sheets").click();
  await page.getByRole("button", { name: /Science/ }).click();
}

async function copiedSheets(page: Page) {
  await button(page, "Copy text").click();
  await expect(page.getByRole("heading", { name: "Did the teacher receive it?" })).toBeVisible();
  const text = await page.evaluate(() => (window as unknown as { transfer: { copy: string } }).transfer.copy);
  const lines = text.trimEnd().split("\n").slice(1, -1);
  return JSON.parse(decryptAnswers(session, Buffer.from(lines.join(""), "base64"))).sheets;
}

test("keeps the test and section in view, names each learner, and asks about a repeated class number", async ({ page, context }) => {
  const other: Mark[] = filled.map(index => (index + 1) % 4);
  const otherAnswers = other.map(index => LETTERS[index as number]).join("");
  const one = await sheetPhoto(context, filled, "001");
  const again = await sheetPhoto(context, other, "001");
  await fakeDevice(page);
  await install(page);
  await expect(page.getByText("Personal sheets know the learner and test. Master sheets rely on the class number, so check the name after each scan.")).toBeVisible();
  await button(page, "Scan answer sheets").click();
  await expect(page.locator(".session-banner")).toHaveText(banner);
  await expect(page.getByText("Only scan Maple’s sheets for Science Test 1.")).toBeVisible();
  const choose = page.getByLabel("Use camera app");
  await choose.setInputFiles(one);
  await expect(page.locator("#scan-confirmation .master-name")).toHaveText(first.n);
  await expect(page.locator("#scan-confirmation .master-number")).toHaveText("Class number 001");
  await expect(page.locator("#scan-confirmation")).toContainText("20/20 read · 0 to check");
  await expect(page.locator(".session-banner")).toHaveText(banner);
  await page.waitForTimeout(3_000);
  await expect(page.locator("#scan-confirmation .master-name")).toBeVisible();
  await expect(button(page, "Undo last scan")).toBeVisible();

  const question = `Learner 001 (${first.n}) already has a scan for this test. Is this a different paper? Keep the first / Use this one / Skip.`;
  await choose.setInputFiles(again);
  await expect(page.getByText(question)).toBeVisible();
  await expect(page.locator(".session-banner")).toHaveText(banner);
  await button(page, "Keep the first").click();
  await expect(page.getByText("Kept the first scan. The new scan was not saved.")).toBeVisible();
  await expect(page.locator("#scan-count")).toHaveText(`1 of ${session.learners.length} scanned`);

  await choose.setInputFiles(again);
  await button(page, "Use this one").click();
  await expect(page.locator("#scan-confirmation")).toContainText("Replaced the earlier scan");
  await button(page, "Undo last scan").click();
  await button(page, "Finish scanning").click();
  await button(page, "Send to the laptop").click();
  expect(await copiedSheets(page)).toEqual([{ s: first.s, k: 1, a: answers }]);
  await button(page, "Not yet").click();
  await button(page, "Back to test").click();

  await button(page, "Scan answer sheets").click();
  await choose.setInputFiles(again);
  await button(page, "Use this one").click();
  await button(page, "Finish scanning").click();
  await button(page, "Send to the laptop").click();
  expect(await copiedSheets(page)).toEqual([{ s: first.s, k: 1, a: otherAnswers }]);
  await button(page, "Not yet").click();
  await button(page, "Back to test").click();

  await button(page, "Scan answer sheets").click();
  await choose.setInputFiles(one);
  await button(page, "Skip").click();
  await expect(page.locator("#scan-count")).toHaveText(`1 of ${session.learners.length} scanned · 1 to check`);
  await expect(page.locator("#scan-confirmation")).toContainText("Set aside to check");
});

test("shows the review note before sending and never clears a flagged scan", async ({ page, context }) => {
  const flagged: Mark[] = [...filled];
  flagged[2] = [0, 2];
  const clear = await sheetPhoto(context, filled, "001");
  const check = await sheetPhoto(context, flagged, "002");
  await fakeDevice(page);
  await install(page);
  await button(page, "Scan answer sheets").click();
  const choose = page.getByLabel("Use camera app");
  await choose.setInputFiles(clear);
  await expect(page.locator("#scan-confirmation .master-name")).toHaveText(first.n);
  await choose.setInputFiles(check);
  await expect(page.locator("#scan-confirmation .master-name")).toHaveText(second.n);
  await button(page, "Back to test").click();
  await button(page, "Back to test").click();
  await button(page, "Send to the laptop").click();
  await expect(page.getByText("1 scan still needs review. Review it first, or send without it.")).toBeVisible();
  await button(page, "Send without them").click();
  expect(await copiedSheets(page)).toEqual([{ s: first.s, k: 1, a: answers }]);
  await button(page, "Yes").click();
  await expect(page.getByText("1 scan was not in that file. Clearing keeps it on this phone.")).toBeVisible();
  await button(page, "Clear the 1 scan sent from the phone").click();
  await page.getByLabel("Teacher PIN").fill("1264");
  await button(page, "Continue").click();
  await expect(page.getByText("Cleared the 1 scan sent. 1 scan still on this phone to review or send.")).toBeVisible();
  await page.reload();
  await openTest(page);
  await button(page, "1 sheet needs a quick check").click();
  await expect(page.getByRole("list", { name: "Scans to check" })).toContainText(second.n);
});

test("refuses a photo pair when the paper leaves the frame between the two photos", async ({ page, context }) => {
  const photo = await sheetPhoto(context, filled, "001");
  const data = photo.buffer.toString("base64");
  await fakeDevice(page, data);
  await page.addInitScript(data => {
    let shots = 0;
    Object.defineProperty(window, "ImageCapture", { configurable: true, value: class {
      async takePhoto() {
        const show = (value?: string) => (window as unknown as { showSheet: (data?: string) => Promise<void> }).showSheet(value);
        // Between the first pair of photos the sheet is slid out and an identical-looking one is put down.
        if (++shots === 2) {
          await show();
          await new Promise(resolve => setTimeout(resolve, 700));
          await show(data);
          await new Promise(resolve => setTimeout(resolve, 300));
        }
        return new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: "image/png" });
      }
    } });
  }, data);
  await install(page);
  await button(page, "Scan answer sheets").click();
  await expect(page.getByRole("alert")).toHaveText("The sheet moved or changed between photos. Hold the same sheet still for a moment.");
  await expect(page.locator("#scan-confirmation .master-name")).toHaveText(first.n);
  await expect(page.locator("#scan-count")).toHaveText(`1 of ${session.learners.length} scanned`);
});

const takeover = "Ednovera is already open in another tab. Close this tab, or tap Use this tab.";
const updated = "Ednovera was updated. Tap Reload to continue.";

for (const locks of [true, false]) {
  test(`lets only one tab work${locks ? "" : " without Web Locks"}`, async ({ page, context }) => {
    if (!locks) await context.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
    await page.goto("./");
    await expect(button(page, "Check answer sheets")).toBeVisible();
    const other = await context.newPage();
    await other.goto("./");
    await expect(other.getByText(takeover)).toBeVisible();
    await expect(button(other, "Check answer sheets")).toBeHidden();
    await button(other, "Use this tab").click();
    await expect(button(other, "Check answer sheets")).toBeVisible();
    await expect(page.getByText(takeover)).toBeVisible();
    await expect(button(page, "Check answer sheets")).toBeHidden();
    await button(page, "Use this tab").click();
    await expect(button(page, "Check answer sheets")).toBeVisible();
    await expect(other.getByText(takeover)).toBeVisible();
  });
}

const database = "ednovera-secretary:/h2/";

test("stops an older tab from writing over newer data", async ({ page }) => {
  await fakeDevice(page);
  await install(page);
  // A newer version has written its data format.
  await page.evaluate(name => new Promise<void>(resolve => {
    const request = indexedDB.open(name);
    request.onsuccess = () => {
      const transaction = request.result.transaction("phone", "readwrite");
      transaction.objectStore("phone").put(99, "data-format");
      transaction.oncomplete = () => { request.result.close(); resolve(); };
    };
  }), database);
  await page.getByLabel("Review flagged sheets right away").click();
  await expect(page.getByText(updated)).toBeVisible();
  await expect(button(page, "Reload")).toBeVisible();
  const saved = await page.evaluate(name => new Promise<unknown>(resolve => {
    const request = indexedDB.open(name);
    request.onsuccess = () => {
      const read = request.result.transaction("phone").objectStore("phone").get("answer-tests");
      read.onsuccess = () => { request.result.close(); resolve(read.result.reviewImmediately); };
    };
  }), database);
  expect(saved).toBeUndefined();
  await button(page, "Reload").click();
  await expect(page.getByText(updated)).toBeVisible();
});

test("shows the Reload message when a newer version upgrades the database", async ({ page }) => {
  await page.goto("./");
  await expect(button(page, "Check answer sheets")).toBeVisible();
  await page.evaluate(name => new Promise<void>(resolve => {
    const request = indexedDB.open(name, 99);
    request.onsuccess = () => { request.result.close(); resolve(); };
  }), database);
  await expect(page.getByText(updated)).toBeVisible();
});

test("waits for a 1.3.0 tab to close, then keeps its scans", async ({ page, context }) => {
  await context.route("**/old-tab.html", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>old</title>" }));
  const old = await context.newPage();
  await old.goto("./old-tab.html");
  // What an older version holds: database version 1, scans without ids, and no listener for upgrades.
  await old.evaluate(({ name, session }) => new Promise<void>(resolve => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("phone");
    request.onsuccess = () => {
      const transaction = request.result.transaction("phone", "readwrite");
      transaction.objectStore("phone").put({ pin: { salt: "00", hash: "00" }, revision: "old",
        tests: { [session.set]: { session, sheets: [{ s: session.sections[0].i, k: 1, a: "A".repeat(session.items) }] } } }, "answer-tests");
      transaction.oncomplete = () => resolve();
    };
  }), { name: database, session });
  await page.goto("./");
  await expect(page.getByText("An older Ednovera tab is still open. Close the other Ednovera tabs. This page then continues by itself.")).toBeVisible();
  await old.close();
  await openTest(page);
  await expect(page.getByText(`1 of ${session.learners.length} scanned`)).toBeVisible();
  const ids = await page.evaluate(({ name, set }) => new Promise<unknown[]>(resolve => {
    const request = indexedDB.open(name);
    request.onsuccess = () => {
      const read = request.result.transaction("phone").objectStore("phone").get("answer-tests");
      read.onsuccess = () => { request.result.close(); resolve(read.result.tests[set].sheets.map((sheet: { id?: string }) => sheet.id)); };
    };
  }), { name: database, set: session.set });
  expect(ids[0]).toBeTruthy();
});

test("reads the licence notices offline", async ({ page, context }) => {
  await page.goto("./");
  await expect(page.getByText("Ready to use offline.", { exact: true })).toBeVisible();
  await context.setOffline(true);
  await page.reload();
  await page.getByRole("link", { name: "Licences" }).click();
  await expect(page.locator(".licences")).toContainText("MIT License - zxing-wasm");
  await expect(page.locator(".licences")).toContainText("Apache License");
  const file = await page.evaluate(async () => {
    const names = await caches.keys();
    return (await (await caches.open(names[0])).match(new URL("THIRD_PARTY_NOTICES", location.href).href))?.text();
  });
  expect(file).toContain("zxing-cpp");
});

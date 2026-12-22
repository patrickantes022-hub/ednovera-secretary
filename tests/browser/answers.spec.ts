import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { deflateSync } from "fflate";
import { PNG } from "pngjs";
import vectors from "../../format/TEST_VECTORS.json" with { type: "json" };
import { decryptAnswers, type AnswerSession } from "../../src/format";
import { buildLayout, LETTERS, sheetGeometry, type SheetConfig } from "../../src/omr/layout";
import { sheetSvg } from "../../src/omr/sheetSvg";
import { qrImage } from "../qr-image";
import { makeRng } from "../unit/omr/helpers/rng";
import { makeSheetPhoto, renderPaper, renderPhoto, type Mark } from "../unit/omr/helpers/synth";

const session: AnswerSession = JSON.parse(vectors.answerSheets.session.json);
const config: SheetConfig = { kind: session.sheet, items: session.items, choices: session.choices };
const [first, second] = session.learners;
const filled = Array.from({ length: session.items }, (_, index) => index % 4);
const expected = filled.map(index => LETTERS[index]).join("");

async function sheetPhoto(renderer: Page, answers: Mark[], qr?: string, options = config, number = "", size?: { w: number; h: number }) {
  let svg = sheetSvg(options, { subject: "General Chemistry 1", term: 2, test: "Exam", qrText: qr });
  if (qr) svg = svg.replace(/<g id="learner-qr-slot"[\s\S]*?<\/g>/, "");
  const ppm = 4;
  const { width: sheetWidth, height: sheetHeight } = sheetGeometry(options.version);
  const printed = await renderer.evaluate(async ({ svg, w, h }) => {
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(image, 0, 0, w, h);
      const rgba = ctx.getImageData(0, 0, w, h).data;
      let ink = "";
      for (let offset = 0; offset < rgba.length; offset += 4) ink += String.fromCharCode(255 - rgba[offset]);
      return btoa(ink);
    } finally {
      URL.revokeObjectURL(url);
    }
  }, { svg, w: Math.round(sheetWidth * ppm), h: Math.round(sheetHeight * ppm) });
  const rng = makeRng(818);
  const ink = Float32Array.from(Buffer.from(printed, "base64"), value => value / 255);
  const paper = renderPaper({ config: options, answers, classNumber: number, qr }, "dark", rng, ppm, ink);
  const { width, height, data } = renderPhoto(paper, { rot: 4, keystone: .06, ...(options.version === 3 ? { w: 1050, h: 800 } : {}), ...size }, rng);
  return { name: "fictional-sheet.png", mimeType: "image/png", buffer: PNG.sync.write({ width, height, data: Buffer.from(data) }) };
}

async function phoneFixture(page: Page, parts: string[], sheetImage?: string, stills?: (string | null)[]) {
  const frames = parts.map(part => {
    const { pixels, width } = qrImage(part);
    return { data: Buffer.from(pixels).toString("base64"), width };
  });
  await page.addInitScript(({ frames, sheetImage, stills }) => {
    const stillCalls: unknown[] = [];
    Object.assign(window, { stillCalls });
    Object.defineProperty(window, "ImageCapture", { configurable: true, value: stills ? class {
      async getPhotoCapabilities() { return { imageWidth: { max: 2100 }, imageHeight: { max: 1600 } }; }
      async takePhoto(size: unknown) {
        const encoded = stills![stillCalls.length];
        stillCalls.push(size);
        await new Promise(resolve => setTimeout(resolve, 70));
        if (!encoded) throw new Error("Mock still failed");
        return new Blob([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))], { type: "image/png" });
      }
    } : undefined });
    const transfer = { files: [] as File[], copy: "" };
    Object.assign(window, { answerTransfer: transfer });
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: async ({ files }: ShareData) => { transfer.files.push(...files!); } });
    Object.defineProperty(navigator.clipboard, "writeText", { value: async (text: string) => { transfer.copy = text; } });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async (constraints: MediaStreamConstraints) => {
      const idealWidth = (constraints.video as MediaTrackConstraints).width?.["ideal"];
      if (idealWidth === 4096 && sheetImage) {
        const bitmap = async (data: string) => createImageBitmap(new Blob([Uint8Array.from(atob(data), char => char.charCodeAt(0))], { type: "image/png" }));
        let image: ImageBitmap | undefined = await bitmap(sheetImage);
        const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
        const context = canvas.getContext("2d")!;
        const draw = () => {
          context.fillStyle = "#a8a8a8";
          context.fillRect(0, 0, canvas.width, canvas.height);
          if (image) context.drawImage(image, 0, 0);
        };
        Object.assign(window, { showAnswerSheet: async (data?: string) => {
          image?.close();
          image = data ? await bitmap(data) : undefined;
          draw();
        } });
        draw();
        const stream = canvas.captureStream(24);
        const timer = setInterval(draw, 40);
        const track = stream.getVideoTracks()[0];
        const stop = track.stop.bind(track);
        track.stop = () => { clearInterval(timer); image?.close(); stop(); };
        return stream;
      }
      if (!frames.length || idealWidth !== 1920) throw new Error("Use Use camera app for this fixture.");
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d")!;
      let frame = 0;
      const draw = () => {
        const { data, width } = frames[frame++ % frames.length];
        const side = Math.ceil(width * 1.6);
        if (canvas.width !== side) canvas.width = canvas.height = side;
        ctx.fillStyle = "white";
        ctx.fillRect(0, 0, side, side);
        const origin = Math.floor((side - width) / 2);
        ctx.putImageData(new ImageData(Uint8ClampedArray.from(atob(data), char => char.charCodeAt(0)), width, width), origin, origin);
      };
      draw();
      const stream = canvas.captureStream(12);
      const track = stream.getVideoTracks()[0];
      const timer = setInterval(draw, 500);
      const stop = track.stop.bind(track);
      track.stop = () => { clearInterval(timer); stop(); };
      return stream;
    }});
  }, { frames, sheetImage, stills });
}

function decodeFile(text: string) {
  const [header, ...lines] = text.trimEnd().split("\n");
  expect(header).toBe(vectors.answerSheets.returnedFile.personal.fileText.split("\n")[0]);
  expect(lines.pop()).toBe("END");
  for (const line of lines.slice(0, -1)) expect(line).toHaveLength(76);
  return JSON.parse(decryptAnswers(session, Buffer.from(lines.join(""), "base64")));
}

test("checks photographed personal sheets and returns scans in order without a score", async ({ page, context }) => {
  await page.clock.setFixedTime(new Date("2026-11-20T04:00:00Z"));
  await phoneFixture(page, vectors.answerSheets.session.parts);
  const errors: string[] = [];
  const external: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", event => { if (event.type() === "error") errors.push(event.text()); });
  context.on("request", item => {
    const url = item.url();
    if (/^https?:\/\//.test(url) && !url.startsWith("http://localhost:4182/h2/")) external.push(url);
  });
  const shot = async (name: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    if (process.env.H2_SCREENSHOTS) {
      await mkdir(process.env.H2_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: `${process.env.H2_SCREENSHOTS}/answers-${name}.png` });
    }
  };

  const renderer = await context.newPage();
  const qr = (set: number) => `EDNSHT1.${set}.${first.c}`;
  const double: Mark[] = [...filled];
  double[1] = [1, 3];
  const later = [...filled];
  later[0] = 3;
  const firstPhoto = await sheetPhoto(renderer, double, qr(session.set));
  const unreadable = await sheetPhoto(renderer, filled);
  const duplicate = await sheetPhoto(renderer, later, qr(session.set), { ...config, version: 3 });
  const wrong = await sheetPhoto(renderer, filled, qr(session.set + 1));
  const wrongLayout = await sheetPhoto(renderer, filled, qr(session.set), { ...config, choices: 5 });
  await renderer.close();

  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const choosePhoto = page.getByLabel("Use camera app");
  await page.goto("./");
  await expect(page.getByText("Ready to use offline.", { exact: true })).toBeVisible();
  await button("Check answer sheets").click();
  await button("Scan test code").click();
  await expect(page.getByRole("heading", { name: "Teacher PIN (for your teacher only)" })).toBeVisible();
  await expect(page.getByText("Your teacher chooses this PIN and keeps it secret. Don't share it with classmates.", { exact: true })).toBeVisible();
  await expect(page.getByText("You don't need it to scan sheets or send results.", { exact: true })).toBeVisible();
  await expect(page.getByText(/replace a changed test that already has scans/)).toBeVisible();
  if (process.env.P3_SCREENSHOTS) await page.screenshot({ path: `${process.env.P3_SCREENSHOTS}/phone-answer-sheets-pin-setup.png` });
  await page.getByLabel("4-digit PIN").fill("1264");
  await page.getByLabel("Repeat PIN").fill("1264");
  await button("Save test").click();
  await expect(page.getByText("General Chemistry 1 · Term 2 Exam · 60 items · 2 sections")).toBeVisible();
  await page.getByLabel("Review flagged sheets right away").check();
  await button("Scan answer sheets").click();
  await expect(page.getByText("The camera could not open. Allow camera access and reopen Scan answer sheets, or tap Use camera app.")).toBeVisible();
  await choosePhoto.setInputFiles(wrongLayout);
  await expect(page.getByRole("alert")).toHaveText(/has 5 choices per item, but the open test has 4/);
  await choosePhoto.setInputFiles(wrong);
  await expect(page.getByRole("alert")).toHaveText(/belongs to a different test\. Open that test in Ednovera/);
  await choosePhoto.setInputFiles(firstPhoto);
  await expect(page.getByRole("heading", { name: first.n })).toBeVisible();
  await expect(page.getByRole("img", { name: "Photo of answer row 2" })).toBeVisible();
  await expect(button("Save checked sheet")).toBeDisabled();
  await shot("review");
  await page.getByRole("group", { name: /Item 2 · Double mark/ }).getByRole("button", { name: "C", exact: true }).click();
  await expect(button("Save checked sheet")).toBeEnabled();
  await button("Save checked sheet").click();
  await expect(page.getByText("1 of 12 scanned", { exact: true })).toBeVisible();

  await choosePhoto.setInputFiles(unreadable);
  await expect(page.getByRole("heading", { name: "Choose the learner" })).toBeVisible();
  await page.getByLabel("Search learners").fill("bautista");
  await expect(page.getByRole("list", { name: "Learners" }).getByRole("button")).toHaveCount(1);
  await page.getByRole("button", { name: new RegExp(second.n.replaceAll(".", "\\.")) }).click();
  await expect(page.getByText("2 of 12 scanned", { exact: true })).toBeVisible();

  await choosePhoto.setInputFiles(duplicate);
  await expect(page.getByText("This learner already has a scan. Tap Keep both to choose on the laptop, or tap Discard this new scan.")).toBeVisible();
  await button("Keep both").click();
  await choosePhoto.setInputFiles(duplicate);
  await button("Discard this new scan").click();
  await expect(page.getByText("2 of 12 scanned", { exact: true })).toBeVisible();
  await context.setOffline(true);
  await page.reload();
  await button("Check answer sheets").click();
  await page.getByRole("button", { name: /General Chemistry 1/ }).click();
  await expect(page.getByText("2 of 12 scanned", { exact: true })).toBeVisible();
  await page.getByText("Not scanned yet", { exact: true }).click();
  for (const { l } of session.sections) await expect(page.getByRole("heading", { name: l })).toBeVisible();
  await expect(page.getByText(first.n)).toHaveCount(0);
  await expect(page.getByText(session.learners[2].n, { exact: false })).toBeVisible();
  await button("Send to the laptop").click();
  const download = page.waitForEvent("download");
  await button("Save file").click();
  const file = await download;
  await expect(page.getByText("Answers read — the scores will appear on the teacher's laptop.", { exact: true })).toBeVisible();
  expect(file.suggestedFilename()).toBe("answers-12-2026-11-20.txt");
  const want = {
    format: 1, kind: "answers", set: session.set,
    sheets: [
      { c: first.c, a: "AC" + expected.slice(2) },
      { c: second.c, a: expected },
      { c: first.c, a: "D" + expected.slice(1) },
    ],
  };
  expect(decodeFile(await readFile((await file.path())!, "utf8"))).toEqual(want);
  await button("Not yet").click();
  await button("Copy text").click();
  const copied = await page.evaluate(() => (window as unknown as { answerTransfer: { copy: string } }).answerTransfer.copy);
  expect(decodeFile(copied)).toEqual(want);
  await button("Not yet").click();
  await button("Share file").click();
  const shared = await page.evaluate(async () => {
    const { files } = (window as unknown as { answerTransfer: { files: File[] } }).answerTransfer;
    return files.at(-1)?.text();
  });
  expect(decodeFile(shared!)).toEqual(want);
  await expect(page.getByRole("button", { name: "Clear this test from the phone" })).toHaveCount(0);
  await button("Yes").click();
  await button("Clear this test from the phone").click();
  await page.getByLabel("Teacher PIN").fill("0000");
  await button("Continue").click();
  await expect(page.getByText("That PIN does not match.")).toBeVisible();
  await page.getByLabel("Teacher PIN").fill("1264");
  await button("Continue").click();
  await expect(page.getByText("Test cleared from this phone.")).toBeVisible();
  await page.reload();
  await button("Check answer sheets").click();
  await expect(page.getByRole("button", { name: /General Chemistry 1/ })).toHaveCount(0);
  expect(errors).toEqual([]);
  expect(external).toEqual([]);
});

function sessionPhoto(value: AnswerSession) {
  const zipped = Buffer.from(deflateSync(Buffer.from(JSON.stringify(value))));
  const hash = createHash("sha256").update(zipped).digest("hex").slice(0, 8);
  const { pixels, width } = qrImage(`EDNANS1.${hash}.1.1.${zipped.toString("base64url")}`);
  return { name: "fictional-session.png", mimeType: "image/png",
    buffer: PNG.sync.write({ width, height: width, data: Buffer.from(pixels) }) };
}

function actions(page: Page) {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  return {
    button,
    async session(value: AnswerSession) {
      await expect(button("Check answer sheets").or(button("Scan test code"))).toBeVisible();
      if (await button("Check answer sheets").isVisible()) await button("Check answer sheets").click();
      await button("Scan test code").click();
      await page.locator("#qr-photo-file").setInputFiles(sessionPhoto(value));
    },
    async newPin() {
      await expect(page.getByText("Your teacher chooses this PIN and keeps it secret. Don't share it with classmates.", { exact: true })).toBeVisible();
  await expect(page.getByText("You don't need it to scan sheets or send results.", { exact: true })).toBeVisible();
  await expect(page.getByText(/replace a changed test that already has scans/)).toBeVisible();
  if (process.env.P3_SCREENSHOTS) await page.screenshot({ path: `${process.env.P3_SCREENSHOTS}/phone-answer-sheets-pin-setup.png` });
  await page.getByLabel("4-digit PIN").fill("1264");
      await page.getByLabel("Repeat PIN").fill("1264");
      await button("Save test").click();
    },
    async enterPin(pin = "1264") {
      await page.getByLabel("Teacher PIN").fill(pin);
      await button("Continue").click();
    },
  };
}

test("scans a batch without taps, supports Undo, and persists the queue with row crops", async ({ page, context }) => {
  const renderer = await context.newPage();
  const version = 3;
  const batch = { ...session, items: 20, paperVersion: version } as const;
  const options = { ...config, items: 20, version } as const;
  const [third] = batch.learners.slice(2);
  const marks = filled.slice(0, batch.items);
  const reviewMarks: Mark[] = [...marks];
  reviewMarks[2] = [0, 2];
  const photos = [];
  for (const [learner, answers] of [[first, marks], [second, marks], [third, reviewMarks]] as const) {
    photos.push(await sheetPhoto(renderer, answers, `EDNSHT1.${batch.set}.${learner.c}`, options));
  }
  await renderer.close();
  await phoneFixture(page, [], photos[0].buffer.toString("base64"));
  await page.goto("./");
  const ui = actions(page);
  await ui.session(batch);
  await ui.newPin();
  await expect(page.getByLabel("Review flagged sheets right away")).not.toBeChecked();
  await ui.button("Scan answer sheets").click();
  const count = page.locator("#scan-count");
  const status = page.locator("#scan-confirmation");
  const changePaper = (data?: string) => page.evaluate(value =>
    (window as unknown as { showAnswerSheet: (base64?: string) => Promise<void> }).showAnswerSheet(value), data);
  async function swap(photo: typeof photos[number]) {
    await changePaper();
    await expect(page.locator("#hint")).toContainText("Fit all four black corner squares");
    await changePaper(photo.buffer.toString("base64"));
  }
  await expect(count).toHaveText("1 of 12 scanned");
  await expect(status).toContainText(`${first.n} · 20/20 read · 0 to check`);
  await changePaper(photos[1].buffer.toString("base64"));
  await expect(count).toHaveText("2 of 12 scanned");
  await expect(status).toContainText(`${second.n} · 20/20 read · 0 to check`);
  await ui.button("Undo last scan").click();
  await expect(count).toHaveText("1 of 12 scanned");
  await page.getByText("Not scanned yet", { exact: true }).click();
  await expect(page.locator("#scan-roster").getByText(second.n, { exact: false })).toBeVisible();
  await swap(photos[2]);
  await expect(count).toHaveText("2 of 12 scanned · 1 to check");
  await expect(status).toContainText(`${third.n} · 19/20 read · 1 to check`);
  const timing = await page.evaluate(() => performance.getEntriesByName("sheet-auto-capture").map(entry => Math.round(entry.duration)));
  const gaps = await page.evaluate(() => performance.getEntriesByName("sheet-frame-gap").map(entry => Math.round(entry.duration)));
  expect(timing).toHaveLength(3);
  expect(gaps).toHaveLength(3);
  expect(Math.max(...gaps)).toBeLessThan(300);
  console.log(`Three batch captures, first passing frame to saved result: ${timing.join(", ")} ms`);
  console.log(`Time from first image readback to second: ${gaps.join(", ")} ms`);
  await ui.button("Finish scanning").click();
  await expect(page.getByRole("heading", { name: "1 sheet needs a quick check" })).toBeVisible();
  await page.reload();
  await ui.button("Check answer sheets").click();
  await page.getByRole("button", { name: /General Chemistry 1/ }).click();
  // Sending covers the flagged sheet too: the send screen asks for it to be reviewed first.
  await ui.button("Send to the laptop").click();
  await expect(page.getByText("1 scan still needs review. Review it first, or send without it.")).toBeVisible();
  await expect(ui.button("Review scans first")).toBeFocused();
  await ui.button("Back to test").click();
  await ui.button("1 sheet needs a quick check").click();
  await page.getByRole("button", { name: new RegExp(third.n.replaceAll(".", "\\.")) }).click();
  const crop = page.getByRole("img", { name: "Photo of answer row 3" });
  await expect(crop).toBeVisible();
  await expect.poll(() => crop.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(220);
  await ui.button("C").click();
  await ui.button("Save checked sheet").click();
  await expect(ui.button("Send to the laptop")).toBeEnabled();
});

for (const mode of ["native", "video", "failed still"] as const) {
  test(`records the ${mode} capture source and checks both automatic photos`, async ({ page, context }) => {
    const renderer = await context.newPage();
    const version = 3;
    const batch = { ...session, items: 20, paperVersion: version } as const;
    const options = { ...config, items: 20, version } as const;
    const marks = filled.slice(0, batch.items);
    const otherMarks = [...marks];
    otherMarks[0] = 1;
    const qr = (learner: typeof first) => `EDNSHT1.${batch.set}.${learner.c}`;
    const preview = await sheetPhoto(renderer, marks, qr(first), options);
    let stills: (string | null)[] | undefined;
    if (mode !== "video") {
      const stillSize = { w: 2100, h: 1600 };
      const firstStill = await sheetPhoto(renderer, marks, qr(second), options, "", stillSize);
      const secondStill = mode === "native" ? await sheetPhoto(renderer, otherMarks, qr(second), options, "", stillSize) : undefined;
      stills = [firstStill.buffer.toString("base64"), secondStill?.buffer.toString("base64") ?? null];
    }
    await renderer.close();
    await phoneFixture(page, [], preview.buffer.toString("base64"), stills);
    await page.goto("./");
    const ui = actions(page);
    await ui.session(batch);
    await ui.newPin();
    await ui.button("Scan answer sheets").click();
    const result = mode === "native" ? `${second.n} · 19/20 read · 1 to check` : `${first.n} · 20/20 read · 0 to check`;
    await expect(page.locator("#scan-confirmation")).toContainText(result);
    await page.getByText("Having trouble?", { exact: true }).click();
    await expect(page.locator("#sheet-photo-source")).toHaveText({
      native: "Full-resolution still", video: "Video frame · still capture unavailable", "failed still": "Video frame · still capture failed",
    }[mode]);
    await expect(page.locator("#sheet-photo-size")).toHaveText(mode === "native" ? "2100 × 1600" : "1050 × 800");
    const timing = await page.evaluate(() => Math.round(performance.getEntriesByName("sheet-auto-capture")[0].duration));
    const capture = await page.locator("#sheet-photo-time").innerText();
    console.log(`O7B ${mode} — ${timing} ms first steady preview to save; ${capture} shutter to read and save`);
    if (mode !== "video") {
      expect(await page.evaluate(() => Reflect.get(window, "stillCalls"))).toEqual([
        { imageWidth: 2100, imageHeight: 1600 }, { imageWidth: 2100, imageHeight: 1600 },
      ]);
    }
    if (mode === "native") {
      await ui.button("Finish scanning").click();
      await page.getByRole("list", { name: "Scans to check" }).getByRole("button").first().click();
      await expect(page.getByRole("group", { name: "Item 1", exact: true })).toBeVisible();
      await expect(page.getByRole("img", { name: "Photo of answer row 1" })).toBeVisible();
    }
  });
}

test("hands off to the camera input and keeps large-photo review images in memory", async ({ page, context }) => {
  const renderer = await context.newPage();
  const batch = { ...session, items: 20, paperVersion: 3 } as const;
  const options = { ...config, items: 20, version: 3 } as const;
  const marks: Mark[] = filled.slice(0, batch.items);
  marks[1] = [0, 1];
  const photo = await sheetPhoto(renderer, marks, `EDNSHT1.${batch.set}.${first.c}`, options, "", { w: 4200, h: 3200 });
  await renderer.close();
  await phoneFixture(page, []);
  // Use the Image element decoder, which also handles iOS browsers without createImageBitmap.
  await page.addInitScript(() => { Object.defineProperty(window, "createImageBitmap", { value: undefined }); });
  await page.goto("./");
  const ui = actions(page);
  await ui.session(batch);
  await ui.newPin();
  await ui.button("Scan answer sheets").click();
  const input = page.getByLabel("Use camera app", { exact: true });
  await expect(input).toHaveAttribute("accept", "image/*");
  await expect(input).toHaveAttribute("capture", "environment");
  await expect(page.getByText("Clearer photos in dim light. One extra tap per sheet.")).toBeVisible();
  const fileChooser = page.waitForEvent("filechooser");
  await input.click();
  await (await fileChooser).setFiles(photo);
  await expect(page.locator("#scan-confirmation")).toContainText(`${first.n} · 19/20 read · 1 to check`);
  await page.getByText("Having trouble?", { exact: true }).click();
  await expect(page.locator("#sheet-photo-source")).toHaveText("Camera app photo");
  await expect(page.locator("#sheet-photo-size")).toHaveText("4200 × 3200");
  await ui.button("Finish scanning").click();
  const queue = page.getByRole("list", { name: "Scans to check" });
  await queue.getByRole("button").first().click();
  const crop = page.getByRole("img", { name: "Photo of answer row 2" });
  await expect(crop).toBeVisible();
  await expect.poll(() => crop.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(220);
  await page.reload();
  await ui.button("Check answer sheets").click();
  await page.getByRole("button", { name: /General Chemistry 1/ }).click();
  await ui.button("1 sheet needs a quick check").click();
  await queue.getByRole("button").first().click();
  await expect(crop).toHaveCount(0);
  await expect(page.getByText(/Use the paper sheet to check these answers/)).toBeVisible();
  await expect(ui.button("Save checked sheet")).toBeDisabled();
});

test("explains blur, glare, darkness and tilt before saving anything", async ({ page }) => {
  const target = { ...config, items: 20 };
  const firstBubble = buildLayout(target).columns[0].items[0].bubbles[0];
  await phoneFixture(page, []);
  await page.goto("./");
  const ui = actions(page);
  await ui.session({ ...session, items: target.items });
  await ui.newPin();
  await ui.button("Scan answer sheets").click();
  const cases = [
    [192, { blur: 3.1 }, "The photo is blurry. Hold still a moment."],
    [551, { glare: { x: firstBubble.x, y: firstBubble.y, radius: 3.6 } }, "Light is reflecting on the sheet. Tilt the phone a little or move away from the lamp."],
    [552, { gain: 0.18 }, "It's too dark. Turn on Light or move to a brighter spot."],
    [191, { keystone: 0.39, tilt: 0.17 }, "Hold the phone straighter above the sheet."],
  ] as const;
  for (const [seed, damage, guidance] of cases) {
    const { raster: { width, height, data } } = makeSheetPhoto(seed, { ...damage, config: target });
    await page.getByLabel("Use camera app").setInputFiles({ name: "fictional-camera.png", mimeType: "image/png",
      buffer: PNG.sync.write({ width, height, data: Buffer.from(data) }) });
    await expect(page.getByRole("alert")).toHaveText(guidance);
    await expect(page.locator("#scan-count")).toHaveText("0 of 12 scanned");
  }
});

for (const fallback of [false, true]) {
  test(fallback ? "takes the full photo manually when the preview worker is unavailable"
    : "shows progress and takes a stable half-page photo in under one second", async ({ page, context }) => {
    const renderer = await context.newPage();
    const photo = await sheetPhoto(renderer, filled, `EDNSHT1.${session.set}.${first.c}`, { ...config, version: 3 });
    await renderer.close();
    await phoneFixture(page, [], photo.buffer.toString("base64"));
    if (fallback) {
      await page.addInitScript(() => {
        const NativeWorker = window.Worker;
        window.Worker = class extends NativeWorker {
          constructor(url: string | URL, options?: WorkerOptions) {
            if (String(url).includes("sheet-preview.worker")) throw new Error("Preview worker disabled for this fixture");
            super(url, options);
          }
        };
      });
    }
    await page.goto("./");
    const ui = actions(page);
    await ui.session(session);
    await ui.newPin();
    await ui.button("Scan answer sheets").click();
    if (fallback) {
      await expect(page.getByText("Auto capture is unavailable. Fit all four corners, then tap Take photo.")).toBeVisible();
      await ui.button("Take photo").click();
    } else {
      await expect(page.getByText("Hold still, or tap Take photo.")).toBeVisible();
      await expect(ui.button("Take photo")).toBeEnabled();
      await expect(page.getByRole("progressbar", { name: "Hold steady for automatic capture" })).toBeVisible();
    }
    await expect(page.locator("#scan-confirmation")).toContainText(`${first.n} · ${session.items}/${session.items} read · 0 to check`);
    const timing = await page.evaluate(() => performance.getEntriesByName("sheet-auto-capture").map(entry => entry.duration));
    if (fallback) expect(timing).toEqual([]);
    else {
      expect(timing).toHaveLength(1);
      expect(timing[0]).toBeGreaterThanOrEqual(400);
      expect(timing[0]).toBeLessThan(1_000);
      console.log(`Stable half-page, first passing frame to full photo: ${Math.round(timing[0])} ms`);
    }
  });
}

test("explains the detected items, paper, test identity and unreadable marks", async ({ page, context }) => {
  test.setTimeout(70_000);
  await phoneFixture(page, []);
  await page.goto("./");
  const ui = actions(page);
  const preferred = { ...session, items: 20, paperVersion: 2 } as const;
  const other = { ...preferred, title: "General Science · Summative Test 2", set: session.set + 1 };
  await ui.session(other);
  await ui.newPin();
  await ui.button("Back to tests").click();
  await ui.session(preferred);
  await ui.button("Scan answer sheets").click();
  const renderer = await context.newPage();
  const qr = `EDNSHT1.${session.set}.${first.c}`;
  const half = { ...config, version: 3 } as const;
  const cases: [Promise<Awaited<ReturnType<typeof sheetPhoto>>>, RegExp][] = [
    [sheetPhoto(renderer, filled.slice(0, 50), qr, { ...half, items: 50 }), /printed for 50 items, but the test now has 20.*scan the session code again/],
    [sheetPhoto(renderer, filled.slice(0, 20), `EDNSHT1.${other.set}.${first.c}`, { ...half, items: 20 }), /different test \(General Science · Summative Test 2\).*scan its session code/],
    [sheetPhoto(renderer, filled.slice(0, 20), qr, { ...half, items: 20 }), /2-per-page size, but the test is set to 4-per-page.*or reprint/],
  ];
  const choosePhoto = page.getByLabel("Use camera app");
  for (const [photo, guidance] of cases) {
    await choosePhoto.setInputFiles(await photo);
    await expect(page.getByRole("alert")).toHaveText(guidance);
  }
  await ui.button("Use this sheet").click();
  await expect(page.getByText("1 of 12 scanned", { exact: true })).toBeVisible();
  await choosePhoto.setInputFiles(await sheetPhoto(renderer, filled.slice(0, 20), qr, { ...config, items: 20 }));
  await expect(page.getByRole("alert")).toHaveText(/full-page \(older layout\).*Set the paper size back/);
  await ui.button("Discard this scan").click();
  const white = Buffer.alloc(480 * 480 * 4, 255);
  await choosePhoto.setInputFiles({ name: "blank.png", mimeType: "image/png",
    buffer: PNG.sync.write({ width: 480, height: 480, data: white }) });
  await expect(page.getByRole("alert")).toHaveText(/corners aren't visible.*Fit all four black corner squares/);
  await renderer.close();
});

test("replaces an empty test automatically and removes it with the teacher PIN", async ({ page, context }) => {
  await phoneFixture(page, []);
  await page.goto("./");
  const ui = actions(page);
  await ui.session(session);
  await ui.newPin();
  const renderer = await context.newPage();
  const photo = await sheetPhoto(renderer, filled.slice(0, 50), `EDNSHT1.${session.set}.${first.c}`, { ...config, items: 50, version: 3 });
  await renderer.close();
  await ui.button("Scan answer sheets").click();
  await page.getByLabel("Use camera app").setInputFiles(photo);
  await expect(page.getByRole("alert")).toHaveText("This sheet was printed for 50 items, but the test now has 60. Change the test back to 50 items in Ednovera and scan the session code again — or reprint the sheets.");
  await ui.button("Back to test").click();
  await ui.button("Back to tests").click();
  await ui.session({ ...session, items: 50, paperVersion: 3 });
  await expect(page.getByText("Test updated: now 50 items (was 60).")).toBeVisible();
  await expect(ui.button("Send to the laptop")).toBeDisabled();
  await ui.button("Remove this test").click();
  await ui.enterPin("0000");
  await expect(page.getByRole("alert")).toHaveText(/That PIN does not match/);
  await ui.enterPin();
  await expect(page.getByText("Test cleared from this phone.")).toBeVisible();
  await expect(page.getByRole("list", { name: "Saved tests" })).toHaveCount(0);
});

for (const sendFirst of [false, true]) {
  test(`updates a test with existing scans after ${sendFirst ? "sending" : "discarding"} them`, async ({ page, context }) => {
    test.setTimeout(60_000);
    await phoneFixture(page, []);
    await page.goto("./");
    const ui = actions(page);
    await ui.session(session);
    await ui.newPin();
    const renderer = await context.newPage();
    const qr = `EDNSHT1.${session.set}.${first.c}`;
    const oldPhoto = await sheetPhoto(renderer, filled, qr);
    const updated = { ...session, items: 50, paperVersion: 3 } as const;
    const newPhoto = await sheetPhoto(renderer, filled.slice(0, 50), qr, { ...config, items: 50, version: 3 });
    await renderer.close();
    await ui.button("Scan answer sheets").click();
    await page.getByLabel("Use camera app").setInputFiles(oldPhoto);
    await expect(page.getByText("1 of 12 scanned", { exact: true })).toBeVisible();
    await ui.button("Back to test").click();
    await ui.button("Back to tests").click();
    await ui.session(updated);
    await expect(page.getByText(/Your teacher changed this test \(60 → 50 items\)/)).toBeVisible();
    if (sendFirst) {
      await ui.button("Send first").click();
      await ui.button("Copy text").click();
      const text = await page.evaluate(() => (window as unknown as { answerTransfer: { copy: string } }).answerTransfer.copy);
      expect(decodeFile(text).sheets).toEqual([{ c: first.c, a: expected }]);
      await ui.button("Yes").click();
      await ui.button("Use the new test").click();
    } else {
      await ui.button("Use the new test (discard 1 scan)").click();
      await ui.enterPin("0000");
      await expect(page.getByRole("alert")).toHaveText(/That PIN does not match/);
    }
    await ui.enterPin();
    await expect(page.getByText("Test updated: now 50 items (was 60).")).toBeVisible();
    await expect(ui.button("Send to the laptop")).toBeDisabled();
    await ui.button("Scan answer sheets").click();
    await page.getByLabel("Use camera app").setInputFiles(newPhoto);
    await expect(page.getByText("1 of 12 scanned", { exact: true })).toBeVisible();
    await ui.button("Back to test").click();
    await ui.button("Send to the laptop").click();
    await ui.button("Copy text").click();
    const text = await page.evaluate(() => (window as unknown as { answerTransfer: { copy: string } }).answerTransfer.copy);
    expect(decodeFile(text).sheets).toEqual([{ c: first.c, a: expected.slice(0, 50) }]);
  });
}

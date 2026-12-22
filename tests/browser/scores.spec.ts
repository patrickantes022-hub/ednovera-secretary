import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { deflateSync } from "fflate";
import vectors from "../../format/TEST_VECTORS.json" with { type: "json" };
import { decryptFile, type ScoresFile, type ScoresRequest, type Setup } from "../../src/format";
import { qrImage } from "../qr-image";

// Form 14 test scores on a 360 x 740 phone: set the class up (attendance), scan a test QR (injected camera frames), enter items and scores in
// two subjects, send the file (fake share sheet) and check the decrypted file, re-scan, edit after sending, PIN-protected removal, another
// class's QR. Fictional data only: the same class and test as the shared Rust vectors.

const scores = vectors.scores;
const code = (id: number) => vectors.learnerCodes[id - 1].code4;
const [VEDR, MZIQ, G3J6] = [code(1), code(2), code(7)];
const [MATH, FILIPINO] = [scores.event.mathematicsSubjectId, scores.event.filipinoSubjectId];

function frames(texts: string[]) {
  return texts.map(text => {
    const { pixels, width } = qrImage(text);
    return { base64: Buffer.from(pixels).toString("base64"), width };
  });
}

function setupParts(setup: Setup) {
  const compressed = Buffer.from(deflateSync(new TextEncoder().encode(JSON.stringify(setup))));
  const id = createHash("sha256").update(compressed).digest("hex").slice(0, 8);
  const count = Math.ceil(compressed.length / 675);
  return Array.from({ length: count }, (_, i) =>
    `EDNSET1.${id}.${i + 1}.${count}.${compressed.subarray(i * 675, (i + 1) * 675).toString("base64url")}`);
}

function requestParts(request: ScoresRequest) {
  const compressed = Buffer.from(deflateSync(new TextEncoder().encode(JSON.stringify(request))));
  const id = createHash("sha256").update(compressed).digest("hex").slice(0, 8);
  const count = Math.ceil(compressed.length / 675);
  return Array.from({ length: count }, (_, i) =>
    `EDNSCR1.${id}.${i + 1}.${count}.${compressed.subarray(i * 675, (i + 1) * 675).toString("base64url")}`);
}

function decodeFile(text: string, setup: Setup): ScoresFile {
  const [header, ...lines] = text.split("\n");
  expect(header).toBe(scores.scoresFile.fileText.split("\n")[0]);
  expect(lines.pop()).toBe("END");
  for (const line of lines.slice(0, -1)) expect(line).toHaveLength(76);
  return JSON.parse(decryptFile(setup, Buffer.from(lines.join(""), "base64")));
}

async function installPhone(page: Page, initial: ReturnType<typeof frames>) {
  await page.addInitScript(({ initial }) => {
    const fixture = window as Window & { __frames?: typeof initial };
    fixture.__frames = initial;
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async () => {
      const source = fixture.__frames!;
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d")!;
      let index = 0;
      const draw = () => {
        const { base64, width } = source[index++ % source.length];
        const pixels = Uint8ClampedArray.from(atob(base64), c => c.charCodeAt(0));
        const side = Math.ceil(width * 1.6);
        if (canvas.width !== side) canvas.width = canvas.height = side;
        context.fillStyle = "white";
        context.fillRect(0, 0, side, side);
        const origin = Math.floor((side - width) / 2);
        context.putImageData(new ImageData(pixels, width, width), origin, origin);
      };
      draw();
      const stream = canvas.captureStream(12);
      const track = stream.getVideoTracks()[0];
      const timer = setInterval(draw, 900);
      const stop = track.stop.bind(track);
      track.stop = () => { clearInterval(timer); stop(); };
      return stream;
    }});
    const transfer = { shared: [] as File[][] };
    Object.assign(window, { __transfer: transfer });
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: async ({ files }: ShareData) => { transfer.shared.push(files ?? []); } });
  }, { initial });
}

test("enters, sends and manages Form 14 test scores on a phone", async ({ page, context }) => {
  const setup: Setup = JSON.parse(vectors.setup.json);
  const days = 270;
  const bitmap = Buffer.alloc(Math.ceil(days / 8));
  for (let i = 0; i < days; i++) if (i % 7 < 5) bitmap[i >> 3] |= 1 << (i % 8);
  setup.calendar = { start: "2026-06-01", days, bitmap: bitmap.toString("base64url") };
  const request: ScoresRequest = JSON.parse(scores.request.json);
  expect(request.linkId).toBe(setup.linkId);

  await page.clock.setFixedTime(new Date("2026-11-20T04:00:00Z"));
  await installPhone(page, frames(setupParts(setup)));
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", event => { if (event.type() === "error") errors.push(event.text()); });
  const external: string[] = [];
  context.on("request", item => { if (!item.url().startsWith("http://localhost:4182/h2/")) external.push(item.url()); });

  const screenshots = process.env.H2_SCREENSHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const shot = async (name: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    if (screenshots) await page.screenshot({ path: `${screenshots}/${name}.png` });
  };
  const camera = (texts: string[]) => page.evaluate(next => {
    (window as Window & { __frames?: typeof next }).__frames = next;
  }, frames(texts));
  const shared = async (name = "scores-first-quarterly-exam-2026-11-20.txt") => {
    const files = await page.evaluate(async () => {
      const { shared } = (window as Window & { __transfer: { shared: File[][] } }).__transfer;
      return Promise.all(shared.at(-1)!.map(async file => ({ name: file.name, type: file.type, text: await file.text() })));
    });
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name, type: "text/plain" });
    return decodeFile(files[0].text, setup);
  };

  // ---- the class, as attendance sets it up ----
  await page.goto("./");
  await expect(page.getByText("Ready to use offline.")).toBeVisible();
  await page.getByRole("button", { name: "Attendance", exact: true }).click();
  await page.getByRole("button", { name: "Scan class code", exact: true }).click();
  await page.getByLabel("4-digit PIN").fill("1264");
  await page.getByLabel("Repeat PIN").fill("1264");
  await page.getByRole("button", { name: "Save class" }).click();
  await expect(page.getByText(setup.label, { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Home", exact: true }).click();
  await page.getByRole("button", { name: "Test scores", exact: true }).click();

  // ---- a test QR for ANOTHER class is refused ----
  await camera(requestParts({ ...request, linkId: "1234567890abcdef" }));
  await page.getByRole("button", { name: "Scan test code" }).click();
  await expect(page.getByRole("alert")).toHaveText("This test code is for another class. Scan the test code for the class shown on Home.", { timeout: 15_000 });
  await shot("02-another-class");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByText("Form 14 → My secretary, on a phone → Show the test QR")).toBeVisible();

  // ---- scan this class's test QR ----
  await camera(scores.request.parts);
  await page.getByRole("button", { name: "Scan test code" }).click();
  await expect(page.getByRole("heading", { name: "First Quarterly Exam" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Test saved: First Quarterly Exam.")).toBeVisible();
  await expect(page.getByRole("button", { name: /FILI Filipino/ })).toContainText("items: not set · 0 of 10 entered");
  await expect(page.getByRole("button", { name: /MATH Mathematics/ })).toContainText("items: 50 · 0 of 10 entered");
  await expect(page.getByRole("button", { name: "Send scores to teacher" })).toBeDisabled();
  await shot("03-subjects");

  // ---- Mathematics: items locked, three scores, a refused one ----
  await page.getByRole("button", { name: /MATH Mathematics/ }).click();
  await expect(page.getByText("Set by your teacher.")).toBeVisible();
  await expect(page.locator("#items")).toHaveCount(0);
  await expect(page.locator(".score-row")).toHaveCount(10);
  await expect(page.getByText("LACSON, Faith U.")).toHaveCount(0); // joined after the test date
  await expect(page.getByText("ILAGAN, Carla")).toHaveCount(0); // left before the test date
  await expect(page.locator("#progress")).toHaveText("0 of 10 entered");
  await page.locator(`#score-${VEDR}`).fill("42");
  await page.locator(`#score-${MZIQ}`).fill("0");
  await page.locator(`#score-${G3J6}`).fill("37.5");
  await expect(page.locator("#progress")).toHaveText("3 of 10 entered");
  const cabrera = page.locator(`#score-${code(3)}`);
  await cabrera.fill("51");
  await expect(page.locator(`#error-${code(3)}`)).toHaveText("This score is above the 50 total items. Enter a score from 0 to 50.");
  await expect(cabrera).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#progress")).toHaveText("3 of 10 entered"); // not saved until fixed
  await shot("04-refused-score");
  await page.locator(`[data-clear="${code(3)}"]`).click();
  await expect(cabrera).toHaveValue("");
  await expect(page.locator(`#error-${code(3)}`)).toBeHidden();
  // Next jumps to the next learner; a blank is not 0.
  await page.locator(`#score-${VEDR}`).focus();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.locator(`#score-${MZIQ}`)).toBeFocused();
  await expect(page.locator(`#score-${code(4)}`)).toHaveValue("");
  await shot("05-math-entered");
  await page.reload(); // each value was saved as it was typed
  await page.getByRole("button", { name: "Test scores" }).click();
  await page.getByRole("button", { name: /First Quarterly Exam/ }).click();
  await expect(page.getByRole("button", { name: /MATH Mathematics/ })).toContainText("3 of 10 entered");

  // ---- Filipino: scores wait for the items ----
  await page.getByRole("button", { name: /FILI Filipino/ }).click();
  await expect(page.locator(`#score-${VEDR}`)).toBeDisabled();
  await expect(page.getByText("Enter the total number of items first.")).toBeVisible();
  await page.locator("#items").fill("0");
  await expect(page.locator("#items-error")).toContainText("Enter a number from 0.01 to 10,000");
  await page.locator("#items").fill("40");
  await expect(page.locator("#items-error")).toBeHidden();
  await expect(page.locator(`#score-${VEDR}`)).toBeEnabled();
  await page.locator(`#score-${VEDR}`).fill("39");
  await page.locator(`#score-${MZIQ}`).fill("41");
  await expect(page.locator(`#error-${MZIQ}`)).toHaveText("This score is above the 40 total items. Enter a score from 0 to 40.");
  await page.locator(`#score-${MZIQ}`).fill("40");
  await expect(page.locator(`#error-${MZIQ}`)).toBeHidden();
  await expect(page.locator("#progress")).toHaveText("2 of 10 entered");
  await shot("06-filipino");
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: /FILI Filipino/ })).toContainText("items: 40 · 2 of 10 entered");

  // ---- send: the decrypted file is exactly what was entered ----
  await page.getByRole("button", { name: "Send scores to teacher" }).click();
  await shot("07-send");
  await page.getByRole("button", { name: "Send to teacher", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Did the teacher receive it?" })).toBeVisible();
  const expected = {
    format: 1, kind: "scores", rosterVersion: setup.rosterVersion, eventId: scores.event.id,
    subjects: [
      { i: MATH, scores: [[VEDR, "42"], [MZIQ, "0"], [G3J6, "37.5"]] },
      { i: FILIPINO, items: "40", scores: [[VEDR, "39"], [MZIQ, "40"]] },
    ],
  };
  const file = await shared();
  const { createdAt, ...rest } = file;
  expect(new Date(createdAt).toISOString()).toBe(createdAt);
  expect(rest).toEqual(expected);
  expect(JSON.stringify(file.subjects[0])).not.toContain("items"); // the teacher's locked items are never sent
  await page.getByRole("button", { name: "Not yet" }).click();
  await expect(page.getByRole("button", { name: "Send scores to teacher" })).toBeEnabled();
  await page.getByRole("button", { name: "Send scores to teacher" }).click();
  await page.getByRole("button", { name: "Send to teacher", exact: true }).click();
  await page.getByRole("button", { name: "Yes", exact: true }).click();
  await expect(page.getByText("Scores marked as sent.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send scores to teacher" })).toBeDisabled();
  await expect(page.getByRole("button", { name: /MATH Mathematics/ })).toContainText("Sent");
  await shot("08-sent");

  // ---- scanning again keeps every score; editing after a send makes it unsent again ----
  const again: ScoresRequest = { ...request, title: "First Quarterly Exam (updated)", subjects: [...request.subjects, { i: 77, c: "ART", n: "Arts", items: null, locked: false }] };
  await camera(requestParts(again));
  await page.getByRole("button", { name: "Scan test code" }).click();
  await expect(page.getByRole("heading", { name: "First Quarterly Exam (updated)" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Test updated. The scores you entered are kept.")).toBeVisible();
  await expect(page.getByRole("button", { name: /MATH Mathematics/ })).toContainText("3 of 10 entered");
  await expect(page.getByRole("button", { name: /FILI Filipino/ })).toContainText("2 of 10 entered");
  await expect(page.getByRole("button", { name: /ART Arts/ })).toContainText("items: not set");
  await shot("09-rescanned");
  await page.getByRole("button", { name: /MATH Mathematics/ }).click();
  await page.locator(`#score-${code(4)}`).fill("20");
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: "Send scores to teacher" })).toBeEnabled();
  await page.getByRole("button", { name: "Send scores to teacher" }).click();
  await page.getByRole("button", { name: "Send to teacher", exact: true }).click();
  const second = await shared("scores-first-quarterly-exam-updated-2026-11-20.txt");
  expect(second.subjects).toEqual([{ i: MATH, scores: [[VEDR, "42"], [MZIQ, "0"], [code(4), "20"], [G3J6, "37.5"]] }]);
  await page.getByRole("button", { name: "Not yet" }).click();

  // ---- the teacher PIN protects removing a test ----
  await page.getByRole("button", { name: "Remove this test from the phone" }).click();
  await expect(page.getByRole("heading", { name: "Teacher PIN needed to remove this test" })).toBeVisible();
  await page.getByLabel("Teacher PIN").fill("0000");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("That PIN does not match.")).toBeVisible();
  await page.getByLabel("Teacher PIN").fill("1264");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Removing this test will erase its unsent scores. Tap Send scores first to keep them.")).toBeVisible();
  await shot("10-remove");
  await page.getByRole("button", { name: "Remove test", exact: true }).click();
  await expect(page.getByText("Test removed from this phone.")).toBeVisible();
  await expect(page.getByText("Form 14 → My secretary, on a phone → Show the test QR")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Test scores" }).click();
  await expect(page.getByText("Form 14 → My secretary, on a phone → Show the test QR")).toBeVisible();

  // ---- attendance is untouched ----
  await page.getByRole("button", { name: "Back to home" }).click();
  await expect(page.getByText(setup.label, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Attendance", exact: true }).click();
  await page.getByRole("combobox", { name: "Month", exact: true }).selectOption("2026-11");
  await page.locator('[data-date="2026-11-03"]').click();
  await page.getByRole("button", { name: /LACSON/ }).click();
  await page.getByRole("button", { name: "Save day" }).click();
  await expect(page.getByText("1 day not yet sent")).toBeVisible();
  await shot("11-attendance-still-works");
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

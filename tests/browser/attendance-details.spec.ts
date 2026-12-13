// Attendance details on the phone, at 390x844: marking, undo, drafts, the version 2 file, the warning before a basic
// file, what is removed after receipt is confirmed, and the upgrade from 1.3.1 data. All data is fictional.
import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { deflateSync } from "fflate";
import { decryptFile, type AttendanceFile, type Setup } from "../../src/format";
import { qrImage } from "../qr-image";

test.use({ viewport: { width: 390, height: 844 } });

const dbName = "ednovera-secretary:/h2/";
const today = "2026-11-20";

function demoSetup(detailed: boolean): Setup {
  const days = 270;
  const bitmap = Buffer.alloc(Math.ceil(days / 8));
  for (let i = 0; i < days; i++) if (i % 7 < 5) bitmap[i >> 3] |= 1 << (i % 8);
  const learner = (c: string, n: string) => ({ c, n, s: "F" as const, p: [["2026-06-01", null] as [string, null]] });
  return {
    v: 1, linkId: "0123456789abcdef", key: Buffer.alloc(32, 7).toString("base64url"), label: "Grade 11 - Sampaguita",
    year: "2026-2027", rosterVersion: 3, learners: [learner("AAAA", "DEMO, Mika"), learner("BBBB", "PRACTICE, Ivo"), learner("CCCC", "SAMPLE, Tala")],
    calendar: { start: "2026-06-01", days, bitmap: bitmap.toString("base64url") },
    ...(detailed ? { attendanceFileMax: 2 as const } : {}),
  };
}

function qrFrames(setup: unknown) {
  const compressed = Buffer.from(deflateSync(new TextEncoder().encode(JSON.stringify(setup))));
  const id = createHash("sha256").update(compressed).digest("hex").slice(0, 8);
  const count = Math.ceil(compressed.length / 675);
  return Array.from({ length: count }, (_, i) => {
    const { pixels, width } = qrImage(`EDNSET1.${id}.${i + 1}.${count}.${compressed.subarray(i * 675, (i + 1) * 675).toString("base64url")}`);
    return { base64: Buffer.from(pixels).toString("base64"), width };
  });
}

/** Writes a class the way a given data format saved it, then opens the app on top of it. */
async function openWith(page: Page, setup: Setup, days: Record<string, unknown>, format: number) {
  await page.clock.setFixedTime(new Date(`${today}T00:11:00Z`)); // 8:11 AM in Manila
  await page.addInitScript(() => {
    const transfer = { fail: false, shared: [] as File[] };
    Object.assign(window, { __transfer: transfer });
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: async ({ files }: ShareData) => {
      if (transfer.fail) throw new DOMException("cancelled", "AbortError");
      transfer.shared.push(files![0]);
    }});
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async () => {
      const source = (window as unknown as { __frames: { base64: string; width: number }[] }).__frames;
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
  });
  await page.goto("./manifest.webmanifest");
  await page.evaluate(({ dbName, format, record }) => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(dbName, format);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("phone");
      store.put(format, "data-format");
      store.put(record, "class");
    };
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  }), { dbName, format, record: { setup, pin: { salt: "00", hash: "00" }, days, revision: "seed" } });
  await page.goto("./");
}

const stored = (page: Page) => page.evaluate(dbName => new Promise<{ version: number; record: any }>(resolve => {
  const request = indexedDB.open(dbName);
  request.onsuccess = () => {
    const db = request.result;
    const read = db.transaction("phone").objectStore("phone").get("class");
    read.onsuccess = () => { resolve({ version: db.version, record: read.result }); db.close(); };
  };
}), dbName);

async function sharedFile(page: Page, setup: Setup) {
  const text = await page.evaluate(() => (window as unknown as { __transfer: { shared: File[] } }).__transfer.shared.at(-1)!.text());
  const [header, ...lines] = text.split("\n");
  expect(lines.pop()).toBe("END");
  const file: AttendanceFile = JSON.parse(decryptFile(setup, Buffer.from(lines.join(""), "base64")));
  return { header, file };
}

const attendance = (page: Page) => page.getByRole("button", { name: "Attendance", exact: true }).click();
const openDay = (page: Page, date: string) => page.locator(`[data-date="${date}"]`).click();
const row = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}`) });
const press = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();

async function shot(page: Page, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const folder = process.env.A1_SHOTS;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  await page.screenshot({ path: `${folder}/${name}.png` });
}

test("marks details, restores them, sends version 2 and removes them only after receipt", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const setup = demoSetup(true);
  await openWith(page, setup, {}, 3);
  await attendance(page);
  await openDay(page, today);

  // Today: the arrival time starts at the phone's clock, can be edited and cleared.
  await row(page, "DEMO, Mika").click();
  await press(page, "Late");
  await expect(page.getByLabel("Arrival time")).toHaveValue("08:11");
  await shot(page, "phone-late-390x844");
  await press(page, "Clear time");
  await expect(page.getByLabel("Arrival time")).toHaveValue("");
  await page.getByLabel("Arrival time").fill("07:45");
  await press(page, "Save mark");
  await expect(row(page, "DEMO, Mika")).toContainText("Late · 7:45 AM");

  // Left class: the time is never filled in for the secretary.
  await row(page, "SAMPLE, Tala").click();
  await press(page, "Left class (cutting)");
  await expect(page.getByLabel("Time left")).toHaveValue("");
  await page.getByLabel("Time left").fill("10:24");
  // Choosing the same mark again keeps the typed time.
  await press(page, "Left class (cutting)");
  await expect(page.getByLabel("Time left")).toHaveValue("10:24");
  await shot(page, "phone-cutting-390x844");

  // Opening another name keeps what was just marked.
  await row(page, "PRACTICE, Ivo").click();
  await expect(row(page, "SAMPLE, Tala")).toContainText("Left class (cutting) · 10:24 AM");
  await press(page, "Absent");
  await page.getByLabel("Excuse letter brought").check();
  await press(page, "Sick");
  await expect(page.locator(".mark-editor textarea, .mark-editor input[type=text]")).toHaveCount(0);
  await expect(page.getByText("No private details needed. Your teacher decides if it is excused.")).toBeVisible();
  await shot(page, "phone-absent-390x844");
  await press(page, "Save mark");

  // Change a mark, then undo: the earlier mark and its details come back.
  await row(page, "PRACTICE, Ivo").click();
  await press(page, "Late");
  await press(page, "Save mark");
  await expect(row(page, "PRACTICE, Ivo")).toContainText("Late · 8:11 AM");
  await row(page, "PRACTICE, Ivo").click();
  await press(page, "Undo mark");
  await expect(row(page, "PRACTICE, Ivo").locator(".status")).toHaveText("Absent · Sick · Letter");
  // Undo also steps back from a mark that was only being tried.
  await press(page, "Present");
  await press(page, "Undo mark");
  await expect(row(page, "PRACTICE, Ivo").locator(".status")).toHaveText("Absent · Sick · Letter");
  await press(page, "Save mark");
  await expect(page.locator("#absent")).toHaveText("1");
  await expect(page.locator("#late")).toHaveText("1");
  await expect(page.locator("#left")).toHaveText("1");
  await press(page, "Save day");

  // The saved draft is restored after a reload.
  await page.reload();
  await attendance(page);
  await openDay(page, today);
  await expect(row(page, "DEMO, Mika")).toContainText("Late · 7:45 AM");
  await expect(row(page, "SAMPLE, Tala")).toContainText("10:24 AM");
  await expect(row(page, "PRACTICE, Ivo")).toContainText("Absent · Sick · Letter");
  await press(page, "Back to month");

  // A cancelled share and "Not yet" both keep everything. No warning: this desktop reads details.
  await press(page, "Choose days to send");
  await page.evaluate(() => { (window as unknown as { __transfer: { fail: boolean } }).__transfer.fail = true; });
  await press(page, "Send to teacher");
  await expect(page.getByRole("heading", { name: "Send to teacher" })).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __transfer: { fail: boolean } }).__transfer.fail = false; });
  await press(page, "Send to teacher");
  const { header, file } = await sharedFile(page, setup);
  expect(header).toContain("ATTENDANCE v2 ");
  expect(file.format).toBe(2);
  expect(file.days).toEqual([{
    date: today, absent: ["BBBB"], tardy: ["AAAA", "CCCC"],
    tardyDetails: [{ c: "AAAA", kind: "LATE_ARRIVAL", minute: 465 }, { c: "CCCC", kind: "CUTTING_CLASS", minute: 624 }],
    absenceSuggestions: [{ c: "BBBB", reason: "SICK", letterBrought: true }],
  }]);
  await press(page, "Not yet");
  expect((await stored(page)).record.days[today].details.BBBB).toEqual({ reason: "SICK", letterBrought: true });

  await press(page, "Choose days to send");
  await press(page, "Send to teacher");
  await press(page, "Yes");
  await expect(page.getByText("0 days not yet sent")).toBeVisible();
  const day = (await stored(page)).record.days[today];
  expect(day.marks).toEqual({ AAAA: "tardy", BBBB: "absent", CCCC: "tardy" });
  expect(day.details).toEqual({ AAAA: { kind: "LATE_ARRIVAL" }, CCCC: { kind: "CUTTING_CLASS" } });
  expect(errors).toEqual([]);
});

test("warns before sending an older desktop a basic file, and uses a newer class code once scanned", async ({ page }) => {
  const setup = demoSetup(false);
  const details = { AAAA: { kind: "LATE_ARRIVAL", minute: 491 }, BBBB: { reason: "SICK", letterBrought: true }, CCCC: { kind: "CUTTING_CLASS", minute: 624 } };
  const marks = { AAAA: "tardy", BBBB: "absent", CCCC: "tardy" };
  await openWith(page, setup, { [today]: { marks, details, sentAt: null, lastSentAt: null } }, 3);
  await attendance(page);
  await press(page, "Choose days to send");
  await press(page, "Send to teacher");
  await expect(page.getByRole("heading", { name: "Your teacher’s Ednovera uses the older file." })).toBeVisible();
  for (const words of ["Late arrival → Late", "Left class → Tardy (shows as late)", "Absent → Absent", "Reason and letter checkbox won’t be sent."]) {
    await expect(page.getByText(words)).toBeVisible();
  }
  await shot(page, "phone-send-older-390x844");
  expect(await page.evaluate(() => (window as unknown as { __transfer: { shared: File[] } }).__transfer.shared.length)).toBe(0);
  await press(page, "Go back");
  await expect(page.getByRole("heading", { name: "Send to teacher" })).toBeVisible();

  await press(page, "Send to teacher");
  await press(page, "Send basic attendance");
  const basic = await sharedFile(page, setup);
  expect(basic.header).toContain("ATTENDANCE v1 ");
  expect(basic.file.format).toBe(1);
  expect(basic.file.days).toEqual([{ date: today, absent: ["BBBB"], tardy: ["AAAA", "CCCC"] }]);
  await press(page, "Not yet");
  expect((await stored(page)).record.days[today].details).toEqual(details);

  const scan = async (next: unknown) => {
    await page.evaluate(frames => { Object.assign(window, { __frames: frames }); }, qrFrames(next));
    await press(page, "Scan class code");
  };
  // Same class list and version, now from a desktop that reads details: saved, and the file becomes version 2.
  await scan(demoSetup(true));
  await expect(page.getByText("Class list updated. Your saved days are still here.")).toBeVisible();
  expect((await stored(page)).record.setup.attendanceFileMax).toBe(2);
  // An unrecognised value is not trusted.
  await scan({ ...demoSetup(false), attendanceFileMax: 3 });
  await expect(page.getByText("Class list updated. Your saved days are still here.")).toBeVisible();
  expect((await stored(page)).record.setup.attendanceFileMax).toBeUndefined();
  // An older class code changes nothing.
  await scan({ ...demoSetup(true), rosterVersion: 2 });
  await expect(page.getByText("This class-list code is older", { exact: false })).toBeVisible();
  expect((await stored(page)).record.setup.attendanceFileMax).toBeUndefined();
  await scan(demoSetup(true));
  await press(page, "Choose days to send");
  await press(page, "Send to teacher");
  expect((await sharedFile(page, setup)).file.format).toBe(2);
});

test("keeps the link and unsent days of 1.3.1 data", async ({ page }) => {
  const setup = demoSetup(false);
  const days = { "2026-11-19": { marks: { AAAA: "tardy", BBBB: "absent" }, sentAt: null, lastSentAt: null } };
  await openWith(page, setup, days, 2);
  await expect(page.getByRole("button", { name: "Attendance", exact: true })).toContainText("1 day not sent");
  const upgraded = await stored(page);
  expect(upgraded.version).toBe(3);
  expect(upgraded.record.setup).toEqual(setup);
  expect(upgraded.record.days).toEqual(days);
  await attendance(page);
  await openDay(page, "2026-11-19");
  await expect(row(page, "DEMO, Mika")).toContainText("Late");
  await expect(row(page, "PRACTICE, Ivo")).toContainText("Absent");
  await press(page, "Back to month");
  // Nothing to lose, so no warning.
  await press(page, "Choose days to send");
  await press(page, "Send to teacher");
  expect((await sharedFile(page, setup)).file.days).toEqual([{ date: "2026-11-19", absent: ["BBBB"], tardy: ["AAAA"] }]);
});

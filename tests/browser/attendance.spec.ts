import { test, expect } from "@playwright/test";
import { mkdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { deflateSync } from "fflate";
import vectors from "../../format/TEST_VECTORS.json" with { type: "json" };
import { decryptFile, type AttendanceFile, type Setup } from "../../src/format";
import { qrImage } from "../qr-image";

function qrFor(setup: Setup) {
  const compressed = Buffer.from(deflateSync(new TextEncoder().encode(JSON.stringify(setup))));
  const id = createHash("sha256").update(compressed).digest("hex").slice(0, 8);
  const count = Math.ceil(compressed.length / 675);
  return Array.from({ length: count }, (_, i) =>
    `EDNSET1.${id}.${i + 1}.${count}.${compressed.subarray(i * 675, (i + 1) * 675).toString("base64url")}`);
}

function qrFrames(setup: Setup) {
  return qrFor(setup).reverse().map(text => {
    const { pixels, width } = qrImage(text);
    return { base64: Buffer.from(pixels).toString("base64"), width };
  });
}

function decodedDays(text: string, setup: Setup) {
  const [header, ...lines] = text.split("\n");
  expect(header).toBe(vectors.attendanceFile.fileText.split("\n")[0]);
  expect(lines.pop()).toBe("END");
  for (const line of lines.slice(0, -1)) expect(line).toHaveLength(76);
  const bytes = Buffer.from(lines.join(""), "base64");
  const data: AttendanceFile = JSON.parse(decryptFile(setup, bytes));
  expect(data.format).toBe(1);
  expect(data.rosterVersion).toBe(setup.rosterVersion);
  return data.days;
}

test("marks, sends and manages attendance offline", async ({ page, context }) => {
  // A class code from a desktop that reads only the basic file: this whole flow stays byte-compatible version 1.
  const setup: Setup = JSON.parse(vectors.setup.json);
  delete setup.attendanceFileMax;
  const days = 270;
  const bitmap = Buffer.alloc(Math.ceil(days / 8));
  for (let i = 0; i < days; i++) if (i % 7 < 5) bitmap[i >> 3] |= 1 << (i % 8);
  setup.calendar = { start: "2026-06-01", days, bitmap: bitmap.toString("base64url") };
  const frames = qrFrames(setup);
  await page.clock.setFixedTime(new Date("2026-11-20T04:00:00Z"));
  await page.addInitScript(({ frames }) => {
    const fixture = window as Window & { __frames?: typeof frames };
    fixture.__frames = frames;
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
    const transfer = { canShare: true, offered: [] as File[], shared: [] as File[][] };
    Object.assign(window, { __transfer: transfer });
    Object.defineProperty(navigator, "canShare", { value: ({ files }: ShareData) => {
      transfer.offered = files ?? [];
      return transfer.canShare;
    }});
    Object.defineProperty(navigator, "share", { value: async ({ files }: ShareData) => {
      transfer.shared.push(files ?? []);
    }});
  }, { frames });

  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", event => { if (event.type() === "error") errors.push(event.text()); });
  const external: string[] = [];
  context.on("request", request => {
    if (!request.url().startsWith("http://localhost:4182/h2/")) external.push(request.url());
  });
  await page.goto("./");
  await expect(page.getByText("Ready to use offline.")).toBeVisible();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole("button", { name: "Attendance", exact: true })).toBeVisible();

  const screenshots = process.env.H2_SCREENSHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const shot = async (name: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    if (screenshots) await page.screenshot({ path: `${screenshots}/${name}.png` });
  };
  await shot("01-setup-offline");
  await page.getByRole("button", { name: "Attendance", exact: true }).click();
  await page.getByRole("button", { name: "Scan class code", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Teacher PIN (for your teacher only)" })).toBeVisible();
  await expect(page.getByText("Your teacher chooses this PIN and keeps it secret. Don't share it with classmates.", { exact: true })).toBeVisible();
  await expect(page.getByText("You don't need it to mark attendance, save days or send them to your teacher.", { exact: true })).toBeVisible();
  await expect(page.getByText(/It is needed only to: remove this class.*more than 30 days ago.*remove a test/)).toBeVisible();
  const p3 = process.env.P3_SCREENSHOTS;
  if (p3) await page.screenshot({ path: `${p3}/phone-attendance-pin-setup.png` });
  await page.getByLabel("4-digit PIN").fill("1264");
  await page.getByLabel("Repeat PIN").fill("1264");
  await page.getByRole("button", { name: "Save class" }).click();
  await expect(page.getByRole("heading", { name: "Attendance", exact: true })).toBeVisible();
  await expect(page.getByText(setup.label, { exact: true })).toBeVisible();
  await expect(page.locator('[data-date="2026-11-23"]')).toBeDisabled();
  await expect(page.locator('[data-date="2026-11-21"]')).toBeDisabled();

  const open = async (date: string) => {
    await page.getByRole("combobox", { name: "Month", exact: true }).selectOption(date.slice(0, 7));
    await page.locator(`[data-date="${date}"]`).click();
  };
  const save = () => page.getByRole("button", { name: "Save day" }).click();
  await open("2026-06-01");
  await expect(page.getByText("LACSON, Faith U.")).toHaveCount(0);
  await page.getByRole("button", { name: /ALCANTARA/ }).click();
  await page.getByRole("button", { name: "Absent", exact: true }).click();
  await shot("02-mark-day");
  await save();
  await open("2026-06-02");
  await save(); // Touched, all present.
  await open("2026-11-03");
  await expect(page.getByText("ILAGAN, Carla")).toHaveCount(0);
  const tardy = page.getByRole("button", { name: /LACSON/ });
  await tardy.click();
  await page.getByRole("button", { name: "Late", exact: true }).click();
  // An earlier day: no time is filled in.
  await expect(page.getByLabel("Arrival time")).toHaveValue("");
  await page.getByRole("button", { name: "Save mark" }).click();
  await expect(tardy).toContainText("Late");
  await save();
  await expect(page.getByText("3 days not yet sent")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Attendance", exact: true })).toContainText("3 days not sent");
  await page.getByRole("button", { name: "Attendance", exact: true }).click();
  await shot("03-month-offline");

  await page.getByRole("button", { name: "Choose days to send" }).click();
  await page.getByRole("combobox", { name: "Days to send" }).selectOption("2026-06");
  await shot("04-send");
  await page.getByRole("button", { name: "Send to teacher", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Did the teacher receive it?" })).toBeVisible();
  await shot("05-confirm-receipt");

  const shared = async () => {
    const files = await page.evaluate(async () => {
      const { shared } = (window as Window & { __transfer: { shared: File[][] } }).__transfer;
      return Promise.all(shared.at(-1)!.map(async file => ({ name: file.name, type: file.type, text: await file.text() })));
    });
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: "attendance-grade-8-fictional-maple-2026-11-20.txt", type: "text/plain" });
    return decodedDays(files[0].text, setup);
  };
  const june = [
    { date: "2026-06-01", absent: ["VEDR"], tardy: [] },
    { date: "2026-06-02", absent: [], tardy: [] },
  ];
  expect(await shared()).toEqual(june);
  await page.getByRole("button", { name: "Not yet" }).click();
  await expect(page.getByText("3 days not yet sent")).toBeVisible();
  await page.getByRole("button", { name: "Choose days to send" }).click();
  await page.getByRole("button", { name: "Send to teacher", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Did the teacher receive it?" })).toBeVisible();
  expect(await shared()).toEqual([...june, { date: "2026-11-03", absent: [], tardy: ["PUBY"] }]);
  await page.getByRole("button", { name: "Yes", exact: true }).click();
  await expect(page.getByText("0 days not yet sent")).toBeVisible();
  await expect(page.locator('[data-date="2026-11-03"]')).toContainText("Sent");

  await page.clock.setFixedTime(new Date("2026-12-22T04:00:00Z"));
  await open("2026-11-03");
  await expect(page.getByRole("heading", { name: "Teacher PIN needed to change an old attendance day" })).toBeVisible();
  await expect(page.getByText("Only your teacher should enter this.", { exact: true })).toBeVisible();
  if (p3) await page.screenshot({ path: `${p3}/phone-old-attendance-pin-prompt.png` });
  await page.getByLabel("Teacher PIN").fill("0000");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("That PIN does not match.")).toBeVisible();
  await page.getByLabel("Teacher PIN").fill("1264");
  await page.getByRole("button", { name: "Continue" }).click();
  await tardy.click();
  await page.getByRole("button", { name: "Present", exact: true }).click();
  await save();
  await expect(page.getByText("1 day not yet sent")).toBeVisible();
  const scan = async (next: Setup) => {
    await page.evaluate(frames => {
      (window as Window & { __frames?: typeof frames }).__frames = frames;
    }, qrFrames(next));
    await page.getByRole("button", { name: "Scan class code", exact: true }).click();
  };
  const refresh = { ...setup, rosterVersion: 4, label: "Grade 8 - Updated Maple" };
  await scan(refresh);
  await expect(page.getByText(refresh.label, { exact: true })).toBeVisible();
  await expect(page.getByText("1 day not yet sent")).toBeVisible();
  await expect(page.locator('[data-date="2026-11-03"]')).toContainText("Saved, not sent");

  const replacement = { ...setup, linkId: "1234567890abcdef", label: "Grade 8 - Fictional Cedar" };
  await scan(replacement);
  await expect(page.getByRole("heading", { name: "Teacher PIN needed to change to a different class" })).toBeVisible();
  await page.getByLabel("Teacher PIN").fill("1264");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Replacing this class will erase its unsent days.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Send unsent days first" }).click();
  await page.evaluate(() => {
    (window as Window & { __transfer: { canShare: boolean } }).__transfer.canShare = false;
  });
  await page.getByRole("button", { name: "Send to teacher", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("This browser can’t send files directly.");
  const offered = await page.evaluate(async () => {
    const { offered, shared } = (window as Window & { __transfer: { offered: File[]; shared: File[][] } }).__transfer;
    return { text: await offered[0].text(), shareCalls: shared.length };
  });
  expect(offered.shareCalls).toBe(2);
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download file" }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe("attendance-grade-8-updated-maple-2026-12-22.txt");
  const downloaded = await readFile(await download.path(), "utf8");
  expect(downloaded).toBe(offered.text);
  expect(decodedDays(downloaded, refresh)).toEqual([{ date: "2026-11-03", absent: [], tardy: [] }]);
  await page.getByRole("button", { name: "Not yet" }).click();
  await page.getByRole("button", { name: "Keep this class" }).click();
  await expect(page.getByText("1 day not yet sent")).toBeVisible();
  await page.getByRole("link", { name: "Home", exact: true }).click();
  await expect(page.getByRole("button", { name: "Attendance", exact: true })).toContainText("1 day not sent");
  await page.getByRole("link", { name: "Class options" }).click();
  await page.getByRole("button", { name: "Remove this class from the phone" }).click();
  await page.getByLabel("Teacher PIN").fill("1264");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Remove class", exact: true }).click();
  await expect(page.getByRole("button", { name: "Attendance", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Attendance", exact: true })).toBeVisible();
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

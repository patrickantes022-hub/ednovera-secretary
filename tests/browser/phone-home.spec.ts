import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import vectors from "../../format/TEST_VECTORS.json" with { type: "json" };
import { qrImage } from "../qr-image";

test.use({ viewport: { width: 360, height: 780 } });

const tileNames = ["Attendance", "Test scores", "Check answer sheets"];
const answerTitle = "Answer-sheet test";
const notEdnovera = "This isn't an Ednovera code. Scan the code on your teacher's Ednovera screen.";
const different = "That’s a different kind of Ednovera code. Finish scanning this code first, or tap Start over.";
const renderDir = process.env.O5B_RENDERS;

async function mockCamera(page: Page) {
  await page.addInitScript(() => {
    let frame: { pixels: string; side: number } | undefined;
    let serial = 0;
    const vibration: number[] = [];
    Object.assign(window, {
      putPhoneQr(value?: typeof frame) { frame = value; serial += 1; },
      scanVibrations: vibration,
    });
    Object.defineProperty(navigator, "vibrate", { value: (ms: number) => { vibration.push(ms); return true; } });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async () => {
      const camera = document.createElement("canvas");
      camera.width = 1280;
      camera.height = 720;
      const ctx = camera.getContext("2d")!;
      const source = document.createElement("canvas");
      const painter = source.getContext("2d")!;
      let painted = -1;
      function draw() {
        if (painted !== serial) {
          painted = serial;
          const gradient = ctx.createLinearGradient(0, 0, camera.width, camera.height);
          gradient.addColorStop(0, "#465859");
          gradient.addColorStop(1, "#222f35");
          ctx.fillStyle = gradient;
          ctx.fillRect(0, 0, camera.width, camera.height);
          ctx.fillStyle = "#b8c5c3";
          ctx.fillRect(225, 87, 830, 542);
          ctx.fillStyle = "#eef1ef";
          ctx.fillRect(241, 102, 798, 511);
          if (frame) {
            source.width = source.height = frame.side;
            const rgba = Uint8ClampedArray.from(atob(frame.pixels), value => value.charCodeAt(0));
            painter.putImageData(new ImageData(rgba, frame.side, frame.side), 0, 0);
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(source, 442, 162, 396, 396);
          }
        }
        ctx.fillRect(0, 0, 2, 2);
      }
      draw();
      const stream = camera.captureStream(15);
      const timer = setInterval(draw, 80);
      const track = stream.getVideoTracks()[0];
      const stop = track.stop.bind(track);
      track.stop = () => { clearInterval(timer); stop(); };
      return stream;
    } });
  });
}

async function offer(page: Page, text?: string) {
  const qr = text ? qrImage(text) : undefined;
  const frame = qr ? { pixels: Buffer.from(qr.pixels).toString("base64"), side: qr.width } : undefined;
  await page.evaluate(value => (window as unknown as { putPhoneQr: (value?: typeof frame) => void }).putPhoneQr(value), frame);
}

async function render(page: Page, name: string, enabled: boolean) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  if (!renderDir || !enabled) return;
  await mkdir(renderDir, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: join(renderDir, name + ".png"), animations: "disabled" });
}

async function enterPin(page: Page, action: "Save test" | "Save class") {
  await expect(page.getByRole("heading", { name: "Teacher PIN (for your teacher only)" })).toBeVisible();
  await page.getByLabel("4-digit PIN").fill("1264");
  await page.getByLabel("Repeat PIN").fill("1264");
  await page.getByRole("button", { name: action, exact: true }).click();
}

async function feed(page: Page, parts: string[], kind: string, first = 0) {
  for (const [offset, text] of parts.entries()) {
    await offer(page, text);
    const count = first + offset + 1;
    if (count < first + parts.length) {
      await expect(page.locator("#progress")).toHaveText(new RegExp("^" + kind + " found.+ " + count + " of "));
    }
  }
}

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function expectHome(page: Page, classLabel?: string) {
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeAttached();
  await expect(page.locator(".home-tile")).toHaveCount(3);
  for (const name of tileNames) {
    const tile = button(page, name);
    await expect(tile).toBeVisible();
    expect((await tile.boundingBox())!.height).toBeGreaterThanOrEqual(48);
  }
  await expect(page.getByRole("button", { name: /Scan.*code/ })).toHaveCount(0);
  await expect(page.locator(".scan-illustration")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "How it works" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Class options" })).toHaveCount(classLabel ? 1 : 0);
  await expect(page.locator(".phone-version")).toHaveText("Ednovera Secretary 1.4.2");
  if (classLabel) await expect(page.locator(".home-class")).toHaveText("Class: " + classLabel);
  else await expect(page.locator(".home-class")).toHaveCount(0);
}

test("home and purpose instructions fit a 360 px screen with 48 px targets and AA text contrast", async ({ page }) => {
  await mockCamera(page);
  await page.clock.setFixedTime(new Date("2026-06-01T04:00:00Z"));
  await page.goto("./");
  await expectHome(page);
  await expect(page.getByRole("banner").getByText("Ednovera", { exact: true })).toBeVisible();
  await expect(page.getByText("Ready to use offline.")).toBeVisible();
  await render(page, "01-home-no-class", true);
  const pairs = await page.evaluate(() => {
    function rgb(color: string) { return color.match(/[\d.]+/g)!.slice(0, 3).map(Number); }
    function luminance(color: string) {
      const linear = rgb(color).map(value => {
        const s = value / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
    }
    return Array.from(document.querySelectorAll(".home-tile strong, [id$='-description'], #help")).map(target => {
      let backing: Element | null = target;
      while (backing && getComputedStyle(backing).backgroundColor === "rgba(0, 0, 0, 0)") backing = backing.parentElement;
      const fg = luminance(getComputedStyle(target).color);
      const bg = luminance(getComputedStyle(backing!).backgroundColor);
      return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
    });
  });
  expect(pairs).toHaveLength(7);
  expect(Math.min(...pairs)).toBeGreaterThanOrEqual(4.5);

  const emptyScreens = [
    ["Attendance", "Attendance → Secretary’s phone", "Scan class code", "02-attendance-empty"],
    ["Test scores", "Test scores need the class list first.", "Scan class code", "03-scores-no-class"],
    ["Check answer sheets", "Answer sheets → Scan with your phone", "Scan test code", "04-answer-sheets-empty"],
  ];
  for (const [tile, guidance, action, file] of emptyScreens) {
    await button(page, tile).click();
    await expect(page.getByRole("heading", { name: tile, exact: true })).toBeVisible();
    await expect(page.getByText(guidance, { exact: false })).toBeVisible();
    await expect(page.locator(".scan-illustration")).toBeVisible();
    expect((await button(page, action).boundingBox())!.height).toBeGreaterThanOrEqual(48);
    await render(page, file, true);
    await button(page, tile === "Check answer sheets" ? "Back" : "Back to home").click();
  }

  await page.getByRole("link", { name: "How it works" }).click();
  for (const name of tileNames) await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  for (const guide of await page.locator("ol").all()) await expect(guide.getByRole("listitem")).toHaveCount(3);
  await button(page, "Back").click();

  await button(page, "Test scores").click();
  await button(page, "Scan class code").click();
  await feed(page, vectors.setup.parts, "Class list");
  await enterPin(page, "Save class");
  await expect(page.getByRole("heading", { name: "Test scores", exact: true })).toBeVisible();
  await expect(page.getByText("Form 14 → My secretary, on a phone → Show the test QR")).toBeVisible();
  await expect(button(page, "Scan test code")).toBeVisible();
  await render(page, "05-scores-no-test", true);
  await button(page, "Back to home").click();
  const classLabel = JSON.parse(vectors.setup.json).label;
  await expectHome(page, classLabel);
  await button(page, "Attendance").click();
  await page.locator('[data-date="2026-06-01"]').click();
  await button(page, "Save day").click();
  await page.getByRole("link", { name: "Home", exact: true }).click();
  await expect(button(page, "Attendance")).toContainText("1 day not sent");
  await expect(page.getByText("Ready to use offline.")).toBeVisible();
  await render(page, "06-home-with-class", true);
  // Use the existing real registration and saved IndexedDB data, but inject a waiting
  // worker/controllerchange so this fixture never deploys a second build.
  await page.evaluate(async () => {
    const registration = (await navigator.serviceWorker.getRegistration())!;
    Object.defineProperty(registration, "waiting", { get: () => ({
      postMessage() { navigator.serviceWorker.dispatchEvent(new Event("controllerchange")); },
    }) });
    await registration.update();
    registration.dispatchEvent(new Event("updatefound"));
  });
  await page.getByRole("button", { name: "Check for update" }).click();
  await expect(page.getByText("Update ready - tap to restart")).toBeVisible();
  await Promise.all([page.waitForEvent("load"), button(page, "Update now").click()]);
  await expect(button(page, "Attendance")).toContainText("1 day not sent");

});

for (const version of [1, 2]) {
  test(`all three tiles route mismatched v${version} codes and keep scanner safeguards`, async ({ page }) => {
    const answer = version === 1 ? vectors.answerSheets.session70.legacyParts : vectors.answerSheets.session70.parts;
    const scores = version === 1 ? vectors.scores.request.legacyParts : vectors.scores.request.parts;
    const setup = version === 1 ? vectors.setup.parts : vectors.setup70.parts;
    const classLabel = JSON.parse(version === 1 ? vectors.setup.json : vectors.setup70.json).label;
    await mockCamera(page);
    await page.goto("./");
    await button(page, "Attendance").click();
    await button(page, "Scan class code").click();

    if (version === 2) {
      await offer(page, "https://example.test/pay-fixture");
      await expect(page.locator("#scan-feedback")).toHaveText(notEdnovera);
      await offer(page, answer[0]);
      await expect(page.locator("#progress")).toContainText(`Answer-sheet test found — keep still. Got 1 of ${answer.length}. Waiting for part`);
      await offer(page, setup[0]);
      await expect(page.locator("#scan-feedback")).toHaveText(different);
      await expect(page.getByRole("progressbar")).toHaveAttribute("value", "1");
      await offer(page, answer[0]);
      await expect(page.getByRole("progressbar")).toHaveAttribute("value", "1");
      await offer(page);
      await button(page, "Start over").click();
      await expect(page.getByRole("progressbar")).toHaveAttribute("value", "0");
    }
    await feed(page, answer, answerTitle);
    await expect(page.locator("#progress")).toHaveText("Answer-sheet test scanned");
    await expect(page.locator("#qr-complete-mark")).toBeVisible();
    const answerNote = "That was the answer-sheet code — opened Check answer sheets.";
    await expect(page.getByText(answerNote, { exact: true })).toBeVisible();
    await enterPin(page, "Save test");
    await expect(page.getByRole("heading", { name: "Check answer sheets", exact: true })).toBeVisible();
    await expect(page.getByText(answerNote, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { scanVibrations: number[] }).scanVibrations)).toEqual([80]);
    await render(page, "07-routed-answer-sheet-code", version === 2);

    await button(page, "Back to tests").click();
    await offer(page);
    await button(page, "Scan test code").click();
    await feed(page, scores, "Test scores");
    await expect(page.getByRole("heading", { name: "Test scores", exact: true })).toBeVisible();
    await expect(page.getByText("That was the test-scores code — opened Test scores.", { exact: true })).toBeVisible();
    await expect(button(page, "Scan class code")).toBeVisible();
    await button(page, "Back to home").click();

    await button(page, "Check answer sheets").click();
    await offer(page);
    await button(page, "Scan test code").click();
    await feed(page, setup, "Class list");
    await enterPin(page, "Save class");
    await expect(page.getByRole("heading", { name: "Attendance", exact: true })).toBeVisible();
    await expect(page.getByText("That was the class code — opened Attendance.", { exact: false })).toBeVisible();
    await page.getByRole("link", { name: "Home", exact: true }).click();
    await expectHome(page, classLabel);

    await button(page, "Test scores").click();
    await offer(page);
    await button(page, "Scan test code").click();
    await feed(page, answer, answerTitle);
    await expect(page.getByRole("heading", { name: "Check answer sheets", exact: true })).toBeVisible();
    await expect(page.getByText(answerNote, { exact: true })).toBeVisible();
    await button(page, "Back to tests").click();
    await button(page, "Back").click();

    await button(page, "Attendance").click();
    await offer(page);
    await button(page, "Scan class code").click();
    await feed(page, scores, "Test scores");
    await expect(page.getByRole("heading", { name: "First Quarterly Exam" })).toBeVisible();
    await expect(page.getByText("That was the test-scores code — opened Test scores.", { exact: false })).toBeVisible();
  });
}

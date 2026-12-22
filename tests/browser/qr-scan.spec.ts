import { expect, test, type Page } from "@playwright/test";
import vectors from "../../format/TEST_VECTORS.json" with { type: "json" };
import { screenPhoto } from "../qr-screen-fixture";

async function pngOfPart(page: Page, text: string) {
  const { data, width, height } = screenPhoto(text, 3.7);
  const png = await page.evaluate(({ rgba, width, height }) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const pixels = Uint8ClampedArray.from(atob(rgba), value => value.charCodeAt(0));
    canvas.getContext("2d")!.putImageData(new ImageData(pixels, width, height), 0, 0);
    return canvas.toDataURL("image/png").split(",")[1];
  }, { rgba: Buffer.from(data).toString("base64"), width, height });
  return { name: "fictional-setup.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") };
}

test("still images work without camera access or ImageBitmap and collect a single set in any order", async ({ page, context }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "createImageBitmap", { value: undefined });
    Object.defineProperty(window, "BarcodeDetector", { value: undefined });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async () => { throw new Error("Camera refused for the test"); } });
  });
  const outbound: string[] = [];
  page.on("request", request => { if (request.method() !== "GET") outbound.push(request.method()); });
  await page.goto("./");
  await expect(page.getByText("Ready to use offline.", { exact: true })).toBeVisible();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  const cached = await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async key =>
    (await (await caches.open(key)).keys()).map(request => request.url)))).flat());
  expect(cached.some(url => /qr\.worker-.*\.js$/.test(url))).toBe(true);
  expect(cached.some(url => /zxing_reader-.*\.wasm$/.test(url))).toBe(true);
  await context.setOffline(true);
  await page.reload();
  await page.getByRole("button", { name: "Attendance", exact: true }).click();
  await page.getByRole("button", { name: "Scan class code", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Allow camera access and tap Retry camera, or tap Scan from a photo.");
  await expect(page.getByRole("button", { name: "Zoom +" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Light" })).toHaveCount(0);
  const button = page.getByRole("button", { name: "Scan from a photo" });
  const picker = page.locator("#qr-photo-file");
  await expect(picker).toHaveAttribute("capture", "environment");
  await expect(picker).toHaveAttribute("accept", "image/*");
  async function choosePart(text: string, completes = false) {
    const file = await pngOfPart(page, text);
    const selected = page.waitForEvent("filechooser");
    await button.click();
    await (await selected).setFiles(file);
    if (!completes) await expect(button).toBeEnabled();
  }
  const { parts } = vectors.setup70;
  await choosePart(parts[1]);
  await expect(page.locator("#progress")).toContainText(`Class list found — keep still. Got 1 of ${parts.length}. Waiting for part`);
  await expect(page.getByRole("progressbar")).toHaveAttribute("value", "1");
  await choosePart(parts[1]);
  await expect(page.getByText(/^Still missing parts .+\. Keep the phone on the Ednovera screen, or tap Start over\.$/))
    .toBeVisible({ timeout: 10_000 });
  // A new code of the same kind replaces the unfinished one, and coming back starts that one again.
  await choosePart(vectors.setup70.previousParts[0]);
  await expect(page.getByText("A new code was shown. Starting again.")).toBeVisible();
  await choosePart(parts[1]);
  await expect(page.locator("#progress")).toContainText(`Class list found — keep still. Got 1 of ${parts.length}. Waiting for part`);
  await choosePart("EDNSET3.12345678.1.1.AA");
  await expect(page.getByText("This code comes from a newer Ednovera. Update the phone app (it updates itself when you reload) and scan again.")).toBeVisible();
  const remaining = parts.filter((_, index) => index !== 1).reverse();
  for (const [index, part] of remaining.entries()) {
    const last = index === remaining.length - 1;
    await choosePart(part, last);
    if (!last) await expect(page.getByRole("progressbar")).toHaveAttribute("value", String(index + 2));
  }
  await expect(page.getByRole("heading", { name: "Teacher PIN (for your teacher only)" })).toBeVisible();
  expect(outbound).toEqual([]);
});

test("camera diagnostics show full camera dimensions and worker throughput without exposing codes", async ({ page }) => {
  await page.addInitScript(() => {
    const state = { requested: {}, settings: { zoom: 1, torch: false }, applied: [] as object[], stopped: false };
    Object.assign(window, { qrCameraTest: state });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async ({ video }: MediaStreamConstraints) => {
      state.requested = video ?? {};
      const canvas = document.createElement("canvas");
      canvas.width = 1920;
      canvas.height = 1080;
      const context = canvas.getContext("2d")!;
      context.fillRect(0, 0, canvas.width, canvas.height);
      const stream = canvas.captureStream(15);
      const repaint = setInterval(() => context.fillRect(0, 0, 2, 2), 40);
      const track = stream.getVideoTracks()[0];
      Object.defineProperties(track, {
        getCapabilities: { value: () => ({ focusMode: ["continuous"], zoom: { min: 1, max: 3, step: 0.1 }, torch: true }) },
        getSettings: { value: () => state.settings },
        applyConstraints: { value: async ({ advanced }: { advanced: object[] }) => {
          state.applied.push(advanced[0]);
          Object.assign(state.settings, advanced[0]);
        } },
      });
      const stop = track.stop.bind(track);
      track.stop = () => { clearInterval(repaint); state.stopped = true; stop(); };
      return stream;
    } });
  });
  await page.goto("./");
  await page.getByRole("button", { name: "Attendance", exact: true }).click();
  await page.getByRole("button", { name: "Scan class code", exact: true }).click();
  await expect(page.locator(".qr-frame")).toBeVisible();
  const zoom = page.getByRole("button", { name: "Zoom +", exact: true });
  const light = page.getByRole("button", { name: "Light" });
  await expect(zoom).toBeVisible();
  await zoom.click();
  await light.click();
  await expect(light).toHaveAttribute("aria-pressed", "true");
  const state = () => page.evaluate(() => (window as unknown as { qrCameraTest: {
    requested: object; settings: { zoom: number; torch: boolean }; applied: object[]; stopped: boolean;
  } }).qrCameraTest);
  await page.getByText("Having trouble?", { exact: true }).click();
  await expect(page.locator("#qr-resolution")).toHaveText("1920 × 1080");
  await expect(page.locator("#qr-reader")).toHaveText("ZXing");
  await expect.poll(async () => Number(await page.locator("#qr-rate").textContent())).toBeGreaterThanOrEqual(3);
  await expect(page.locator("#qr-error")).toContainText("BarcodeDetector");
  expect((await state()).requested).toMatchObject({ width: { ideal: 1920 }, height: { ideal: 1080 } });
  expect((await state()).applied.at(-1)).toMatchObject({ focusMode: "continuous", zoom: 1.2, torch: true });
  await page.getByRole("button", { name: "Zoom −", exact: true }).click();
  await expect.poll(async () => (await state()).settings.zoom).toBe(1);
  await light.click();
  await expect(light).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(async () => (await state()).stopped).toBe(true);
});

import { expect, test } from "@playwright/test";
import { join } from "node:path";

test("manual update is deduplicated; reports latest, offline and waiting; blocks a busy screen", async ({ page, context }) => {
  await page.addInitScript(() => {
    const workers = navigator.serviceWorker;
    const register = workers.register.bind(workers);
    const probe = { requests: 0, activations: 0, settle: (ready: boolean) => {} };
    Object.assign(window, { updateProbe: probe });
    workers.register = async (...args) => {
      const r = await register(...args);
      let waiting: ServiceWorker | null = null;
      Object.defineProperty(r, "waiting", { get: () => waiting });
      r.update = () => new Promise(resolve => {
        probe.requests++;
        probe.settle = ready => {
          if (ready) waiting = { postMessage() { probe.activations++; workers.dispatchEvent(new Event("controllerchange")); } } as unknown as ServiceWorker;
          resolve(r);
        };
      });
      return r;
    };
  });
  await page.goto("./");
  await expect(page.getByText("Ready to use offline.")).toBeVisible();
  const check = page.getByRole("button", { name: "Check for update" });
  const probe = () => page.evaluate(() => (window as any).updateProbe.requests);
  await check.click();
  await expect(page.getByText("Checking.", { exact: true })).toBeVisible();
  await expect(check).toBeDisabled();
  await check.dispatchEvent("click");
  expect(await probe()).toBe(1);
  await page.evaluate(() => (window as any).updateProbe.settle(false));
  await expect(page.getByText("You have the latest version")).toBeVisible();
  await context.setOffline(true);
  await check.click();
  await expect(page.getByText("Couldn't check: offline")).toBeVisible();
  expect(await probe()).toBe(1);
  await context.setOffline(false);
  await check.click();
  await page.getByRole("button", { name: "Attendance", exact: true }).click();
  await page.getByRole("button", { name: "Scan class code", exact: true }).click();
  await page.evaluate(() => (window as any).updateProbe.settle(true));
  await expect(page.getByText("Update ready - tap to restart")).toBeVisible();
  await expect(page.getByRole("button", { name: "Update now" })).toBeDisabled();
  await page.getByRole("button", { name: "Update now" }).dispatchEvent("click");
  expect(await page.evaluate(() => (window as any).updateProbe.activations)).toBe(0);
});

for (const [width, height] of [[390, 844], [360, 740]]) {
  test(`Home update controls fit ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("./");
    await expect(page.getByText("Ednovera Secretary 1.4.2")).toBeVisible();
    await expect(page.getByRole("button", { name: "Check for update" })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (process.env.P1_RENDERS) await page.screenshot({ path: join(process.env.P1_RENDERS, `P1-home-${width}x${height}.png`) });
  });
}

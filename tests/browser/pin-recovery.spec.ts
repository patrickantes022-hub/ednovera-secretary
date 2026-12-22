import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import vectors from "../../format/TEST_VECTORS.json" with { type: "json" };
import { pinResetCode } from "../../src/pinResetCode";
import type { Setup, AnswerSession } from "../../src/format";

const setup: Setup = JSON.parse(vectors.setup.json);
const session: AnswerSession = JSON.parse(vectors.answerSheets.session.json);
const placeholder = { salt: "00".repeat(16), hash: "00".repeat(32) };
const day = { marks: { [setup.learners[0].c]: "tardy" }, details: { [setup.learners[0].c]: { kind: "CUTTING_CLASS", minute: 531 } }, sentAt: null, lastSentAt: null };
const dayRecords = { "2026-11-20": day };
const scan = { id: "fictional-scan", c: session.learners[0].c, a: "A".repeat(session.items) };
const answerTests = { [session.set]: { session, sheets: [scan] } };
async function seed(page: Page, separate: boolean) {
  await page.goto("./");
  await expect(page.getByText("Ready to use offline.")).toBeVisible();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.evaluate(async ({ setup, dayRecords, placeholder, answerTests, separate }) => {
    const open = indexedDB.open("ednovera-secretary:/h2/");
    await new Promise<void>((resolve, reject) => {
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result, tx = db.transaction("phone", "readwrite");
        tx.objectStore("phone").put({ setup, days: dayRecords, pin: placeholder, revision: "class-before", tests: { "999": { request: { title: "Fictional test" }, entries: {} } } }, "class");
        tx.objectStore("phone").put({ tests: answerTests, pin: separate ? { ...placeholder, salt: "01".repeat(16) } : placeholder, revision: "answers-before" }, "answer-tests");
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
  }, { setup, dayRecords, placeholder, answerTests, separate });
  await page.reload();
}
async function stored(page: Page) {
  return page.evaluate(async () => new Promise<any>((resolve, reject) => {
    const open = indexedDB.open("ednovera-secretary:/h2/");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction("phone");
      const store = tx.objectStore("phone");
      const attendance = store.get("class"), answers = store.get("answer-tests"), format = store.get("data-format");
      tx.oncomplete = () => { db.close(); resolve({ attendance: attendance.result, answers: answers.result, format: format.result }); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }));
}
const snapshot = (name: string, page: Page) => process.env.P4_SCREENSHOTS
  ? page.screenshot({ path: join(process.env.P4_SCREENSHOTS, name + ".png"), fullPage: true }) : undefined;

async function openReset(page: Page) {
  await page.getByRole("link", { name: "Class options" }).click();
  await page.getByRole("button", { name: "Remove this class from the phone" }).click();
  await page.getByRole("button", { name: "Forgot PIN?" }).click();
}
const phone = async (page: Page) => (await page.locator("#phone-code").innerText()).replace("-", "");
const reset = (phoneCode: string) => pinResetCode(Buffer.from(setup.key, "base64url"), setup.linkId, phoneCode);
async function enter(page: Page, code: string) {
  await page.getByLabel("Reset code").fill(code);
  await page.getByRole("button", { name: "Check reset code" }).click();
}

test("teacher can reset the shared PIN offline; codes are replaced or discarded and records stay intact", async ({ page, context }) => {
  await seed(page, false);
  const before = await stored(page);
  await context.setOffline(true);
  await openReset(page);
  await snapshot("P4-phone-code-360x740", page);
  const first = await phone(page);
  expect(first).toMatch(/^[A-Z2-7]{8}$/);
  const wrong = reset(first).slice(0, 7) + (reset(first)[7] === "A" ? "B" : "A");
  for (let i = 0; i < 5; i++) {
    await enter(page, wrong);
    await expect(page.getByText("That reset code doesn't match", { exact: false })).toBeVisible();
    if (i < 4) expect(await phone(page)).toBe(first);
  }
  expect(await phone(page)).not.toBe(first);
  await expect(page.getByText("A new phone code was made", { exact: false })).toBeVisible();
  await snapshot("P4-five-attempts-360x740", page);
  const abandoned = await phone(page);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Forgot PIN?" }).click();
  expect(await phone(page)).not.toBe(abandoned);
  await enter(page, reset(abandoned));
  await expect(page.getByText("That reset code doesn't match", { exact: false })).toBeVisible();
  const reloaded = await phone(page);
  await page.reload();
  await openReset(page);
  expect(await phone(page)).not.toBe(reloaded);
  await enter(page, reset(reloaded));
  await expect(page.getByText("That reset code doesn't match", { exact: false })).toBeVisible();
  const approved = reset(await phone(page));
  await enter(page, approved);
  await expect(page.getByRole("heading", { name: "Choose a new Teacher PIN" })).toBeVisible();
  await snapshot("P4-choose-new-pin-360x740", page);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Forgot PIN?" }).click();
  await enter(page, approved);
  await expect(page.getByText("That reset code doesn't match", { exact: false })).toBeVisible();
  await enter(page, reset(await phone(page)));
  await page.getByLabel("New 4-digit PIN").fill("2468");
  await page.getByLabel("Repeat PIN").fill("2468");
  await page.getByRole("button", { name: "Save new PIN" }).click();
  await expect(page.getByRole("link", { name: "Class options" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Attendance", exact: true })).toContainText("1 day not sent");
  const after = await stored(page);
  expect(after.format).toBe(3);
  expect(after.attendance.pin).not.toEqual(placeholder);
  expect(after.answers.pin).toEqual(after.attendance.pin);
  expect({ ...after.attendance, pin: before.attendance.pin, revision: before.attendance.revision }).toEqual(before.attendance);
  expect({ ...after.answers, pin: before.answers.pin, revision: before.answers.revision }).toEqual(before.answers);
});

test("a different answer PIN cannot reset from answers and is untouched by the class reset", async ({ page }) => {
  await seed(page, true);
  const before = await stored(page);
  await page.getByRole("button", { name: "Check answer sheets", exact: true }).click();
  await page.locator("[data-set]").click();
  await page.getByRole("button", { name: "Remove this test", exact: true }).click();
  await expect(page.getByText("Ask the teacher who set this PIN. You can still scan and send sheets without it.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Forgot PIN?" })).toHaveCount(0);
  await snapshot("P4-separate-answer-pin-360x740", page);
  await page.reload();
  await openReset(page);
  await enter(page, reset(await phone(page)));
  await page.getByLabel("New 4-digit PIN").fill("2468");
  await page.getByLabel("Repeat PIN").fill("2468");
  await page.getByRole("button", { name: "Save new PIN" }).click();
  await expect(page.getByRole("link", { name: "Class options" })).toBeVisible();
  expect((await stored(page)).answers).toEqual(before.answers);
});

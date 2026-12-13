import { changedSheetSignature } from "./autoCapture";
import type { PrecheckResult, ReadResult, SheetQr } from "./reader";

type Reading = Extract<ReadResult, { ok: true }>;

function samePaper(first: Reading, second: Reading, width: number, height: number) {
  const a = first.config, b = second.config;
  return a.version === b.version && a.kind === b.kind && a.choices === b.choices && a.items === b.items
    && first.corners.every(([x, y], i) => Math.hypot((x - second.corners[i][0]) / width,
      (y - second.corners[i][1]) / height) <= 0.035);
}

/**
 * Counts the sheets that pass in front of the camera, from the live preview. The number changes when the
 * paper is removed, or when two preview frames in a row show different marks in the same place.
 */
export function createSheetWatch() {
  let sheet = 0, different = 0;
  let present = false;
  let signature: readonly number[] | undefined;
  function next() {
    sheet++;
    different = 0;
    signature = undefined;
  }
  return {
    current: () => sheet,
    observe(check: PrecheckResult) {
      if (!check.ok) {
        // Blur or glare can pass over one sheet. Only missing markers mean that the paper left the frame.
        if (check.reason === "markers-missing" && present) {
          present = false;
          next();
        }
        return;
      }
      present = true;
      if (signature && check.signature && changedSheetSignature(signature, check.signature)) {
        if (++different < 2) return;
        next();
      }
      different = 0;
      signature = check.signature;
    },
  };
}

/**
 * Keep only readings that are independently supported by both camera frames.
 * `sheets` is the sheet watch at the first and second photo: a pair that spans two sheets is never one capture,
 * even when both sheets read the same.
 */
export function agreeOnReading(
  first: Reading, second: Reading, width: number, height: number, sheets: readonly [number, number],
): Reading | undefined {
  if (sheets[0] !== sheets[1] || !samePaper(first, second, width, height)) return;
  if (first.qr?.status === "read" && second.qr?.status === "read" && first.qr.text !== second.qr.text) return;
  if (first.classNumber?.number && second.classNumber?.number && first.classNumber.number !== second.classNumber.number) return;
  const items = first.items.map((item, index) => {
    const next = second.items[index];
    return item.confidence === "sure" && next.confidence === "sure" && item.answer === next.answer
      ? item : { answer: item.answer, confidence: "check" as const };
  });
  const a = first.classNumber, b = second.classNumber;
  const classNumber = a && a.confidence === "sure" && b?.confidence === "sure" && a.number === b.number ? a
    : a && b && a.number === null && b.number === null && a.digits.every((digit, i) =>
      digit.digit === b.digits[i].digit && digit.issue === b.digits[i].issue && digit.confidence === b.digits[i].confidence) ? a
      : a && { ...a, number: null, confidence: "check" as const, disagreement: true as const };
  const qr: SheetQr | null = first.qr?.status === "read" && second.qr?.status === "read" ? first.qr
    : first.qr && { status: "qr-unreadable", message: "The learner QR was unclear between photos. Choose the learner manually." };
  return { ...first, items, classNumber, qr, ms: first.ms + second.ms };
}

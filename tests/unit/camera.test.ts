import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { prepareZXingModule } from "zxing-wasm/reader";
import { drawSecretaryQr } from "../../../app/src/components/attendance/secretaryQrDrawing";
import { createQrDecoder, readZxingQr } from "../../src/qrDecodeEngine";
import { AnswerSessionScanner, RequestScanner, SetupScanner } from "../../src/format";
import vectors from "../../format/TEST_VECTORS.json";
import { screenPhoto } from "../qr-screen-fixture";

vi.mock("../../../app/src/vendor/qrcode-generator/qrcode.esm.js", () => {
  const require = createRequire(import.meta.url);
  return { default: require("../../../app/src/vendor/qrcode-generator/qrcode.esm.js").default };
});

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const wasmBinary = readFileSync(require.resolve("zxing-wasm/reader/zxing_reader.wasm"));
  await prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });
});

function shuffled<T>(items: T[]) {
  const next = [...items];
  let seed = 20261202;
  for (let n = next.length - 1; n > 0; n--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const i = seed % (n + 1);
    [next[i], next[n]] = [next[n], next[i]];
  }
  return next;
}

function image(text: string, pitch = 3.2) {
  // Render the same desktop SVG path on a 1280×720 camera grid with blur and moiré.
  return screenPhoto(text, pitch) as ImageData;
}

describe("version-2 QR frames through the camera decoder", () => {
  it.each([
    ["setup", vectors.setup70, SetupScanner],
    ["answer session", vectors.answerSheets.session70, AnswerSessionScanner],
    ["scores request", vectors.scores.request, RequestScanner],
  ] as const)("joins photographed %s frames in random order with duplicates", async (kind, fixture, Scanner) => {
    const scanner = new Scanner();
    const decode = createQrDecoder(undefined);
    const modules = fixture.parts.map(part => drawSecretaryQr(part)!.modules);
    console.log(kind, fixture.parts.length, "frames:", modules.join(", "));
    expect(Math.max(...modules)).toBeLessThanOrEqual(49);
    let result;
    for (const part of shuffled(fixture.parts)) {
      const frame = await decode(image(part));
      expect(frame.reader).toBe("ZXing");
      expect(frame.text).toBe(part);
      result = scanner.read(frame.text!);
      expect(scanner.read(frame.text!)).toBeUndefined();
    }
    expect(result?.json).toBe(fixture.json);
  }, 30000);

  it.each([
    [vectors.setup70.previousParts, vectors.setup70.json, SetupScanner],
    [vectors.answerSheets.session70.legacyParts, vectors.answerSheets.session70.json, AnswerSessionScanner],
    [vectors.scores.request.legacyParts, vectors.scores.request.json, RequestScanner],
  ] as const)("decodes and joins older version-1 QR images", async (parts, json, Scanner) => {
    const scanner = new Scanner();
    let result;
    for (const part of shuffled(parts)) {
      const text = await readZxingQr(image(part, 3.8));
      expect(text).toBe(part);
      result = scanner.read(text!);
    }
    expect(result?.json).toBe(json);
  }, 15000);

  it("stays with ZXing after 2 seconds of native misses and never tries native again", async () => {
    let time = 0;
    const detect = vi.fn(async () => []);
    class Native { static async getSupportedFormats() { return ["qr_code"]; } detect = detect; }
    const qr = vectors.setup70.parts[0];
    const decoder = createQrDecoder(Native, readZxingQr, () => time);
    const frame = image(qr);
    expect(await decoder(frame)).toEqual({ text: null, reader: "BarcodeDetector" });
    time = 1999;
    expect((await decoder(frame)).reader).toBe("BarcodeDetector");
    time = 2001;
    expect(await decoder(frame)).toMatchObject({ text: qr, reader: "ZXing", error: expect.stringContaining("2 seconds") });
    expect((await decoder(frame)).reader).toBe("ZXing");
    expect(detect).toHaveBeenCalledTimes(2);
  });

  it("uses a supported native reader first, keeps it after a hit, and switches immediately on failure", async () => {
    const detect = vi.fn().mockResolvedValueOnce([{ rawValue: "native" }]).mockRejectedValueOnce(new DOMException("", "NotSupportedError"));
    class Native { static async getSupportedFormats() { return ["qr_code"]; } detect = detect; }
    const fallback = vi.fn(async () => "fallback");
    const decoder = createQrDecoder(Native, fallback);
    const frame = image(vectors.setup70.parts[0]);
    expect(await decoder(frame)).toMatchObject({ text: "native", reader: "BarcodeDetector" });
    expect(fallback).not.toHaveBeenCalled();
    expect(await decoder(frame)).toMatchObject({ text: "fallback", reader: "ZXing", error: expect.stringContaining("NotSupportedError") });
    expect((await decoder(frame)).reader).toBe("ZXing");
    expect(detect).toHaveBeenCalledTimes(2);
  });

  it("does not mix cuts or accept frames outside the version-2 bounds", () => {
    const scanner = new SetupScanner();
    const fixture = vectors.setup70;
    expect(scanner.read(fixture.parts[0])?.count).toBe(1);
    // Another cut of the code is another set: it starts again and keeps nothing of the first.
    expect(scanner.read(fixture.previousParts[0])).toMatchObject({ count: 1, restarted: true });
    expect(new SetupScanner().read("EDNSET2.12345678.1.65.AA")).toBeUndefined();
    expect(new SetupScanner().read("EDNSET2.12345678.1.1." + "A".repeat(129))).toBeUndefined();
  });
});

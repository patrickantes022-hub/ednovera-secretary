import jsQR from "jsqr";
import { COMPACT_SYNC, buildLayout, compactCrc, sheetGeometry, sheetItemLimit } from "./layout";
import type { Bubble, Choice, SheetConfig, SheetLayout, SheetVersion } from "./layout";
import {
  cornerHomography, cornerQuality, hasHardShadow, inkLevel, minimumPixelsPerMm,
  perspectiveRatio, refineProjection, sampler,
} from "./alignment";
import type { Projection, Sampler } from "./alignment";
import { applyH } from "./geometry";
import type { Pt } from "./geometry";
import { markerFinder, sampleInk, sheetReadSize, toGray } from "./raster";
import type { GrayImage, OriginalPhotoPixels, Raster } from "./raster";
import { inspectAnswers, inspectDigit, readMarks } from "./marks";

export type { Raster } from "./raster";
export type Confidence = "sure" | "check";
export type Answer = Choice | "-" | "*";
export interface ItemResult {
  answer: Answer;
  confidence: Confidence;
}

export interface DigitResult {
  digit: number | null;
  confidence: Confidence;
  issue?: "double" | "unclear";
}

export interface ClassNumberResult {
  number: number | null;
  digits: DigitResult[];
  confidence: Confidence;
  disagreement?: true;
}

export type SheetQr =
  | { status: "read"; text: string; setId: number; code: string }
  | { status: "qr-unreadable"; message: string };

const MESSAGES = {
  shadow: "It's too dark. Turn on Light or move to a brighter spot.",
  dark: "It's too dark. Turn on Light or move to a brighter spot.",
  tilt: "Hold the phone straighter above the sheet.",
  blur: "The photo is blurry. Hold still a moment.",
  glare: "Light is reflecting on the sheet. Tilt the phone a little or move away from the lamp.",
  "too-far": "The sheet is too small in the frame. Move closer while keeping all four corners visible.",
  "markers-missing": "This isn't a readable Ednovera answer sheet, or the corners aren't visible. Fit all four black corner squares inside the frame.",
  "multiple-sheets": "More than one answer sheet is in the frame. Cut along the guides and scan one sheet at a time.",
  "sheet-mismatch": "This sheet doesn’t match the open test. Check the items, choices and sheet kind in Ednovera, or reprint.",
} as const;

export type PrecheckReason = keyof typeof MESSAGES;
export interface PrecheckFailure {
  ok: false;
  reason: PrecheckReason;
  message: string;
  cornersFound?: true;
  config?: SheetConfig;
  qr?: SheetQr | null;
}

export interface PrecheckPass {
  ok: true;
  config: SheetConfig;
  /** Corner centres TL, TR, BR, BL in input-image pixels. */
  corners: Pt[];
  signature?: number[];
}

export type PrecheckResult = PrecheckPass | PrecheckFailure;
export type ReadResult = (PrecheckPass & {
  items: ItemResult[];
  classNumber: ClassNumberResult | null;
  qr: SheetQr | null;
  rows?: Pt[][];
  ms: number;
}) | (PrecheckFailure & { ms: number });

interface Prepared extends PrecheckPass {
  layout: SheetLayout;
  sample: Sampler;
  project: Projection;
}

const failure = (reason: PrecheckReason, cornersFound = false): PrecheckFailure =>
  ({ ok: false, reason, message: MESSAGES[reason], ...(cornersFound ? { cornersFound: true } : {}) });

function readTiming(sample: Sampler, version: SheetVersion): SheetConfig | null {
  const bits: number[] = [];
  for (const { x, y } of sheetGeometry(version).timing) {
    const paper = (sample(x, y - 2.5) + sample(x, y + 2.5)) / 2;
    const center = (sample(x, y) + sample(x - 0.55, y) + sample(x + 0.55, y)) / 3;
    const darkness = (paper - center) / Math.max(1, paper);
    if (darkness > 0.22 && darkness < 0.55) return null;
    bits.push(Number(darkness >= 0.55));
  }
  if (version !== 1) {
    if (!COMPACT_SYNC.every((bit, i) => bits[i] === bit) || bits[4] !== 0 || bits[5] !== version - 2) return null;
    if (!compactCrc(bits.slice(4, 15)).every((bit, i) => bits[15 + i] === bit)) return null;
    const items = bits.slice(8, 15).reduce((count, bit) => (count << 1) | bit, 0);
    const kind = bits[6] ? "MASTER" : "PERSONAL";
    if (items < 1 || items > sheetItemLimit(version, kind)) return null;
    return { version, items, choices: bits[7] ? 5 : 4, kind };
  }
  if (bits.slice(0, 4).join("") !== "1011" || bits.reduce((parity, bit) => parity ^ bit, 0) !== 0) return null;
  const items = bits.slice(6, 13).reduce((n, bit) => n * 2 + bit, 0);
  if (items < 1 || items > 100) return null;
  return { items, choices: bits[5] ? 5 : 4, kind: bits[4] ? "MASTER" : "PERSONAL" };
}

function prepareLegacy(image: GrayImage, corners: Pt[] | undefined): Prepared | PrecheckFailure {
  if (!corners) return failure("markers-missing");
  const matrix = cornerHomography(corners);
  if (!matrix) return failure("markers-missing");

  const initial: Projection = (x, y) => applyH(matrix, x, y);
  if (perspectiveRatio(initial) > 2.55) return failure("tilt", true);
  const firstSamples = sampler(image, initial);
  if (hasHardShadow(firstSamples)) return failure("shadow", true);
  const quality = cornerQuality(firstSamples);
  if (quality.contrast < 38) return failure("markers-missing");
  if (quality.sharpness < 0.58) return failure("blur", true);
  if (minimumPixelsPerMm(initial) < 1.65) return failure("too-far", true);

  const project = refineProjection(image, corners, matrix);
  if (!project) return failure("markers-missing", true);
  const sample = sampler(image, project);
  const config = readTiming(sample, 1);
  if (!config) return failure("markers-missing", true);
  return prepared(image, project, sample, config);
}

function prepared(image: GrayImage, project: Projection, sample: Sampler, config: SheetConfig): Prepared {
  const geometry = sheetGeometry(config.version);
  return {
    ok: true,
    config,
    corners: geometry.corners.map(mark => {
      const [x, y] = project(mark.x, mark.y);
      return [x / image.scaleX, y / image.scaleY];
    }),
    layout: buildLayout(config),
    sample,
    project: (x, y) => {
      const [px, py] = project(x, y);
      return [px / image.scaleX, py / image.scaleY];
    },
  };
}

function checkSession(config: SheetConfig, expected?: SheetConfig): PrecheckFailure | undefined {
  const { items, choices, kind } = config;
  if (expected && (items !== expected.items || choices !== expected.choices || kind !== expected.kind)) {
    return { ...failure("sheet-mismatch", true), config };
  }
}

function prepare(frame: Raster, maxDim = sheetReadSize): Prepared | PrecheckFailure {
  if (!Number.isSafeInteger(frame.width) || !Number.isSafeInteger(frame.height) || frame.width < 1 || frame.height < 1
      || frame.data.length !== frame.width * frame.height * 4) return failure("markers-missing");
  if (Math.min(frame.width, frame.height) < 144) return failure("too-far");
  const image = toGray(frame, maxDim);
  // A very dark frame may hide the registration squares entirely.
  let bright = 0, pixels = 0;
  for (let y = Math.floor(image.h * 0.2); y < image.h * 0.8; y += 7) {
    for (let x = Math.floor(image.w * 0.2); x < image.w * 0.8; x += 7) {
      pixels++;
      if (image.g[y * image.w + x] >= 75) bright++;
    }
  }
  if (bright < pixels * 0.08) return failure("dark");
  const markers = markerFinder(image);
  const legacy = prepareLegacy(image, markers(1)[0]);
  if (legacy.ok) return legacy;

  let detected: Prepared | PrecheckFailure | undefined;
  for (const version of [2, 3] as const) {
    const geometry = sheetGeometry(version);
    // Consider lower-ranked quads too: an uncut page can contain several individually valid strips.
    for (const corners of markers(version, 64)) {
      const matrix = cornerHomography(corners, geometry);
      if (!matrix) continue;
      const initial: Projection = (x, y) => applyH(matrix, x, y);
      const cornerSamples = sampler(image, initial);
      const quality = cornerQuality(cornerSamples, geometry);
      if (quality.contrast < 38) continue;
      const project = refineProjection(image, corners, matrix, version);
      if (!project) continue;
      const sample = sampler(image, project);
      const config = readTiming(sample, version);
      if (!config) continue;
      if (detected) return failure("multiple-sheets", true);
      if (perspectiveRatio(initial, geometry) > 2.55) detected = failure("tilt", true);
      else if (hasHardShadow(cornerSamples, geometry)) detected = failure("shadow", true);
      else if (quality.sharpness < 0.58) detected = failure("blur", true);
      else if (minimumPixelsPerMm(initial, geometry) < 1.65) detected = failure("too-far", true);
      else detected = prepared(image, project, sample, config);
    }
  }
  return detected ?? legacy;
}

/** Analyse a preview frame without reading bubbles or running the QR decoder. */
export function precheck(frame: Raster, expected?: SheetConfig, maxDim = 960, identifySwap = false): PrecheckResult {
  const result = prepare(frame, maxDim);
  if (!result.ok) return result;
  return checkSession(result.config, expected) ?? { ok: true, config: result.config, corners: result.corners,
    ...(identifySwap ? { signature: previewSignature(result) } : {}) };
}

/** Small contrast samples distinguish new sheets held at the same position, without decoding a learner ID. */
function previewSignature({ layout, sample }: Prepared) {
  const bubbles = layout.classDigits.flatMap(row => row.bubbles);
  const area = layout.qrArea;
  if (area) return Array.from({ length: 144 }, (_, i) => sample(area.x + area.size * (i % 12 + .5) / 12,
    area.y + area.size * (Math.floor(i / 12) + .5) / 12));
  return bubbles.map(({ x, y, r }) => {
    const white = Math.max(sample(x - r, y - r), sample(x + r, y - r), sample(x - r, y + r), sample(x + r, y + r));
    const dark = (sample(x, y) + sample(x - r * .35, y) + sample(x + r * .35, y) + sample(x, y - r * .35)
      + sample(x, y + r * .35)) / 5;
    return 255 * Math.max(0, white - dark) / Math.max(70, white);
  });
}

function readClassNumber(digits: DigitResult[]): ClassNumberResult {
  if (digits.every(d => d.digit === null && d.confidence === "sure")) return { digits, number: null, confidence: "sure" };
  if (digits.some(d => d.digit === null)) return { digits, number: null, confidence: "check" };
  const number = Number(digits.map(d => d.digit).join(""));
  return number === 0 ? { digits, number: null, confidence: "check" } : { digits, number, confidence: "sure" };
}

function readPersonalQr(sample: Sampler, area: NonNullable<SheetLayout["qrArea"]>): SheetQr {
  const side = 224;
  const data = new Uint8ClampedArray(side * side * 4);
  const mmPerPixel = area.size / side;
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const value = sample(area.x + (x + 0.5) * mmPerPixel, area.y + (y + 0.5) * mmPerPixel);
      const index = (y * side + x) * 4;
      data[index] = data[index + 1] = data[index + 2] = value;
      data[index + 3] = 255;
    }
  }
  const text = jsQR(data, side, side, { inversionAttempts: "dontInvert" })?.data;
  const match = text?.match(/^EDNSHT1\.([1-9]\d*)\.([A-Z2-7]{4,8})$/);
  if (text && match?.[0] === text && Number.isSafeInteger(Number(match[1]))) {
    return { status: "read", text, setId: Number(match[1]), code: match[2] };
  }
  return { status: "qr-unreadable", message: "The learner QR could not be read. Choose the learner manually." };
}

/** Read a raster locally. An unreadable learner QR leaves the personal sheet's answers available for review. */
export function readSheet(frame: Raster, expected?: SheetConfig, includeRows = false, original?: OriginalPhotoPixels): ReadResult {
  const start = performance.now();
  const result = prepare(frame);
  if (!result.ok) return { ...result, ms: performance.now() - start };
  const { config, corners, layout, sample, project } = result;
  const originalPoint = ([x, y]: Pt): Pt => original ? [x * original.width / frame.width, y * original.height / frame.height] : [x, y];
  const nativeProject: Projection = original ? (x, y) => originalPoint(project(x, y)) : project;
  const mismatch = checkSession(config, expected);
  const qr = () => layout.qrArea ? readPersonalQr(sample, layout.qrArea) : null;
  if (mismatch) return { ...mismatch, qr: qr(), ms: performance.now() - start };
  const ink: Sampler = (x, y) => sampleInk(original ?? frame, ...nativeProject(x, y));
  const black = inkLevel(ink, sheetGeometry(config.version));
  const readings = (bubbles: Bubble[]) => readMarks(ink, black, bubbles);
  const groups = layout.columns.flatMap(column => column.items.map(group => ({ ...group, numberX: column.numberX })));
  const answers = groups.map(group => readings(group.bubbles));
  const digits = layout.classDigits.map(group => readings(group.bubbles));
  if ([...answers, ...digits].some(row => row.some(mark => mark.outline < 0.09 && mark.paper >= 244))) {
    return { ...failure("glare", true), ms: performance.now() - start };
  }
  const items = answers.map(inspectAnswers);
  const classNumber = digits.length ? readClassNumber(digits.map(inspectDigit)) : null;
  const rows = includeRows ? groups.map(({ bubbles, numberX }) => {
    const first = bubbles[0], last = bubbles[bubbles.length - 1];
    const left = numberX - 2, right = last.x + last.r + 0.7;
    const top = first.y - first.r - 0.55, bottom = first.y + first.r + 0.55;
    return [nativeProject(left, top), nativeProject(right, top), nativeProject(right, bottom), nativeProject(left, bottom)];
  }) : undefined;
  return { ok: true, config, corners: original ? corners.map(originalPoint) : corners, items, classNumber, qr: qr(), rows, ms: performance.now() - start };
}

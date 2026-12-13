// All coordinates are millimetres relative to the printable block. The printer and reader share this file.
export const SHEET_W = 190;
export const SHEET_H = 270;
export const STROKE = 0.35;
export const LETTERS = ["A", "B", "C", "D", "E"] as const;

export type Choice = typeof LETTERS[number];
export type SheetKind = "PERSONAL" | "MASTER";
export interface SheetConfig {
  version?: SheetVersion;
  items: number;
  choices: 4 | 5;
  kind: SheetKind;
}

export interface Marker {
  x: number;
  y: number;
  size: number;
}

export const CORNERS: readonly Marker[] = [
  { x: 9, y: 9, size: 12 },
  { x: SHEET_W - 9, y: 9, size: 9 },
  { x: SHEET_W - 9, y: SHEET_H - 9, size: 9 },
  { x: 9, y: SHEET_H - 9, size: 9 },
];

export const EDGE_FRACTIONS = [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875] as const;
// Each side runs clockwise from its corner, using the same fractions on every side.
export const EDGES = CORNERS.map((start, index) => {
  const end = CORNERS[(index + 1) % CORNERS.length];
  return EDGE_FRACTIONS.map(t => ({ x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t, size: 3.4 }));
});

export const TIMING = Array.from({ length: 14 }, (_, i) => ({ x: 25 + i * 5, y: 65, size: 2.8 }));
export const QR_AREA = { x: 139, y: 22, size: 31 } as const;
export const DIGIT_ROW_TOP = 39;
export const DIGIT_ROW_PITCH = 5.1;
export const DIGIT_COLUMNS = [137, 151, 165] as const;
export const ANSWER_TOP = 94;
export const ANSWER_ROW_PITCH = 8;
const ROWS_PER_COLUMN = 20;
const ANSWER_LEFT = 14;
const ANSWER_WIDTH = 162;
const CHOICE_PITCH = 5.1;

export interface Bubble {
  x: number;
  y: number;
  r: number;
  choice: number;
}

export interface BubbleGroup {
  number: number;
  bubbles: Bubble[];
}

export interface AnswerColumn {
  numberX: number;
  choiceXs: number[];
  items: BubbleGroup[];
}

export interface SheetLayout {
  config: SheetConfig;
  columns: AnswerColumn[];
  classDigits: BubbleGroup[];
  timingBits: number[];
  qrArea: { readonly x: number; readonly y: number; readonly size: number } | null;
}

export function buildLayout(config: SheetConfig): SheetLayout {
  if (!Number.isInteger(config.items) || config.items < 1 || config.items > 100) {
    throw new RangeError("Choose 1 to 100 items.");
  }
  if (config.choices !== 4 && config.choices !== 5) throw new RangeError("Choose four or five choices.");
  if (config.kind !== "PERSONAL" && config.kind !== "MASTER") throw new RangeError("Choose a sheet kind.");

  if (config.version === 2 || config.version === 3) {
    const limit = sheetItemLimit(config.version, config.kind);
    if (config.items > limit) throw new RangeError("Choose " + limit + " items or fewer for this paper size.");
    return compactLayout(config, config.version);
  }

  const classDigits = config.kind === "MASTER" ? DIGIT_COLUMNS.map((x, index) => ({
    number: index + 1,
    bubbles: Array.from({ length: 10 }, (_, choice) => ({ x, y: DIGIT_ROW_TOP + choice * DIGIT_ROW_PITCH, r: 1.85, choice })),
  })) : [];
  const columnCount = Math.ceil(config.items / ROWS_PER_COLUMN);
  const rowCount = Math.ceil(config.items / columnCount);
  const columnWidth = ANSWER_WIDTH / columnCount;
  const columns = Array.from({ length: columnCount }, (_, col) => {
    const first = col * rowCount + 1;
    const last = Math.min(config.items, first + rowCount - 1);
    const numberX = ANSWER_LEFT + col * columnWidth + (columnWidth - (8 + (config.choices - 1) * CHOICE_PITCH)) / 2;
    const choiceXs = Array.from({ length: config.choices }, (_, i) => numberX + 6.2 + CHOICE_PITCH * i);
    const items = Array.from({ length: last - first + 1 }, (_, row) => ({
      number: first + row,
      bubbles: choiceXs.map((x, choice) => ({ x, y: ANSWER_TOP + (row + 0.5) * ANSWER_ROW_PITCH, r: 1.95, choice })),
    }));
    return { numberX, choiceXs, items };
  });
  // Four sync bits, sheet kind, choice count, seven item-count bits (MSB first), and even parity.
  const timingBits = [1, 0, 1, 1, Number(config.kind === "MASTER"), Number(config.choices === 5)];
  for (let bit = 6; bit >= 0; bit--) timingBits.push((config.items >> bit) & 1);
  timingBits.push(timingBits.reduce((parity, bit) => parity ^ bit, 0));

  return { config: { ...config }, columns, classDigits, timingBits, qrArea: config.kind === "PERSONAL" ? QR_AREA : null };
}

export type SheetVersion = 1 | 2 | 3;

export interface SheetGeometry {
  width: number;
  height: number;
  corners: readonly Marker[];
  edgeFractions: readonly number[];
  edges: readonly (readonly Marker[])[];
  timing: readonly Marker[];
}

function compactGeometry(width: number, inset: number, timingX: number): SheetGeometry {
  const height = 136;
  const corners = [
    { x: inset, y: inset, size: 12 },
    { x: width - inset, y: inset, size: 9 },
    { x: width - inset, y: height - inset, size: 9 },
    { x: inset, y: height - inset, size: 9 },
  ];
  const edgeFractions = Array.from({ length: 6 }, (_, i) => (i + 1) / 7);
  const edges = corners.map((start, i) => {
    const end = corners[(i + 1) % 4];
    return edgeFractions.map(t => ({ x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t, size: 3.4 }));
  });
  const timing = Array.from({ length: 19 }, (_, i) => ({ x: timingX + i * 3.8, y: 121.5, size: 2.8 }));
  return { width, height, corners, edgeFractions, edges, timing };
}

const geometries: Record<SheetVersion, SheetGeometry> = {
  1: { width: SHEET_W, height: SHEET_H, corners: CORNERS, edgeFractions: EDGE_FRACTIONS, edges: EDGES, timing: TIMING },
  2: compactGeometry(93, 7.5, 12.3),
  3: compactGeometry(190, 9, 59),
};

export function sheetGeometry(version: SheetVersion = 1): SheetGeometry {
  return geometries[version];
}

export function sheetItemLimit(version: SheetVersion, kind: SheetKind): number {
  return version === 2 ? (kind === "MASTER" ? 24 : 26) : version === 3 ? 60 : 100;
}

export function smallestSheet(items: number, kind: SheetKind): SheetVersion {
  return items <= sheetItemLimit(2, kind) ? 2 : items <= sheetItemLimit(3, kind) ? 3 : 1;
}

const binary = (value: number, width: number) => Array.from({ length: width }, (_, i) => (value >> (width - 1 - i)) & 1);

export const COMPACT_SYNC = [1, 1, 0, 0];

// MSB-first CRC-4, x^4 + x + 1, zero initial remainder. Returns the four check bits.
export function compactCrc(payload: readonly number[]): number[] {
  let remainder = 0;
  for (const bit of payload) {
    const carry = (remainder >> 3) ^ bit;
    remainder = ((remainder << 1) & 15) ^ (carry ? 3 : 0);
  }
  return binary(remainder, 4);
}

function compactLayout(config: SheetConfig, version: 2 | 3): SheetLayout {
  const quarter = version === 2;
  const master = config.kind === "MASTER";
  const rowCount = quarter ? (master ? 12 : 13) : 12;
  const rowPitch = quarter ? 5.7 : 6.1;
  const firstY = quarter ? (master ? 52.5 : 43) : 49.4;
  const firstChoices = quarter ? [23, 55.5] : [20.2, 53.2, 86.2, 119.2, 152.2];
  const columns = firstChoices.slice(0, Math.ceil(config.items / rowCount)).map((x, col) => {
    const first = col * rowCount + 1;
    const count = Math.min(rowCount, config.items - first + 1);
    const choiceXs = Array.from({ length: config.choices }, (_, i) => x + i * 5.7);
    const items = Array.from({ length: count }, (_, row) => ({
      number: first + row,
      bubbles: choiceXs.map((cx, choice) => ({ x: cx, y: firstY + row * rowPitch, r: 2.15, choice })),
    }));
    return { numberX: x - 3.45, choiceXs, items };
  });
  // Three horizontal rows, still returned in hundreds, tens, ones order.
  const digitPitch = quarter ? 5.7 : 5.2;
  const classDigits = master ? Array.from({ length: 3 }, (_, row) => ({
    number: row + 1,
    bubbles: Array.from({ length: 10 }, (_, choice) => ({
      x: (quarter ? 27 : 115) + choice * digitPitch,
      y: (quarter ? 31.5 : 28) + row * digitPitch,
      r: 2.15, choice,
    })),
  })) : [];
  const payload = [...binary(version - 2, 2), Number(master), Number(config.choices === 5), ...binary(config.items, 7)];
  const timingBits = [...COMPACT_SYNC, ...payload, ...compactCrc(payload)];
  const qrArea = master ? null : quarter ? { x: 54, y: 10, size: 25 } : { x: 149, y: 14, size: 28 };
  return { config: { ...config }, columns, classDigits, timingBits, qrArea };
}

import {
  ANSWER_TOP, CORNERS, DIGIT_COLUMNS, DIGIT_ROW_TOP, DIGIT_ROW_PITCH, EDGES, LETTERS,
  SHEET_H, SHEET_W, STROKE, TIMING, buildLayout, sheetGeometry,
} from "./layout";
import type { Bubble, Marker, SheetConfig, SheetLayout } from "./layout";

export const CLASS_NUMBER_INSTRUCTIONS = "Write the digit, then shade the same digit below.";
export const CLASS_NUMBER_EXAMPLE = "No. 7 → 0 0 7 · No. 23 → 0 2 3";

export interface SheetPrintDetails {
  subject: string;
  term: number;
  test: string;
  section?: string;
  name?: string;
  classNumber?: number;
  qrText?: string;
}

function escapeSvg(value: string): string {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
  return value.replace(/[&<>"']/g, char => entities[char]);
}

export function sheetSvg(config: SheetConfig, details: SheetPrintDetails): string {
  const layout = buildLayout(config);
  if (config.version === 2 || config.version === 3) return compactSheetSvg(layout, details);
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SHEET_W}mm" height="${SHEET_H}mm" viewBox="0 0 ${SHEET_W} ${SHEET_H}" font-family="Arial, sans-serif">`,
    `<rect width="${SHEET_W}" height="${SHEET_H}" fill="white"/>`,
  ];
  function text(value: string, x: number, y: number, size: number, anchor = "start", width?: number) {
    const fit = width && [...value].length * size * 0.58 > width ? ` textLength="${width}" lengthAdjust="spacingAndGlyphs"` : "";
    out.push(`<text x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}"${fit}>${escapeSvg(value)}</text>`);
  }
  function box(mark: Marker) {
    out.push(`<rect x="${mark.x - mark.size / 2}" y="${mark.y - mark.size / 2}" width="${mark.size}" height="${mark.size}"/>`);
  }
  function bubble(b: Bubble) {
    out.push(`<circle cx="${b.x}" cy="${b.y}" r="${b.r}" fill="none" stroke="black" stroke-width="${STROKE}"/>`);
  }
  CORNERS.forEach(box);
  EDGES.flat().forEach(box);
  TIMING.forEach((mark, index) => { if (layout.timingBits[index]) box(mark); });
  text(`${details.subject} · Term ${details.term} · ${details.test}`, 20, 27, 5, "start", layout.qrArea ? 112 : 101);
  if (details.section) text(details.section, 20, 36, 3.8, "start", 112);

  if (layout.qrArea) {
    const { x, y, size } = layout.qrArea;
    text(details.name ?? "Name", 20, 47, 4.4, "start", 112);
    if (details.classNumber !== undefined) text(`Class number ${details.classNumber}`, 20, 55, 3.3);
    // The desktop printer can replace the contents of this slot, including the quiet zone, with the encoded QR.
    const qr = escapeSvg(details.qrText ?? "");
    out.push(`<g id="learner-qr-slot" data-qr-text="${qr}"><rect x="${x}" y="${y}" width="${size}" height="${size}" fill="white" stroke="black" stroke-width="0.25"/>`);
    text("Learner QR", x + size / 2, y + size / 2 + 1, 3, "middle");
    out.push("</g>");
  } else {
    text("Name", 20, 46, 4);
    out.push('<path d="M 34 47 H 112" stroke="black" stroke-width="0.3"/>');
    out.push('<g id="class-number-guide">');
    text(CLASS_NUMBER_INSTRUCTIONS, 20, 55, 3.2, "start", 103);
    text(CLASS_NUMBER_EXAMPLE, 20, 60, 3.4, "start", 103);
    text("Shade your class number", DIGIT_COLUMNS[1], 22, 3.6, "middle", 48);
    DIGIT_COLUMNS.forEach((x, index) => {
      text(["Hundreds", "Tens", "Ones"][index], x, 29, 2.7, "middle", 13);
      out.push(`<rect x="${x - 3.5}" y="31" width="7" height="5" fill="white" stroke="black" stroke-width="0.25"/>`);
    });
    out.push("</g>");
    for (let digit = 0; digit < 10; digit++) {
      text(String(digit), DIGIT_COLUMNS[0] - 4, DIGIT_ROW_TOP + digit * DIGIT_ROW_PITCH + 0.9, 2.6, "end");
    }
    layout.classDigits.forEach(group => group.bubbles.forEach(bubble));
  }

  for (const column of layout.columns) {
    column.choiceXs.forEach((x, i) => text(LETTERS[i], x, ANSWER_TOP - 0.7, 3.1, "middle"));
    for (const item of column.items) {
      text(String(item.number), column.numberX + 2, item.bubbles[0].y + 1, 2.8, "end");
      item.bubbles.forEach(bubble);
    }
  }
  out.push("</svg>");
  return out.join("\n");
}

function compactSheetSvg(layout: SheetLayout, details: SheetPrintDetails): string {
  const { config, columns, classDigits, timingBits, qrArea } = layout;
  const geometry = sheetGeometry(config.version);
  const { width, height } = geometry;
  const quarter = config.version === 2;
  const out = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + 'mm" height="' + height + 'mm" viewBox="0 0 ' + width + ' ' + height + '" font-family="Arial, sans-serif">',
    '<rect width="' + width + '" height="' + height + '" fill="white"/>',
  ];
  function fitText(value: string, maxChars: number): string {
    const chars = [...value];
    return chars.length > maxChars ? chars.slice(0, maxChars - 1).join("") + "…" : value;
  }
  function text(value: string, x: number, y: number, size: number, anchor = "start", width?: number, bold = false) {
    const maxChars = width ? Math.floor(width / (size * 0.62)) : Infinity;
    const fitted = fitText(value, maxChars);
    out.push('<text x="' + x + '" y="' + y + '" font-size="' + size + '" text-anchor="' + anchor + '"' +
      (bold ? ' font-weight="bold"' : '') + '>' + escapeSvg(fitted) + '</text>');
  }
  function box({ x, y, size }: Marker) {
    out.push('<rect x="' + (x - size / 2) + '" y="' + (y - size / 2) + '" width="' + size + '" height="' + size + '"/>');
  }
  function bubble({ x, y, r }: Bubble) {
    out.push('<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="none" stroke="black" stroke-width="' + STROKE + '"/>');
  }
  geometry.corners.forEach(box);
  geometry.edges.flat().forEach(box);
  geometry.timing.forEach((mark, index) => { if (timingBits[index]) box(mark); });
  const testName = details.test.replace(/^Summative Test /, "Summative ");
  const test = "Term " + details.term + " · " + testName;
  if (quarter && qrArea) {
    text(details.subject, 16, 14, 2.95, "start", 36, true);
    text(test, 16, 19, 2.65, "start", 36);
  } else if (quarter) {
    // Preserve the test identifier even when a long subject needs truncation.
    const suffix = " · T" + details.term + " · " + testName;
    const subject = fitText(details.subject, Math.max(1, Math.floor(63 / (2.65 * 0.62)) - [...suffix].length));
    text(subject + suffix, 16, 14, 2.65, "start", undefined, true);
  } else {
    text(details.subject, 20, 20, 4.5, "start", qrArea ? 125 : 90, true);
    text(test, 20, 25.4, 3.15, "start", qrArea ? 125 : 85);
  }
  if (qrArea) {
    const name = details.name ?? "Name";
    if (quarter) {
      if (details.section) text(details.section.replace(/^Grade (\d+) - /, "G$1 · "), 16, 23, 2.55, "start", 36);
      const chars = [...name];
      if (chars.length > 20) {
        const lead = chars.slice(0, 20).join("");
        const space = lead.lastIndexOf(" ");
        const firstLine = space >= 10 ? lead.slice(0, space) : lead;
        text(firstLine, 16, 27.25, 2.8, "start", 36, true);
        text(name.slice(firstLine.length).trimStart(), 16, 30.9, 2.8, "start", 36, true);
      } else {
        text(name, 16, 28.5, 2.8, "start", 36, true);
      }
      if (details.classNumber !== undefined) text("Class no. " + details.classNumber, 16, 35, 2.55);
    } else {
      if (details.section) text(details.section, 20, 31, 3.35, "start", 125);
      text(name, 20, 36, 4, "start", 125, true);
      if (details.classNumber !== undefined) text("Class no. " + details.classNumber, 20, 41, 3.35);
    }
    const { x, y, size } = qrArea;
    out.push('<g id="learner-qr-slot" data-qr-text="' + escapeSvg(details.qrText ?? "") + '"><rect x="' + x + '" y="' + y +
      '" width="' + size + '" height="' + size + '" fill="white"/>');
    text("Learner QR", x + size / 2, y + size / 2 + 1, 3, "middle");
    out.push("</g>");
  } else {
    text("Name", quarter ? 16 : 20, quarter ? 19.2 : 30, quarter ? 2.7 : 3.4);
    out.push('<path d="' + (quarter ? 'M 25 19.7 H 78' : 'M 34 30.7 H 95') + '" stroke="black" stroke-width=".25"/>');
    out.push('<g data-class-number-guide="">');
    if (quarter) text("Class no. Write 3 digits. Shade one per row. 7 → 007.", 16, 23.7, 2.45);
    else {
      text("Write 3 digits. Shade one per row.", 20, 35, 3.25);
      text(CLASS_NUMBER_EXAMPLE, 20, 41, 3.2);
      text("Class number", 135, 18.5, 3.2, "middle", undefined, true);
    }
    classDigits[0].bubbles.forEach(({ x, choice }) => text(String(choice), x, quarter ? 27.6 : 23.8, 2.4, "middle"));
    classDigits.forEach(({ bubbles }, index) => {
      const y = bubbles[0].y;
      text(["100s", "10s", "1s"][index], quarter ? 17 : 102.5, y + 0.85, 2.3, "end");
      out.push('<rect x="' + (quarter ? 18.5 : 104) + '" y="' + (y - 2.2) +
        '" width="' + (quarter ? 5.2 : 6) + '" height="4.4" fill="none" stroke="black" stroke-width=".25"/>');
    });
    out.push("</g>");
    classDigits.forEach(group => group.bubbles.forEach(bubble));
  }
  for (const column of columns) {
    column.choiceXs.forEach((x, i) => text(LETTERS[i], x, column.items[0].bubbles[0].y - 4.3, quarter ? 2.7 : 3.1, "middle", undefined, true));
    for (const item of column.items) {
      text(String(item.number), column.numberX, item.bubbles[0].y + 0.8, 2.4, "end");
      item.bubbles.forEach(bubble);
    }
  }
  out.push("</svg>");
  return out.join("\n");
}

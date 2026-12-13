import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { deflateSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SetupScanner } from "../../src/format";
import { createStallTimer, isNewerEnvelope, newCodeMessage, partNames, stalledMessage, waitingMessage } from "../../src/scanProgress";
import vectors from "../../format/TEST_VECTORS.json";

/** Fictional bytes cut into a version-2 set. Only a complete set is inflated. */
function cut(text: string, total: number) {
  const bytes = deflateSync(new TextEncoder().encode(text));
  const id = bytesToHex(sha256(bytes).slice(0, 4));
  const size = Math.ceil(bytes.length / total);
  return Array.from({ length: total }, (_, i) =>
    `EDNSET2.${id}.${i + 1}.${total}.${Buffer.from(bytes.slice(i * size, (i + 1) * size)).toString("base64url")}`);
}

describe("a partial cycling QR", () => {
  afterEach(() => vi.useRealTimers());

  it("names the parts still missing", () => {
    const scanner = new SetupScanner();
    const parts = cut("Fictional class list for a partial scan", 3);
    scanner.read(parts[0]);
    const progress = scanner.read(parts[1])!;
    expect(scanner.missingParts).toEqual([3]);
    expect(waitingMessage(progress.count, progress.total, scanner.missingParts)).toBe("Got 2 of 3. Waiting for part 3.");
    expect(partNames([1, 3])).toBe("parts 1 and 3");
    expect(partNames([2, 3])).toBe("parts 2 and 3");
    expect(partNames([2, 3, 4, 5, 9])).toBe("parts 2–5 and 9");
  });

  it("says what to do after 8 seconds without progress, and only then", () => {
    vi.useFakeTimers();
    const stalled = vi.fn();
    const timer = createStallTimer(stalled);
    timer.progress();
    vi.advanceTimersByTime(7_999);
    timer.progress();
    vi.advanceTimersByTime(7_999);
    expect(stalled).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(stalled).toHaveBeenCalledTimes(1);
    timer.progress();
    timer.stop();
    vi.advanceTimersByTime(20_000);
    expect(stalled).toHaveBeenCalledTimes(1);
    expect(stalledMessage([3])).toBe("Still missing part 3. Keep the phone on the Ednovera screen, or tap Start over.");
  });

  it("ignores a repeated part, which is not progress", () => {
    const scanner = new SetupScanner();
    const [first] = cut("Fictional class list for a repeated part", 2);
    expect(scanner.read(first)?.count).toBe(1);
    expect(scanner.read(first)).toBeUndefined();
  });

  it("replaces the old set when a new code of the same kind is shown", () => {
    const scanner = new SetupScanner();
    const old = cut("Fictional older class list", 3);
    const next = cut("Fictional newer class list", 2);
    scanner.read(old[0]);
    scanner.read(old[1]);
    expect(scanner.read(next[1])).toMatchObject({ count: 1, total: 2, restarted: true });
    expect(scanner.missingParts).toEqual([1]);
    // The first set starts from nothing if it comes back.
    expect(scanner.read(old[2])).toMatchObject({ count: 1, total: 3, restarted: true });
    expect(newCodeMessage).toBe("A new code was shown. Starting again.");
    const complete = new SetupScanner();
    complete.read(old[0]);
    expect(complete.read(vectors.setup.parts[0])).toMatchObject({ restarted: true, json: vectors.setup.json });
  });

  it("tells a newer envelope version from a foreign code", () => {
    for (const prefix of ["EDNSET", "EDNANS", "EDNSCR"]) {
      expect(isNewerEnvelope(`${prefix}3.12345678.1.1.AA`)).toBe(true);
      expect(isNewerEnvelope(`${prefix}2.12345678.1.1.AA`)).toBe(false);
      expect(isNewerEnvelope(`${prefix}1.12345678.1.1.AA`)).toBe(false);
    }
    expect(isNewerEnvelope("https://example.invalid/3.")).toBe(false);
  });
});

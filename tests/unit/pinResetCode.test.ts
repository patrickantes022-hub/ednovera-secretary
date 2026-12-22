import { describe, expect, it } from "vitest";
import { displayPinCode, matchesResetCode, newPhoneCode, pinResetCode } from "../../src/pinResetCode";

describe("Teacher PIN reset code", () => {
  it("matches the desktop's shared fictional vector and binds the selected link", () => {
    const key = Uint8Array.from({ length: 32 }, (_, index) => index);
    const code = pinResetCode(key, "0123456789abcdef", "ABCD2345");
    expect(code).toBe("HQMRY4TV");
    expect(displayPinCode(code)).toBe("HQMR-Y4TV");
    expect(matchesResetCode("hqmr - y4tv", code)).toBe(true);
    expect(matchesResetCode("HQMR-Y4TW", code)).toBe(false);
    expect(matchesResetCode("HQMR-Y4T", code)).toBe(false);
    expect(pinResetCode(key, "0123456789abcdea", "ABCD2345")).not.toBe(code);
  });
  it("generates eight allowed characters", () => expect(newPhoneCode()).toMatch(/^[A-Z2-7]{8}$/));
});

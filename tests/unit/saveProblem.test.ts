import { describe, expect, it } from "vitest";
import { saveProblem } from "../../src/storage";

describe("a failed save", () => {
  const message = (error: unknown) => saveProblem("The phone could not save this setting", error, "tap it again");

  it("says the storage is full and what to do next", () => {
    expect(message(new DOMException("", "QuotaExceededError")))
      .toBe("The phone could not save this setting because the phone’s storage is full. Free some space on the phone, then tap it again.");
  });

  it("says the browser refused the write and what to do next", () => {
    expect(message(new Error("refused")))
      .toBe("The phone could not save this setting because the browser did not accept the write to its storage. Check that this browser allows site storage, then tap it again.");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { createSheetStill } from "../../src/sheetStill";

const track = { readyState: "live" } as MediaStreamTrack;
const first = new Blob(["first"], { type: "image/jpeg" });
const second = new Blob(["second"], { type: "image/jpeg" });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("full-resolution sheet capture", () => {
  it("takes two separate stills in sequence at the largest supported size", async () => {
    let resolveFirst!: (photo: Blob) => void;
    const takePhoto = vi.fn().mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; })).mockResolvedValueOnce(second);
    const getPhotoCapabilities = vi.fn().mockResolvedValue({ imageWidth: { max: 4032 }, imageHeight: { max: 3024 } });
    vi.stubGlobal("ImageCapture", class {
      constructor(opened: MediaStreamTrack) { expect(opened).toBe(track); }
      takePhoto = takePhoto;
      getPhotoCapabilities = getPhotoCapabilities;
    });
    const pending = createSheetStill(() => track)(true);
    await vi.waitFor(() => expect(takePhoto).toHaveBeenCalledTimes(1));
    resolveFirst(first);
    expect(await pending).toEqual({ photos: [first, second] });
    expect(takePhoto.mock.calls).toEqual([[{ imageWidth: 4032, imageHeight: 3024 }], [{ imageWidth: 4032, imageHeight: 3024 }]]);
  });

  it("takes one manual still when size capabilities are unavailable", async () => {
    const takePhoto = vi.fn().mockResolvedValue(first);
    vi.stubGlobal("ImageCapture", class {
      takePhoto = takePhoto;
      async getPhotoCapabilities() { throw new Error("No capabilities"); }
    });
    expect(await createSheetStill(() => track)(false)).toEqual({ photos: [first] });
    expect(takePhoto).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("requests the video fallback when ImageCapture is unavailable", async () => {
    vi.stubGlobal("ImageCapture", undefined);
    expect(await createSheetStill(() => track)(true)).toEqual({ fallback: "unavailable" });
  });

  it.each([false, true])("requests the video fallback when the first or second still fails (%s)", async failureOnSecond => {
    const takePhoto = vi.fn().mockRejectedValue(new Error("Camera rejected capture"));
    if (failureOnSecond) takePhoto.mockResolvedValueOnce(first);
    vi.stubGlobal("ImageCapture", class { takePhoto = takePhoto; });
    expect(await createSheetStill(() => track)(true)).toEqual({ fallback: "failed" });
    expect(takePhoto).toHaveBeenCalledTimes(failureOnSecond ? 2 : 1);
  });

  it("requests the fallback if the hardware never returns a still", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("ImageCapture", class { takePhoto = () => new Promise<Blob>(() => undefined); });
    const pending = createSheetStill(() => track)(true);
    await vi.advanceTimersByTimeAsync(2501);
    expect(await pending).toEqual({ fallback: "failed" });
  });
});

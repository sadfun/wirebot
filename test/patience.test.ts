import { describe, expect, it } from "bun:test";
import { patiently } from "../src/channels/patience.js";

describe("patiently", () => {
  /** Work that fails this many times before it is done. */
  function failing(times: number): () => Promise<string> {
    let left = times;
    return async () => {
      if (left === 0) return "done";
      left -= 1;
      throw new Error("away");
    };
  }

  it("tries again after each pause, and shares the pauses among all it is for", async () => {
    const pauses = [0, 0, 0].values();

    expect(await patiently(failing(2), () => true, pauses)).toBe("done");
    await expect(patiently(failing(2), () => true, pauses)).rejects.toThrow("away");
  });

  it("takes a refusal as it is", async () => {
    await expect(patiently(failing(1), () => false, [0].values())).rejects.toThrow("away");
  });
});

import { describe, expect, it } from "bun:test";
import { Patience } from "../src/channels/patience.js";

describe("Patience", () => {
  /** Work that fails this many times before it is done, each time after so long. */
  function failing(times: number, ms = 0): () => Promise<string> {
    let left = times;
    return async () => {
      if (left === 0) return "done";
      left -= 1;
      await Bun.sleep(ms);
      throw new Error("away");
    };
  }

  it("tries again until its time is up, which slow failures use up too", async () => {
    const patience = new Patience(1_100);

    expect(await patience.do(failing(1, 50), () => true)).toBe("done");
    await expect(patience.do(failing(1), () => true)).rejects.toThrow("away");
    await expect(new Patience(1_100).do(failing(1, 200), () => true)).rejects.toThrow("away");
  });

  it("takes a refusal as it is", async () => {
    await expect(new Patience().do(failing(1), () => false)).rejects.toThrow("away");
  });
});

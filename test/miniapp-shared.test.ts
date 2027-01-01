import { expect, test } from "bun:test";
import { keepNewest } from "../src/miniapp/shared.js";
import { deferred } from "../src/shared/async.js";

test("an answer that comes after a later request's is not kept", async () => {
  const kept: string[] = [];
  const ask = keepNewest<string>((value) => kept.push(value));
  const answers = Array.from({ length: 4 }, () => deferred<string>());
  const [load, removal, poll, failed] = answers.map(({ promise }) => ask(() => promise));

  answers[0]?.resolve("Anna, Boris");
  await load;
  answers[2]?.resolve("nobody");
  await poll;
  answers[1]?.resolve("Boris");
  // Whoever asked still learns what came.
  expect(await removal).toBe("Boris");
  expect(kept).toEqual(["Anna, Boris", "nobody"]);

  // A request that fails says nothing of those before it, and the next one is the newest.
  const late = ask(async () => await Promise.resolve("Clara"));
  answers[3]?.reject(new Error("No network"));
  await expect(failed).rejects.toThrow("No network");
  await late;
  expect(kept).toEqual(["Anna, Boris", "nobody", "Clara"]);
});

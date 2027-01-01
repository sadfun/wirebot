import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insideNewFolder } from "../src/shared/fs.js";

let root: string;
/** What an agent cannot change itself, and would have Wirebot change for it. */
let own: string;
let folder: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "wirebot-fs-"));
  own = join(root, "own");
  folder = join(root, "attachments", "one");
  await mkdir(own);
  await writeFile(join(own, "settings"), "as they were");
});

afterEach(async () => await rm(root, { recursive: true }));

const put = async (inside: string, name: string): Promise<void> =>
  await writeFile(join(inside, name), "from a person", { flag: "wx" });

describe("A new folder", () => {
  test("is made with those above it, for the files that go there", async () => {
    const answer = await insideNewFolder(folder, async (inside) => {
      await put(inside, "photo.png");
      return "done";
    });
    expect(answer).toBe("done");
    expect(await readFile(join(folder, "photo.png"), "utf8")).toBe("from a person");
  });

  test("is refused where anything is already", async () => {
    await mkdir(folder, { recursive: true });
    const linked = join(root, "attachments", "two");
    await symlink(own, linked);
    for (const path of [folder, linked, join(own, "settings")]) {
      let used = false;
      const making = insideNewFolder(path, async () => {
        used = true;
      });
      await expect(making).rejects.toMatchObject({ code: "EEXIST" });
      expect(used).toBe(false);
    }
  });

  test("says what went wrong inside", async () => {
    const failing = insideNewFolder(folder, async () => {
      throw new Error("The download failed.");
    });
    await expect(failing).rejects.toThrow("The download failed.");
  });

  // Elsewhere there is no path through an open folder, nor a container with agents to keep from it.
  test.if(process.platform === "linux")(
    "takes its files wherever it is by then, and a link in its place gets none",
    async () => {
      const moved = join(root, "moved");
      await insideNewFolder(folder, async (inside) => {
        await rename(folder, moved);
        await symlink(own, folder);
        await put(inside, "settings-of-mine");
      });
      expect(await readdir(own)).toEqual(["settings"]);
      expect(await readdir(moved)).toEqual(["settings-of-mine"]);
    },
  );

  test("has no file written through a link planted in it", async () => {
    const writing = insideNewFolder(folder, async (inside) => {
      await symlink(join(own, "settings"), join(folder, "photo.png"));
      await symlink(join(own, "new"), join(folder, "other.png"));
      await expect(put(inside, "other.png")).rejects.toMatchObject({ code: "EEXIST" });
      await put(inside, "photo.png");
    });
    await expect(writing).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(join(own, "settings"), "utf8")).toBe("as they were");
    expect(await readdir(own)).toEqual(["settings"]);
  });
});

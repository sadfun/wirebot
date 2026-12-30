import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeAttachments } from "../src/conversation/attachments.js";
import { stageFiles } from "../src/conversation/output-files.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe("a reply's files", () => {
  it("are the ones its attach lines name, and only from the workspace and the temporary folder", async () => {
    const temporary = await realpath(tmpdir());
    const root = await mkdtemp(join(temporary, "wirebot-output-files-"));
    temporaryDirectories.push(root);
    const workspace = join(root, "workspace");
    await mkdir(join(workspace, "out"), { recursive: true });
    await Promise.all([
      writeFile(join(workspace, "report.pdf"), "report"),
      writeFile(join(workspace, "out", "chart (1).png"), "chart"),
      writeFile(join(workspace, "main.ts"), "code"),
      writeFile(join(root, "draft.txt"), "draft"),
      symlink("/etc", join(workspace, "system")),
    ]);

    const { text, paths } = takeAttachments(
      [
        "The report is done, see [main.ts](main.ts).",
        "",
        '<attach path="report.pdf"/>',
        '<attach path="out/chart (1).png"/>',
        `<attach path="${join(root, "draft.txt")}"/>`,
        '<attach path="/etc/hosts"/>',
        '<attach path="system/passwd"/>',
        "",
        'Attach a file with `<attach path="main.ts"/>`.',
      ].join("\n"),
    );
    const staged = await stageFiles(
      { workspace, temporary, attached: paths },
      join(root, "staging"),
    );

    expect(text).toBe(
      'The report is done, see [main.ts](main.ts).\n\nAttach a file with `<attach path="main.ts"/>`.',
    );
    expect(staged.files.map(({ filename }) => filename)).toEqual([
      "report.pdf",
      "chart (1).png",
      "draft.txt",
    ]);
    expect(staged.unattached).toStartWith("Could not attach hosts, passwd: ");
  });
});

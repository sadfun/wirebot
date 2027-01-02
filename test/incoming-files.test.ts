import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Collection, type Message } from "discord.js";
import type { Api } from "grammy";
import { filesOf } from "../src/channels/discord/file.js";
import { type IncomingFile, type SavedFiles, saveFiles } from "../src/channels/incoming-files.js";
import { receiveFiles as receiveFromSlack } from "../src/channels/slack/file.js";
import type { SlackFile } from "../src/channels/slack/message.js";
import type { TelegramFileReference } from "../src/channels/telegram/carried-files.js";
import { receiveFiles as receiveFromTelegram } from "../src/channels/telegram/inbound-files.js";
import { Logger } from "../src/shared/logger.js";

const logger = new Logger("warn");
let folder: string;
let server: (address: string, request: RequestInit) => Response;
let fetched: Mock<typeof fetch>;
let logged: Mock<typeof console.error>;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "wirebot-incoming-files-"));
  server = () => new Response("what is in it");
  fetched = spyOn(globalThis, "fetch").mockImplementation((async (address: string, request = {}) =>
    server(address, request)) as typeof fetch);
  logged = spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  fetched.mockRestore();
  logged.mockRestore();
  rmSync(folder, { recursive: true, force: true });
});

const names = ({ attachments }: SavedFiles): readonly string[] =>
  attachments.map(({ path }) => basename(path));
const log = (): string => logged.mock.calls.flat().join("\n");

describe("the files of a message", () => {
  const file = (name: string, more: Partial<IncomingFile> = {}): IncomingFile => ({
    kind: "file",
    description: name,
    name,
    locate: async () => `https://files.example.com/${name.length}/source.py?ex=1`,
    ...more,
  });
  const save = async (files: readonly IncomingFile[], limit?: number): Promise<SavedFiles> =>
    await saveFiles(files, {
      messenger: "Slack",
      directory: folder,
      logger,
      ...(limit === undefined ? {} : { limit }),
    });

  test("keep their names in any language, and none takes another's place", async () => {
    const long = `${"Ж".repeat(200)}.docx`;
    const saved = await save([
      file("Отчёт за март.pdf"),
      file("Отчёт за март.pdf"),
      file("../../.bashrc"),
      file("snippet"),
      file("evening\n\u202e照片.png"),
      file(long),
      file(""),
    ]);
    expect(names(saved)).toEqual([
      "01-Отчёт за март.pdf",
      "02-Отчёт за март.pdf",
      "03-bashrc.py",
      "04-snippet.py",
      "05-evening_照片.png",
      `06-${"Ж".repeat(90)}.docx`,
      "07-attachment.py",
    ]);
    for (const { path } of saved.attachments) {
      expect(readFileSync(path, "utf8")).toBe("what is in it");
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  test("have nothing in their names that a shell would run", async () => {
    const given = "$(touch PWNED)`touch PWNED`\"; touch PWNED; '!!& №1 (копия) «план» 👍🏽.txt";
    const saved = await save([file(given)]);
    expect(names(saved)).toEqual([
      "01-_(touch PWNED)_touch PWNED_ touch PWNED_ _ №1 (копия) «план» 👍🏽.txt",
    ]);
    const [path = ""] = saved.attachments.map((attachment) => attachment.path);
    const shell = Bun.spawnSync(["sh", "-c", `cat "${path}" '${path}'`], { cwd: folder });
    expect(shell.stdout.toString()).toBe("what is in itwhat is in it");
    expect(readdirSync(folder)).not.toContain("PWNED");
  });

  test("come without the one that is too large, whatever its messenger says of it", async () => {
    server = (address) => new Response(address.includes("/5/") ? "" : "more than ten bytes");
    const saved = await save(
      [file("a.txt"), file("claimed", { size: 11 }), file("larger.txt")],
      10,
    );
    expect(names(saved)).toEqual(["01-a.txt"]);
    expect(saved.attachments.map(({ path }) => statSync(path).size)).toEqual([0]);
    expect(saved.notes).toEqual([
      "[claimed was not attached: it is larger than the 10 B limit.]",
      "[larger.txt was not attached: it is larger than the 10 B limit.]",
    ]);
    expect(readdirSync(join(folder, ...readdirSync(folder)))).toEqual(["01-a.txt"]);
  });

  test("leave nothing behind when none comes", async () => {
    server = () => new Response("busy", { status: 503 });
    const saved = await save([file("a.txt")]);
    expect(saved).toEqual({
      attachments: [],
      notes: ["[a.txt was not attached: Slack's file server returned HTTP 503.]"],
    });
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe("a file from Slack", () => {
  const botToken = "xoxb-secret";
  const receive = async (...files: readonly Partial<SlackFile>[]): Promise<SavedFiles> =>
    await receiveFromSlack(
      files.map((file) => ({ id: "F1", name: "a.txt", ...file })),
      {
        api: { fileInfo: async () => await Promise.reject(new Error("file_not_found")) },
        botToken,
        directory: folder,
        logger,
      },
    );

  test("is fetched with the bot's token from Slack's own hosts alone", async () => {
    const own = [
      "https://files.slack.com/files-pri/T1-F1/a.txt",
      "https://slack.com/a.txt",
      "https://a.slack-edge.com/a.txt",
      "https://a.slack-files.com/a.txt",
    ];
    await receive(...own.map((url_private_download) => ({ url_private_download })));
    expect(new Set(fetched.mock.calls.map(([address]) => String(address)))).toEqual(new Set(own));
    for (const [, request] of fetched.mock.calls) {
      expect(request?.headers).toEqual({ authorization: `Bearer ${botToken}` });
    }

    fetched.mockClear();
    const others = [
      "http://files.slack.com/a.txt",
      "https://files.slack.com.example.com/a.txt",
      "https://example.com/files.slack.com/a.txt",
      "https://evilslack.com/a.txt",
      "https://files.slack.com@example.com/a.txt",
      "file:///etc/passwd",
      "/etc/passwd",
    ];
    const saved = await receive(...others.map((url_private) => ({ url_private })));
    expect(fetched).not.toHaveBeenCalled();
    expect(saved.attachments).toEqual([]);
    expect(new Set(saved.notes)).toEqual(
      new Set(["[a.txt was not attached: its download URL does not point at Slack.]"]),
    );
  });

  test("is no sign-in page, and one another service keeps is a link", async () => {
    server = () => new Response("<html>", { headers: { "content-type": "text/html" } });
    const url_private = "https://files.slack.com/a";
    const saved = await receive(
      { url_private },
      { url_private, name: "page.html" },
      { is_external: true, external_type: "gdrive", title: "Plan", url_private: "https://d.co/1" },
      { file_access: "check_file_info" },
    );
    expect(names(saved)).toEqual(["02-page.html"]);
    expect(saved.notes).toEqual([
      '[Google Drive file "Plan": https://d.co/1]',
      "[a.txt was not attached: Slack denied the download; check that the app has the files:read scope.]",
      "[a.txt was not attached: Slack did not make the file downloadable.]",
    ]);
  });
});

test("a file from Discord is fetched from Discord's own hosts, and follows none to another", async () => {
  const attached = (...urls: readonly string[]): Message => {
    const files = urls.map((url) => ({
      url,
      name: "a.txt",
      title: null,
      size: 3,
      contentType: null,
    }));
    return {
      attachments: new Collection(files.map((file, index) => [String(index), file])),
      messageSnapshots: new Collection(),
      flags: { has: () => false },
    } as unknown as Message;
  };
  const files = filesOf(
    attached(
      "https://cdn.discordapp.com/attachments/1/2/a.txt?ex=1",
      "http://cdn.discordapp.com/a.txt",
      "https://cdn.discordapp.com.example.com/a.txt",
      "https://example.com/a.txt",
    ),
  );
  const saved = await saveFiles(files, { messenger: "Discord", directory: folder, logger });
  expect(names(saved)).toEqual(["01-a.txt"]);
  expect(saved.notes).toEqual(
    Array(3).fill("[a.txt (3 B) was not attached: its address is not Discord's.]"),
  );
  expect(fetched).toHaveBeenCalledTimes(1);
  expect(fetched.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
  expect(fetched.mock.calls[0]?.[1]?.headers).toBeUndefined();
});

describe("a file from Telegram", () => {
  const botToken = "99:secret";
  const receive = async (
    getFile: () => Promise<{ file_path?: string }>,
    { apiRoot = "https://api.telegram.org", size = 3 } = {},
  ): Promise<SavedFiles> => {
    const file: TelegramFileReference = {
      fileId: "1",
      description: "message document",
      suggestedName: "Отчёт",
      mimeType: undefined,
      size,
      kind: "file",
    };
    const api = { getFile } as unknown as Api;
    return await receiveFromTelegram([file], { api, apiRoot, botToken, directory: folder }, logger);
  };

  test("never shows the token that is in its address", async () => {
    const path = async (): Promise<{ file_path: string }> => ({ file_path: "documents/1.pdf" });
    expect(names(await receive(path))).toEqual(["01-Отчёт.pdf"]);
    const address = String(fetched.mock.calls[0]?.[0]);
    expect(address).toBe("https://api.telegram.org/file/bot99:secret/documents/1.pdf");

    server = () => {
      throw new Error(`Could not connect to ${address}`);
    };
    const { notes } = await receive(path);
    expect(notes).toEqual([
      "[message document (Отчёт, 3 B) was not attached: Telegram's file server did not answer.]",
    ]);
    const refused = await receive(async () => await Promise.reject(new Error(`No ${address}`)));
    expect(refused.notes).toEqual([
      "[message document (Отчёт, 3 B) was not attached: Telegram could not download it; the cloud Bot API's 20 MB limit may apply.]",
    ]);
    expect(log()).toContain("Could not connect to https://api.telegram.org/file/bot<redacted>/");
    expect(log()).toContain("No https://api.telegram.org/file/bot<redacted>/");
    expect(log()).not.toContain("secret");
  });

  test("may be larger with a server of one's own, which has it on this computer", async () => {
    const size = 21 * 1_024 * 1_024;
    const where = join(folder, "stored.bin");
    writeFileSync(where, "stored", { mode: 0o644 });
    const getFile = async (): Promise<{ file_path: string }> => ({ file_path: where });
    expect((await receive(getFile, { size })).notes).toEqual([
      "[message document (Отчёт, 21 MB) was not attached: it is larger than Telegram's 20 MB cloud Bot API download limit; a local Bot API server is required.]",
    ]);
    const saved = await receive(getFile, { size, apiRoot: "http://127.0.0.1:8081" });
    const [path = ""] = saved.attachments.map((attachment) => attachment.path);
    expect(basename(path)).toBe("01-Отчёт.bin");
    expect(readFileSync(path, "utf8")).toBe("stored");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(fetched).not.toHaveBeenCalled();
  });
});

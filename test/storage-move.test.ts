import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger } from "../src/shared/logger.js";
import { Database, moveDatabase } from "../src/storage/database.js";
import { openStorage, ownFolder } from "../src/storage/schema.js";

const logger = new Logger("error");
let data: string;
/** Where betas of 0.7 had it, open to the agents. */
let old: string;
let path: string;

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "wirebot-storage-"));
  old = join(data, "wirebot.db");
  path = join(ownFolder(data), "wirebot.db");
});

afterEach(() => rmSync(data, { recursive: true }));

/** Leave a database as 0.7.0-beta3 left it: in the data folder itself, and a step behind. */
function leaveOldDatabase(chats: readonly string[]): void {
  const storage = openStorage(data, logger);
  storage.run("drop table met");
  storage.run("pragma user_version = 1");
  storage.run("insert into settings values (1, $settings)", {
    settings: JSON.stringify({ defaultAgent: "codex" }),
  });
  for (const chat of chats) keepChat(storage, chat);
  storage.close();
  copyFileSync(path, old);
  rmSync(ownFolder(data), { recursive: true });
}

function keepChat(storage: Database, chat: string): void {
  storage.run("insert into conversations values ($chat, null, 0)", { chat });
}

function opened<T>(read: (storage: Database) => T): T {
  const storage = openStorage(data, logger);
  try {
    return read(storage);
  } finally {
    storage.close();
  }
}

function chats(storage: Database): readonly string[] {
  return storage
    .all<{ chat: string }>("select chat from conversations order by chat")
    .map(({ chat }) => chat);
}

describe("A database from where the agents could write", () => {
  test("is moved with all that is in it, and nothing stays behind", () => {
    leaveOldDatabase(["telegram:1", "telegram:2"]);
    opened((storage) => {
      expect(chats(storage)).toEqual(["telegram:1", "telegram:2"]);
      expect(storage.documents<object>("select settings from settings")).toEqual([
        { defaultAgent: "codex" },
      ]);
    });
    expect(readdirSync(data)).toEqual(["wirebot"]);
    expect(readdirSync(ownFolder(data))).toEqual(["wirebot.db"]);
  });

  test("is another file then, which no link made before leads to", () => {
    leaveOldDatabase(["telegram:1"]);
    const link = join(data, "kept-by-an-agent.db");
    linkSync(old, link);
    opened(() => undefined);
    expect(statSync(path).ino).not.toBe(statSync(link).ino);
    expect(statSync(path).nlink).toBe(1);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    writeFileSync(link, "An agent writes here.");
    expect(opened(chats)).toEqual(["telegram:1"]);
  });

  test("brings what only its write-ahead log has yet, as after a power cut", () => {
    const running = join(data, "running.db");
    const storage = new Database(running, [
      (database) => {
        database.run("create table notes (note text) strict");
      },
    ]);
    storage.run("insert into notes values ('in the log')");
    for (const end of ["", "-wal"]) copyFileSync(`${running}${end}`, `${old}${end}`);
    storage.close();
    expect(readFileSync(old).includes("in the log")).toBe(false);

    moveDatabase(old, path);
    const moved = new Database(path, [() => undefined]);
    expect(moved.all<{ note: string }>("select note from notes")).toEqual([{ note: "in the log" }]);
    moved.close();
    expect(readdirSync(data).filter((name) => name.startsWith("wirebot.db"))).toEqual([]);
  });

  test("is moved once: what stands in its old place later is not looked at", () => {
    leaveOldDatabase(["telegram:1"]);
    opened((storage) => keepChat(storage, "telegram:2"));
    writeFileSync(old, "An agent put this here.");
    expect(opened(chats)).toEqual(["telegram:1", "telegram:2"]);
    expect(readFileSync(old, "utf8")).toBe("An agent put this here.");
  });

  test("is moved whole by whichever of several that start at once comes first", async () => {
    const source = new URL("../src/storage/database.ts", import.meta.url).pathname;
    const move = `import { moveDatabase } from ${JSON.stringify(source)};
      moveDatabase(${JSON.stringify(old)}, ${JSON.stringify(path)});`;
    const all = Array.from({ length: 300 }, (_, chat) => `telegram:${1_000 + chat}`);
    for (let round = 0; round < 5; round += 1) {
      rmSync(ownFolder(data), { recursive: true, force: true });
      leaveOldDatabase(all);
      const movers = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", move]));
      const exits = await Promise.all(movers.map((mover) => mover.exited));
      expect(exits).toEqual([0, 0, 0, 0]);
      expect(readdirSync(ownFolder(data))).toEqual(["wirebot.db"]);
      expect(opened(chats)).toEqual(all);
      expect(existsSync(old)).toBe(false);
    }
  });

  test("is no matter where there is none", () => {
    moveDatabase(old, path);
    expect(existsSync(path)).toBe(false);
    expect(opened(chats)).toEqual([]);
  });

  test("stops the start when it cannot be read, and stays as it is", () => {
    writeFileSync(old, "This is no database, though it is long enough to look for its header.");
    expect(() => openStorage(data, logger)).toThrow(`Could not move ${old}`);
    expect(existsSync(old)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });
});

describe("A move that a crash cut short", () => {
  test("begins anew when the copy was not done", () => {
    leaveOldDatabase(["telegram:1"]);
    mkdirSync(ownFolder(data));
    writeFileSync(`${path}.new`, readFileSync(old).subarray(0, 5_000));
    expect(opened(chats)).toEqual(["telegram:1"]);
    expect(readdirSync(ownFolder(data))).toEqual(["wirebot.db"]);
    expect(existsSync(old)).toBe(false);
  });

  test("has been made when the copy is in its place, whatever became of the old file", () => {
    leaveOldDatabase(["telegram:1"]);
    const before = readFileSync(old);
    opened((storage) => keepChat(storage, "telegram:2"));
    writeFileSync(old, before);
    expect(opened(chats)).toEqual(["telegram:1", "telegram:2"]);
  });
});

describe("The steps of the schema", () => {
  test("give a database of 0.7.0-beta3 what it lacks, once", () => {
    leaveOldDatabase(["telegram:1"]);
    const met = "insert into met values ('slack', 'person', 'U1', 'Ann', null, '2027-01-01')";
    opened((storage) => {
      expect(storage.get("pragma user_version")).toEqual({ user_version: 2 });
      storage.run(met);
    });
    opened((storage) => {
      expect(storage.all("select id from met")).toEqual([{ id: "U1" }]);
      expect(chats(storage)).toEqual(["telegram:1"]);
    });
  });

  test("begin with the files of 0.6, which stay for whoever goes back", () => {
    writeFileSync(
      join(data, "settings.json"),
      JSON.stringify({ version: 2, defaultAgent: "claude" }),
    );
    writeFileSync(
      join(data, "conversations.json"),
      JSON.stringify({
        version: 4,
        conversations: {
          "telegram:7": {
            active: "claude",
            start: 3,
            sessions: { claude: { sessionId: "s1", seen: 5 } },
          },
        },
      }),
    );
    opened((storage) => {
      expect(chats(storage)).toEqual(["telegram:7"]);
      expect(storage.documents<object>("select settings from settings")).toEqual([
        { defaultAgent: "claude" },
      ]);
      expect(storage.all("select session, seen from chat_sessions")).toEqual([
        { session: "s1", seen: 5 },
      ]);
    });
    expect(readdirSync(data).toSorted()).toEqual([
      "conversations.json",
      "settings.json",
      "wirebot",
    ]);
  });

  test("refuse a database that a newer Wirebot wrote", () => {
    opened((storage) => storage.run("pragma user_version = 99"));
    expect(() => openStorage(data, logger)).toThrow("A newer Wirebot wrote");
  });
});

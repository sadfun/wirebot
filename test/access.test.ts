import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Access, type ConfiguredAccess, type Known, ownWorkspace } from "../src/core/access.js";
import { WirebotSettingsStore } from "../src/core/settings-store.js";
import { Logger } from "../src/shared/logger.js";
import type { Database } from "../src/storage/database.js";
import { openStorage } from "../src/storage/schema.js";

let folder: string;
let storage: Database;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "wirebot-access-"));
  storage = openStorage(folder, new Logger("error"));
});

afterEach(() => {
  setSystemTime();
  storage.close();
  rmSync(folder, { recursive: true });
});

function accessWith(configured: Record<string, ConfiguredAccess>): Access {
  return new Access(
    storage,
    new WirebotSettingsStore(storage),
    new Map(Object.entries(configured)),
  );
}

function person(id: string, name = id): Known {
  return { kind: "person", id, name };
}

const slack = { slack: { owner: "UOWNER", letIn: [] } };

describe("The owner", () => {
  const access = () =>
    accessWith({
      telegram: { owner: "1", letIn: [person("1"), person("2")] },
      slack: { owner: undefined, letIn: [{ kind: "workspace", id: ownWorkspace }] },
    });

  test("is the one the configuration names, in their own messenger alone", () => {
    const isOwner = (provider: string, id: string, resource: "user" | "conversation" = "user") =>
      access().isOwner({ provider, resource, id });
    expect(isOwner("telegram", "1")).toBe(true);
    expect(isOwner("telegram", "2")).toBe(false);
    expect(isOwner("telegram", "1", "conversation")).toBe(false);
    expect(isOwner("slack", "1")).toBe(false);
    expect(isOwner("discord", "1")).toBe(false);
  });

  test("is nobody where the configuration names none", () => {
    expect(access().for("slack").owner).toBeUndefined();
    expect(access().isOwner({ provider: "slack", resource: "user", id: "U1" })).toBe(false);
  });

  test("needs no rule, and gets none", () => {
    const all = access();
    all.letIn("telegram", [person("1", "Me"), person("3", "Ann")]);
    expect(all.rules("telegram")).toEqual([person("3", "Ann")]);
    expect(all.configured("telegram")).toEqual([person("2")]);
  });
});

describe("The owner's rules", () => {
  test("let in from the moment they are made until they are taken back", () => {
    const access = accessWith(slack);
    const admission = access.for("slack");
    expect(admission.has("person", "U1")).toBe(false);
    access.letIn("slack", [person("U1", "Ann"), { kind: "channel", id: "C1", name: "#ops" }]);
    expect(admission.has("person", "U1")).toBe(true);
    expect(admission.has("channel", "C1")).toBe(true);
    expect(admission.subjects).toHaveLength(2);

    access.shutOut("slack", { kind: "person", id: "U1" });
    expect(admission.has("person", "U1")).toBe(false);
    expect(admission.has("channel", "C1")).toBe(true);
  });

  test("are for one kind and one messenger", () => {
    const access = accessWith(slack);
    access.letIn("slack", [{ kind: "channel", id: "X1", name: "#ops" }]);
    expect(access.for("slack").has("person", "X1")).toBe(false);
    expect(access.for("slack").has("server", "X1")).toBe(false);
    expect(access.for("discord").has("channel", "X1")).toBe(false);
  });

  test("are one for each, however often they are let in", () => {
    const access = accessWith(slack);
    access.for("slack").letIn([person("U1", "Ann"), person("U1", "Ann again")]);
    access.letIn("slack", [person("U1", "Somebody else"), person("U2", "Bob")]);
    expect(access.rules("slack")).toEqual([person("U1", "Ann"), person("U2", "Bob")]);
  });

  test("outlive a restart, in the order they were made", () => {
    accessWith(slack).letIn("slack", [person("U2", "Bob"), person("U1", "Ann")]);
    storage.close();
    storage = openStorage(folder, new Logger("error"));
    expect(accessWith(slack).rules("slack")).toEqual([person("U2", "Bob"), person("U1", "Ann")]);
  });

  test("keep a name on one line, without what would disguise the text around it", () => {
    const access = accessWith(slack);
    access.letIn("slack", [
      person("U1", "  Ann\n\t\u0000Lee\u001b[31m \u202etxt.exe\u2069 "),
      person("U2", "\u202e \n\u0007"),
      person("U3", "x".repeat(1_000)),
    ]);
    const [ann, blank, long] = access.rules("slack");
    expect(ann?.name).toBe("Ann Lee [31m txt.exe");
    expect(blank?.name).toBe("U2");
    expect(long?.name).toHaveLength(200);
  });

  test("follow a place to its next id, where one may be already", () => {
    const access = accessWith({ telegram: { owner: "1", letIn: [] } });
    const admission = access.for("telegram");
    const group: Known = { kind: "chat", id: "-5", name: "Team" };
    admission.met(group);
    admission.letIn([group]);
    admission.moved(group, "-1005");
    expect(access.rules("telegram")).toEqual([{ ...group, id: "-1005" }]);
    expect(admission.has("chat", "-5")).toBe(false);

    admission.letIn([group]);
    admission.moved(group, "-1005");
    expect(access.rules("telegram")).toEqual([{ ...group, id: "-1005" }]);
  });
});

describe("Those the configuration lets in", () => {
  const configured = { slack: { owner: "UOWNER", letIn: [person("U1"), person("UOWNER")] } };

  test("stay in, whatever the owner's rules are", () => {
    const access = accessWith(configured);
    access.letIn("slack", [person("U1", "Ann")]);
    expect(access.rules("slack")).toEqual([]);
    access.shutOut("slack", person("U1"));
    expect(access.for("slack").has("person", "U1")).toBe(true);
  });

  test("may be the whole workspace, whatever its id", () => {
    const access = accessWith({
      slack: { owner: "UOWNER", letIn: [{ kind: "workspace", id: ownWorkspace }] },
    });
    expect(access.for("slack").has("workspace", "T123")).toBe(true);
    expect(access.for("slack").has("person", "U1")).toBe(false);
    access.letIn("slack", [{ kind: "workspace", id: "T123", name: "Acme" }]);
    expect(access.rules("slack")).toEqual([]);
  });
});

describe("Newcomers", () => {
  const names = (access: Access, words = "") =>
    access.newcomers("slack", words).map(({ name }) => name);

  test("are whom the bot met and nobody let in, the latest first", () => {
    const access = accessWith(slack);
    const admission = access.for("slack");
    for (const [minute, known] of [
      person("U1", "Ann"),
      person("U2", "Bob"),
      { kind: "channel", id: "C1", name: "#ops", detail: "Acme" } as const,
      person("UOWNER", "Me"),
    ].entries()) {
      setSystemTime(new Date(Date.UTC(2027, 0, 1, 12, minute)));
      admission.met(known);
    }
    expect(names(access)).toEqual(["#ops", "Bob", "Ann"]);
    access.letIn("slack", [person("U2", "Bob")]);
    expect(names(access)).toEqual(["#ops", "Ann"]);
    access.shutOut("slack", person("U2"));
    expect(names(access)).toEqual(["#ops", "Bob", "Ann"]);
    expect(access.newcomers("discord", "")).toEqual([]);
  });

  test("are found by what is known of them, however it is written", () => {
    const access = accessWith(slack);
    access.for("slack").met({ ...person("U777", "Ann Lee"), detail: "@Lee" });
    for (const words of ["ann", "LEE", "@lee", "u777", ""]) {
      expect(access.newcomers("slack", words)).toEqual([
        { ...person("U777", "Ann Lee"), detail: "@Lee" },
      ]);
    }
    expect(names(access, "bob")).toEqual([]);
  });

  test("go by what they are called now, and have names fit to show", () => {
    const access = accessWith(slack);
    access.for("slack").met(person("U1", "Ann"));
    access.for("slack").met(person("U1", "Anna\u202e\nLee"));
    access.for("slack").met(person("U2", "\u0000"));
    expect(names(access).toSorted()).toEqual(["Anna Lee", "U2"]);
  });

  test("are met again only once in a while", () => {
    const access = accessWith(slack);
    const meet = (id: string, minute: number) => {
      setSystemTime(new Date(Date.UTC(2027, 0, 1, 12, minute)));
      access.for("slack").met(person(id));
    };
    meet("U1", 0);
    meet("U2", 1);
    meet("U1", 30);
    expect(names(access)).toEqual(["U2", "U1"]);
    meet("U1", 61);
    expect(names(access)).toEqual(["U1", "U2"]);
  });

  test("are kept in a limited number, the latest of each messenger", () => {
    const access = accessWith(slack);
    access.for("discord").met(person("1", "Ann"));
    for (let index = 0; index < 510; index += 1) {
      setSystemTime(new Date(Date.UTC(2027, 0, 1, 12, 0, index)));
      access.for("slack").met(person(`U${index}`));
    }
    expect(names(access)).toHaveLength(500);
    expect(names(access)[0]).toBe("U509");
    expect(access.newcomers("discord", "")).toHaveLength(1);
  });

  test("no longer have a place that the bot has left, until it is there again", () => {
    const access = accessWith(slack);
    const channel: Known = { kind: "channel", id: "C1", name: "#ops" };
    const admission = access.for("slack");
    admission.met(channel);
    admission.left(channel);
    expect(names(access)).toEqual([]);
    admission.met(channel);
    expect(names(access)).toEqual(["#ops"]);
  });
});

test("settings of an older Wirebot, which knew no rules, are kept with the first of them", () => {
  storage.run("insert into settings values (1, $settings)", {
    settings: JSON.stringify({ remoteClientContext: false, defaultAgent: "codex" }),
  });
  const access = accessWith(slack);
  expect(access.rules("slack")).toEqual([]);
  access.letIn("slack", [person("U1", "Ann")]);
  expect(new WirebotSettingsStore(storage).read()).toMatchObject({
    remoteClientContext: false,
    defaultAgent: "codex",
    access: { slack: [person("U1", "Ann")] },
  });
});

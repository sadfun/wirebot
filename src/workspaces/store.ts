/**
 * The workspaces: what each is called, its bots, and the skills it takes from
 * the main one. The main workspace is always there and has the bots of the
 * environment. Agents can read the file, so the others' bots are sealed in it,
 * with keys made of tokens that only Wirebot has.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { type MessengerVariable, messengerVariables } from "../config/env.js";
import { BridgeError } from "../shared/errors.js";
import type { Database } from "../storage/database.js";

export const mainWorkspaceId = "main";

/** Each has ports of its own, by its slot. */
const mostWorkspaces = 50;

export interface StoredWorkspace {
  /** The name of its folder too. */
  readonly id: string;
  readonly name: string;
  /** The skills of the main workspace that this one has too. */
  readonly skills: readonly string[];
  /** Its number, which gives it ports of its own; the main one's is 0. */
  readonly slot: number;
  /**
   * Its bots' variables, sealed with each token of the main one's bots: any of
   * them opens this. Null when it has none, as the main one, whose are the
   * environment's.
   */
  readonly bots: readonly string[] | null;
}

/** The main workspace before anybody names it. */
export const mainWorkspace: StoredWorkspace = {
  id: mainWorkspaceId,
  name: "Main",
  skills: [],
  slot: 0,
  bots: null,
};

/** A workspace's bots as `.env` would name them. */
export type BotVariables = Readonly<Partial<Record<MessengerVariable, string>>>;

const botVariablesSchema = z.partialRecord(
  z.enum(messengerVariables),
  z.string().trim().max(10_000),
);

/** What the web app and the bots change of a workspace; an empty variable is taken away. */
export const workspaceChangesSchema = z.strictObject({
  /** Whatever a Telegram bot may be called. */
  name: z.string().trim().min(1, "Give it a name.").max(64).optional(),
  skills: z.array(z.string().min(1).max(200)).max(500).optional(),
  bots: botVariablesSchema.optional(),
});

export type WorkspaceChanges = z.infer<typeof workspaceChangesSchema>;

export class WorkspaceStore {
  readonly #database: Database;
  readonly #keys: readonly Buffer[];

  /**
   * `secrets` are the tokens of the main workspace's bots, which may have got
   * or lost one since: from here on those of today open the others' bots. Once
   * all are others, the sealed bots are lost.
   */
  public constructor(database: Database, secrets: readonly string[]) {
    this.#database = database;
    this.#keys = secrets.map((secret) =>
      createHmac("sha256", secret).update("wirebot workspaces").digest(),
    );
    database.transaction(() => {
      for (const workspace of this.list()) {
        const bots = this.bots(workspace);
        if (bots !== undefined) this.change({ ...workspace, bots: this.seal(bots) });
      }
    });
  }

  public get isolated(): boolean {
    return this.#database.get("select 1 from isolation where is_on") !== undefined;
  }

  public setIsolated(isolated: boolean): void {
    this.#database.run("update isolation set is_on = $isOn", { isOn: Number(isolated) });
  }

  /** The main one first, then in the order they were made. */
  public list(): readonly StoredWorkspace[] {
    return this.#database.documents(
      "select workspace from workspaces where workspace is not null order by number",
    );
  }

  public get(id: string): StoredWorkspace | undefined {
    return this.list().find((workspace) => workspace.id === id);
  }

  public add(workspace: StoredWorkspace): void {
    if (this.list().length >= mostWorkspaces) {
      throw new BridgeError(`There can be ${mostWorkspaces} workspaces.`, "TOO_MANY_WORKSPACES");
    }
    this.#database.run("insert into workspaces (id, workspace) values ($id, $workspace)", {
      id: workspace.id,
      workspace: JSON.stringify(workspace),
    });
  }

  /** Put a workspace in the place of the one with its id. */
  public change(workspace: StoredWorkspace): void {
    this.#database.run("update workspaces set workspace = $workspace where id = $id", {
      id: workspace.id,
      workspace: JSON.stringify(workspace),
    });
  }

  public remove(id: string): void {
    this.#database.run("update workspaces set workspace = null where id = $id", { id });
  }

  /** Those deleted whose files are still there. */
  public get deleted(): readonly string[] {
    return this.#database
      .all<{ readonly id: string }>("select id from workspaces where workspace is null")
      .map(({ id }) => id);
  }

  /** The files of a deleted workspace are gone too. */
  public forget(id: string): void {
    this.#database.run("delete from workspaces where id = $id and workspace is null", { id });
  }

  /** The variables of a workspace's bots; undefined when they were sealed with other tokens. */
  public bots({ bots }: StoredWorkspace): BotVariables | undefined {
    if (bots === null) return {};
    for (const one of bots) {
      for (const key of this.#keys) {
        const text = opened(one, key);
        if (text !== undefined) return botVariablesSchema.parse(JSON.parse(text));
      }
    }
    return undefined;
  }

  /** The variables of a workspace's bots as it keeps them. */
  public seal(bots: BotVariables): readonly string[] | null {
    if (Object.keys(bots).length === 0) return null;
    return this.#keys.map((key) => sealed(JSON.stringify(bots), key));
  }
}

function sealed(text: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** Undefined when it was sealed with another key. */
function opened(text: string, key: Buffer): string | undefined {
  const bytes = Buffer.from(text, "base64url");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), {
      authTagLength: 16,
    });
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

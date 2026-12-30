/**
 * The workspaces, in workspaces.json: what each is called, its bots, and the
 * skills it takes from the main one. The main workspace is always there and
 * has the bots of the environment. Agents can read the file, so the others'
 * bots are sealed in it, with a key made of a token that only Wirebot has.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { type MessengerVariable, messengerVariables } from "../config/env.js";
import { JsonStore } from "../shared/json-store.js";
import type { Logger } from "../shared/logger.js";

export const mainWorkspaceId = "main";

/** What a workspace may be called: whatever a Telegram bot may. */
const nameSchema = z.string().trim().min(1, "Give it a name.").max(64);

/** The name of its folder too. */
const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u);

const workspaceSchema = z.strictObject({
  id: idSchema,
  name: nameSchema,
  /** The skills of the main workspace that this one has too. */
  skills: z.array(z.string().min(1).max(200)).max(500),
  /** Its bots' variables, sealed; null when it has none, as the main one, whose are the environment's. */
  bots: z.string().nullable(),
});

export type StoredWorkspace = z.infer<typeof workspaceSchema>;

const storedSchema = z
  .strictObject({
    version: z.literal(1),
    /** The kernel keeps each workspace's agents from the others' files. */
    isolated: z.boolean(),
    /** Those deleted whose files are still there. */
    deleted: z.array(idSchema).default([]),
    workspaces: z
      .array(workspaceSchema)
      .max(50)
      .refine(
        (workspaces) => workspaces[0]?.id === mainWorkspaceId,
        "The main workspace comes first.",
      ),
  })
  .refine(({ workspaces, deleted }) => {
    const ids = [...workspaces.map(({ id }) => id), ...deleted];
    return new Set(ids).size === ids.length;
  }, "Each workspace needs its own id, and none of them may be a deleted one's.");

type Stored = z.infer<typeof storedSchema>;

/** The main workspace before anybody names it. */
export const mainWorkspace: StoredWorkspace = {
  id: mainWorkspaceId,
  name: "Main",
  skills: [],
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
  name: nameSchema.optional(),
  skills: workspaceSchema.shape.skills.optional(),
  bots: botVariablesSchema.optional(),
});

export type WorkspaceChanges = z.infer<typeof workspaceChangesSchema>;

export class WorkspaceStore extends JsonStore<Stored> {
  readonly #key: Buffer;

  /** `secret` is a token of the main workspace's bots. Once it is another, the sealed bots are lost. */
  public constructor(path: string, secret: string, logger: Logger) {
    super(
      path,
      storedSchema,
      { version: 1, isolated: false, deleted: [], workspaces: [mainWorkspace] },
      logger,
      "Could not read the workspaces",
      // Written over, the other workspaces' bots would be lost.
      "throw",
    );
    this.#key = createHmac("sha256", secret).update("wirebot workspaces").digest();
  }

  public get isolated(): boolean {
    return this.state.isolated;
  }

  public list(): readonly StoredWorkspace[] {
    return this.state.workspaces;
  }

  public get(id: string): StoredWorkspace | undefined {
    return this.state.workspaces.find((workspace) => workspace.id === id);
  }

  public async setIsolated(isolated: boolean): Promise<void> {
    await this.persist({ ...this.state, isolated });
  }

  /** Put a workspace in the place of the one with its id, or after the others. */
  public async put(workspace: StoredWorkspace): Promise<void> {
    const { workspaces } = this.state;
    const known = workspaces.some(({ id }) => id === workspace.id);
    const next = known
      ? workspaces.map((other) => (other.id === workspace.id ? workspace : other))
      : [...workspaces, workspace];
    await this.persist(storedSchema.parse({ ...this.state, workspaces: next }));
  }

  /** Those deleted whose files are still there. */
  public get deleted(): readonly string[] {
    return this.state.deleted;
  }

  public async remove(id: string): Promise<void> {
    const workspaces = this.state.workspaces.filter((workspace) => workspace.id !== id);
    await this.persist({ ...this.state, workspaces, deleted: [...this.state.deleted, id] });
  }

  /** The files of a deleted workspace are gone too. */
  public async forget(id: string): Promise<void> {
    const deleted = this.state.deleted.filter((other) => other !== id);
    await this.persist({ ...this.state, deleted });
  }

  /** The variables of a workspace's bots; undefined when they were sealed with another token. */
  public bots({ bots }: StoredWorkspace): BotVariables | undefined {
    if (bots === null) return {};
    try {
      const sealed = Buffer.from(bots, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", this.#key, sealed.subarray(0, 12), {
        authTagLength: 16,
      });
      decipher.setAuthTag(sealed.subarray(12, 28));
      const opened = Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
      return botVariablesSchema.parse(JSON.parse(opened.toString("utf8")));
    } catch {
      return undefined;
    }
  }

  /** The variables of a workspace's bots as it keeps them. */
  public seal(bots: BotVariables): string | null {
    if (Object.keys(bots).length === 0) return null;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv, { authTagLength: 16 });
    const sealed = Buffer.concat([cipher.update(JSON.stringify(bots), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
  }
}

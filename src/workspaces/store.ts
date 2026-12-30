/**
 * The workspaces, in workspaces.json: what each is called, its bots, and the
 * skills it takes from the main one. The main workspace is always there and
 * has the bots of the environment. Agents can read the file, so the others'
 * bots are sealed in it, with keys made of tokens that only Wirebot has.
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
  /** Its number, which gives it ports of its own; the main one's is 0. */
  slot: z.number().int().nonnegative(),
  /**
   * Its bots' variables, sealed with each token of the main one's bots: any of
   * them opens this. Null when it has none, as the main one, whose are the
   * environment's.
   */
  bots: z.array(z.string()).min(1).nullable(),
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
  }, "Each workspace needs its own id, and none of them may be a deleted one's.")
  .refine(
    ({ workspaces }) => new Set(workspaces.map(({ slot }) => slot)).size === workspaces.length,
    "Each workspace needs its own slot.",
  );

type Stored = z.infer<typeof storedSchema>;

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
  name: nameSchema.optional(),
  skills: workspaceSchema.shape.skills.optional(),
  bots: botVariablesSchema.optional(),
});

export type WorkspaceChanges = z.infer<typeof workspaceChangesSchema>;

export class WorkspaceStore extends JsonStore<Stored> {
  readonly #keys: readonly Buffer[];

  /** `secrets` are the tokens of the main workspace's bots. Once all are others, the sealed bots are lost. */
  public constructor(path: string, secrets: readonly string[], logger: Logger) {
    super(
      path,
      storedSchema,
      { version: 1, isolated: false, deleted: [], workspaces: [mainWorkspace] },
      logger,
      "Could not read the workspaces",
      // Written over, the other workspaces' bots would be lost.
      "throw",
    );
    this.#keys = secrets.map((secret) =>
      createHmac("sha256", secret).update("wirebot workspaces").digest(),
    );
  }

  /** The main workspace may have got or lost a bot since: from here on those of today open the others'. */
  public override async load(): Promise<void> {
    await super.load();
    if (this.list().every(({ bots }) => bots === null)) return;
    const workspaces = this.list().map((stored) => {
      const bots = this.bots(stored);
      return bots === undefined ? stored : { ...stored, bots: this.seal(bots) };
    });
    await this.persist({ ...this.state, workspaces });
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

  public async add(workspace: StoredWorkspace): Promise<void> {
    await this.replace([...this.state.workspaces, workspace]);
  }

  /** Put a workspace in the place of the one with its id. */
  public async change(workspace: StoredWorkspace): Promise<void> {
    await this.replace(
      this.state.workspaces.map((other) => (other.id === workspace.id ? workspace : other)),
    );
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

  private async replace(workspaces: readonly StoredWorkspace[]): Promise<void> {
    await this.persist(storedSchema.parse({ ...this.state, workspaces }));
  }

  /** The variables of a workspace's bots as it keeps them. */
  public seal(bots: BotVariables): string[] | null {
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

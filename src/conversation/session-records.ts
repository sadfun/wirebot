/**
 * What Wirebot keeps of each session beside the agent: the options it last
 * had and the instructions it was given. An agent forgets some of the
 * options when a session closes (Codex its model, effort and mode), so
 * opening one again gives them back.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { isKnown, type OptionValue } from "../acp/options.js";
import { JsonStore } from "../shared/json-store.js";
import type { Logger } from "../shared/logger.js";
import { type LiveSession, type SessionRef, sessionKey } from "./session.js";

const recordSchema = z.strictObject({
  /** In the order the agent lists them: a model decides which efforts there are. */
  options: z.array(z.tuple([z.string(), z.union([z.string(), z.boolean()])])),
  /** A digest of Wirebot's and the user's instructions the session was given. */
  instructions: z.string().optional(),
  usedAt: z.string(),
});

type SessionRecord = z.infer<typeof recordSchema>;

const storedSchema = z.strictObject({
  version: z.literal(1),
  sessions: z.record(z.string(), recordSchema),
});

type Stored = z.infer<typeof storedSchema>;

/**
 * How many sessions are kept, the latest used; one past that opens as its agent
 * remembers it. More than the tasks kept, whose modes must not widen unseen.
 */
const keptSessions = 1_500;

export class SessionRecords extends JsonStore<Stored> {
  public constructor(path: string, logger: Logger) {
    super(path, storedSchema, { version: 1, sessions: {} }, logger, "Ignoring invalid sessions");
  }

  /** The option values the session last had, the model first. */
  public options(ref: SessionRef): readonly (readonly [string, OptionValue])[] {
    return this.state.sessions[sessionKey(ref)]?.options ?? [];
  }

  /** Whether the session was given these instructions. */
  public hasInstructions(ref: SessionRef, text: string): boolean {
    const given = this.state.sessions[sessionKey(ref)]?.instructions;
    return given === undefined ? text.length === 0 : given === digest(text);
  }

  /** Note the options the session has now. */
  public async noteOptions(session: LiveSession): Promise<void> {
    const options = session.configOptions
      .filter(isKnown)
      .toSorted((left, right) => Number(isModel(right)) - Number(isModel(left)))
      .map((option): [string, OptionValue] => [option.configId, option.currentValue]);
    const before = this.state.sessions[sessionKey(session.ref)];
    // Written once a day when nothing changed, to tell the sessions still in use.
    const today = new Date().toISOString().slice(0, 10);
    if (
      before?.usedAt.startsWith(today) !== true ||
      JSON.stringify(before.options) !== JSON.stringify(options)
    ) {
      await this.note(session, { options });
    }
  }

  public async noteInstructions(session: LiveSession, text: string): Promise<void> {
    await this.note(session, { instructions: digest(text) });
  }

  public async forget(ref: SessionRef): Promise<void> {
    const { [sessionKey(ref)]: forgotten, ...sessions } = this.state.sessions;
    if (forgotten !== undefined) await this.persist({ version: 1, sessions });
  }

  private async note(session: LiveSession, change: Partial<SessionRecord>): Promise<void> {
    const key = sessionKey(session.ref);
    const record: SessionRecord = {
      ...(this.state.sessions[key] ?? { options: [] }),
      ...change,
      usedAt: new Date().toISOString(),
    };
    await this.persist({
      version: 1,
      sessions: latest({ ...this.state.sessions, [key]: record }),
    });
  }
}

function isModel(option: { readonly category?: string | null | undefined }): boolean {
  return option.category === "model";
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function latest(sessions: Stored["sessions"]): Stored["sessions"] {
  const entries = Object.entries(sessions);
  if (entries.length <= keptSessions) return sessions;
  return Object.fromEntries(
    entries
      .toSorted(([, left], [, right]) => right.usedAt.localeCompare(left.usedAt))
      .slice(0, keptSessions),
  );
}

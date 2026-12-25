import { z } from "zod";
import { preAcpAgent, type SessionRef } from "../conversation/session.js";
import { JsonStore } from "../shared/json-store.js";
import type { Logger } from "../shared/logger.js";

const chatSessionSchema = z.strictObject({
  sessionId: z.string().min(1),
  /**
   * How far into the chat's record the session was given what others said;
   * null when nobody noted it, for a session from before Wirebot did.
   */
  seen: z.number().int().nonnegative().nullable(),
});

const conversationSchema = z.strictObject({
  /** The agent the chat talks to. */
  active: z.string().min(1).nullable(),
  /** The chat's session with each agent it has talked to. */
  sessions: z.record(z.string(), chatSessionSchema),
  /** Where in the chat's record the conversation starts: at the last `/new`. */
  start: z.number().int().nonnegative(),
  /** When that was. */
  startedAt: z.string().optional(),
});

type Conversation = z.infer<typeof conversationSchema>;

const sessionSchema = z.object({ agent: z.string().min(1), sessionId: z.string().min(1) });

const conversationsV3Schema = z.object({
  version: z.literal(3),
  conversations: z.record(
    z.string(),
    z.object({
      active: sessionSchema.nullable(),
      /** The sessions it was in before, the latest first. */
      previous: z.array(sessionSchema).default([]),
    }),
  ),
});

/** Before ACP every session was a Codex thread, and Codex's ACP adapter keeps its ids. */
const codexEraSchema = z
  .object({
    version: z.literal(2),
    conversations: z.record(z.string(), z.object({ activeThreadId: z.string().min(1) })),
  })
  .transform((stored) => ({
    conversations: Object.fromEntries(
      Object.entries(stored.conversations).map(([key, { activeThreadId }]) => [
        key,
        { active: { agent: preAcpAgent, sessionId: activeThreadId }, previous: [] },
      ]),
    ),
  }));

const storedSchema = z.union([
  z.strictObject({
    version: z.literal(4),
    conversations: z.record(z.string(), conversationSchema),
  }),
  z.union([conversationsV3Schema, codexEraSchema]).transform((stored) => ({
    version: 4 as const,
    conversations: Object.fromEntries(
      Object.entries(stored.conversations).map(
        ([key, { active, previous }]): [string, Conversation] => [
          key,
          active === null
            ? empty
            : { active: active.agent, sessions: keptBefore(active, previous[0]), start: 0 },
        ],
      ),
    ),
  })),
]);

/** The chat's session, and the one it had with another agent just before: `/new` would have left one of the same agent. */
function keptBefore(active: SessionRef, left: SessionRef | undefined): Conversation["sessions"] {
  return Object.fromEntries(
    [left, active]
      .filter((ref) => ref !== undefined)
      .map(({ agent, sessionId }) => [agent, { sessionId, seen: null }]),
  );
}

type Stored = {
  readonly version: 4;
  readonly conversations: Readonly<Record<string, Conversation>>;
};

const empty: Conversation = { active: null, sessions: {}, start: 0 };

/**
 * Each chat's session with every agent it has talked to, and how much of the
 * chat each was given: a chat that comes back to an agent goes on in its
 * session there, told what was said meanwhile.
 */
export class ConversationStore extends JsonStore<Stored> {
  public constructor(path: string, logger: Logger) {
    super(
      path,
      storedSchema,
      { version: 4, conversations: {} },
      logger,
      "Ignoring invalid conversation state",
    );
  }

  /** The session the chat is in. */
  public active(conversationKey: string): SessionRef | undefined {
    const { active } = this.get(conversationKey);
    return active === null ? undefined : this.session(conversationKey, active);
  }

  /** The chat's session with an agent. */
  public session(conversationKey: string, agent: string): SessionRef | undefined {
    const session = this.get(conversationKey).sessions[agent];
    return session === undefined ? undefined : { agent, sessionId: session.sessionId };
  }

  /** When the chat last started over, in ISO 8601; empty when it never did. */
  public startedAt(conversationKey: string): string {
    return this.get(conversationKey).startedAt ?? "";
  }

  /** How much of the chat the session was given; the conversation's start for one that is not the chat's. */
  public seen(conversationKey: string, ref: SessionRef): number | null {
    const { sessions, start } = this.get(conversationKey);
    const session = sessions[ref.agent];
    return session?.sessionId === ref.sessionId ? session.seen : start;
  }

  /**
   * Make a session the chat's: one it had goes on from what it was given, any
   * other from the start of the conversation. False when it is the chat's already.
   */
  public async switchTo(conversationKey: string, ref: SessionRef): Promise<boolean> {
    const existing = this.get(conversationKey);
    const known = existing.sessions[ref.agent]?.sessionId === ref.sessionId;
    if (existing.active === ref.agent && known) return false;
    await this.put(conversationKey, {
      ...existing,
      active: ref.agent,
      sessions: {
        ...existing.sessions,
        [ref.agent]: { sessionId: ref.sessionId, seen: this.seen(conversationKey, ref) },
      },
    });
    return true;
  }

  /** Start the chat over at `start` in its record, in a new session or in none yet. */
  public async restart(
    conversationKey: string,
    ref: SessionRef | undefined,
    start: number,
    now: Date,
  ): Promise<void> {
    await this.put(conversationKey, {
      active: ref?.agent ?? null,
      sessions: ref === undefined ? {} : { [ref.agent]: { sessionId: ref.sessionId, seen: start } },
      start,
      // To the second, which is as closely as a messenger may time what is said.
      startedAt: new Date(Math.floor(now.getTime() / 1_000) * 1_000).toISOString(),
    });
  }

  /** The session took in the chat up to `seen`. */
  public async markSeen(conversationKey: string, ref: SessionRef, seen: number): Promise<void> {
    const existing = this.get(conversationKey);
    const session = existing.sessions[ref.agent];
    // The chat may have moved on meanwhile, and another message may have brought more.
    if (session?.sessionId !== ref.sessionId || (session.seen ?? -1) >= seen) return;
    await this.put(conversationKey, {
      ...existing,
      sessions: { ...existing.sessions, [ref.agent]: { ...session, seen } },
    });
  }

  /** Let go of a chat that never began. */
  public async forget(conversationKey: string): Promise<void> {
    const { [conversationKey]: _gone, ...conversations } = this.state.conversations;
    await this.persist({ version: 4, conversations });
  }

  private get(conversationKey: string): Conversation {
    return this.state.conversations[conversationKey] ?? empty;
  }

  private async put(conversationKey: string, conversation: Conversation): Promise<void> {
    await this.persist({
      version: 4,
      conversations: { ...this.state.conversations, [conversationKey]: conversation },
    });
  }
}

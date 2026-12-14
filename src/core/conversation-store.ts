import { z } from "zod";
import { preAcpAgent, type SessionRef } from "../conversation/session.js";
import { JsonStore } from "../shared/json-store.js";
import type { Logger } from "../shared/logger.js";

const sessionRefSchema = z.strictObject({
  agent: z.string().min(1),
  sessionId: z.string().min(1),
});

const conversationSchema = z.strictObject({
  active: sessionRefSchema.nullable(),
  previous: z.array(sessionRefSchema).max(10),
});

type Conversation = z.infer<typeof conversationSchema>;

/** Before ACP every session was a Codex thread, and Codex's ACP adapter keeps its ids. */
const codexEraSchema = z
  .object({
    version: z.literal(2),
    conversations: z.record(
      z.string(),
      z.object({
        activeThreadId: z.string().min(1),
        previousThreadIds: z.array(z.string().min(1)).max(10),
      }),
    ),
  })
  .transform((stored) => ({
    version: 3 as const,
    conversations: Object.fromEntries(
      Object.entries(stored.conversations).map(([key, conversation]): [string, Conversation] => [
        key,
        {
          active: { agent: preAcpAgent, sessionId: conversation.activeThreadId },
          previous: conversation.previousThreadIds.map((sessionId) => ({
            agent: preAcpAgent,
            sessionId,
          })),
        },
      ]),
    ),
  }));

const storedSchema = z.union([
  z.strictObject({
    version: z.literal(3),
    conversations: z.record(z.string(), conversationSchema),
  }),
  codexEraSchema,
]);

type Stored = {
  readonly version: 3;
  readonly conversations: Readonly<Record<string, Conversation>>;
};

const historyLimit = 10;
const empty: Conversation = { active: null, previous: [] };

/** Which agent session each chat is in, and the ones it was in before (for /back). */
export class ConversationStore extends JsonStore<Stored> {
  public constructor(path: string, logger: Logger) {
    super(
      path,
      storedSchema,
      { version: 3, conversations: {} },
      logger,
      "Ignoring invalid conversation state",
    );
  }

  public active(conversationKey: string): SessionRef | undefined {
    return this.state.conversations[conversationKey]?.active ?? undefined;
  }

  /** Make `session` the chat's session; the one before it becomes the previous one. */
  public async switchTo(conversationKey: string, session: SessionRef): Promise<boolean> {
    const existing = this.get(conversationKey);
    if (existing.active !== null && sameSession(existing.active, session)) return false;
    await this.put(conversationKey, {
      active: session,
      previous: this.withPrevious(existing, session),
    });
    return true;
  }

  public async back(conversationKey: string): Promise<SessionRef | undefined> {
    const existing = this.get(conversationKey);
    const [previous, ...rest] = existing.previous;
    if (previous === undefined) return undefined;
    await this.put(conversationKey, {
      active: previous,
      previous: existing.active === null ? rest : [existing.active, ...rest].slice(0, historyLimit),
    });
    return previous;
  }

  private get(conversationKey: string): Conversation {
    return this.state.conversations[conversationKey] ?? empty;
  }

  private withPrevious(existing: Conversation, next: SessionRef): SessionRef[] {
    const others = existing.previous.filter((candidate) => !sameSession(candidate, next));
    return (existing.active === null ? others : [existing.active, ...others]).slice(
      0,
      historyLimit,
    );
  }

  private async put(conversationKey: string, conversation: Conversation): Promise<void> {
    await this.persist({
      version: 3,
      conversations: { ...this.state.conversations, [conversationKey]: conversation },
    });
  }
}

function sameSession(left: SessionRef, right: SessionRef): boolean {
  return left.agent === right.agent && left.sessionId === right.sessionId;
}

import type { SessionRef } from "../conversation/session.js";
import type { Database } from "../storage/database.js";

/**
 * Each chat's session with every agent it has talked to, and how much of the
 * chat each was given: a chat that comes back to an agent goes on in its
 * session there, told what was said meanwhile.
 */
export class ConversationStore {
  readonly #database: Database;

  public constructor(database: Database) {
    this.#database = database;
  }

  /** The session the chat is in. */
  public active(chat: string): SessionRef | undefined {
    return this.#database.get<SessionRef>(
      `select agent, session as sessionId from conversations join chat_sessions using (chat)
       where chat = $chat and agent = active`,
      { chat },
    );
  }

  /** The chat's session with an agent. */
  public session(chat: string, agent: string): SessionRef | undefined {
    return this.#database.get<SessionRef>(
      `select agent, session as sessionId from chat_sessions
       where chat = $chat and agent = $agent`,
      { chat, agent },
    );
  }

  /** How much of the chat the session was given; the conversation's start for one that is not the chat's. */
  public seen(chat: string, { agent, sessionId }: SessionRef): number {
    const from = this.#database.get<{ readonly seen: number }>(
      `select coalesce(seen, start) as seen from conversations left join chat_sessions
         on chat_sessions.chat = conversations.chat and agent = $agent and session = $sessionId
       where conversations.chat = $chat`,
      { chat, agent, sessionId },
    );
    return from?.seen ?? 0;
  }

  /**
   * Make a session the chat's: one it had goes on from what it was given, any
   * other from the start of the conversation. False when it is the chat's already.
   */
  public switchTo(chat: string, ref: SessionRef): boolean {
    return this.#database.transaction(() => {
      const active = this.active(chat);
      if (active?.agent === ref.agent && active.sessionId === ref.sessionId) return false;
      const seen = this.seen(chat, ref);
      this.#database.run(
        `insert into conversations values ($chat, $agent, 0)
         on conflict do update set active = $agent`,
        { chat, agent: ref.agent },
      );
      this.keep(chat, ref, seen);
      return true;
    });
  }

  /** Start the chat over at `start` in its record, in a new session or in none yet. */
  public restart(chat: string, ref: SessionRef | undefined, start: number): void {
    this.#database.transaction(() => {
      this.forget(chat);
      this.#database.run("insert into conversations values ($chat, $active, $start)", {
        chat,
        active: ref?.agent ?? null,
        start,
      });
      if (ref !== undefined) this.keep(chat, ref, start);
    });
  }

  /**
   * The session took in the chat up to `seen`. The chat may have moved on
   * meanwhile, and another message may have brought more.
   */
  public markSeen(chat: string, { agent, sessionId }: SessionRef, seen: number): void {
    this.#database.run(
      `update chat_sessions set seen = $seen
       where chat = $chat and agent = $agent and session = $sessionId and seen < $seen`,
      { chat, agent, sessionId, seen },
    );
  }

  /** Let go of a chat that never began. */
  public forget(chat: string): void {
    this.#database.run("delete from conversations where chat = $chat", { chat });
  }

  private keep(chat: string, { agent, sessionId }: SessionRef, seen: number): void {
    this.#database.run(
      "insert or replace into chat_sessions values ($chat, $agent, $sessionId, $seen)",
      {
        chat,
        agent,
        sessionId,
        seen,
      },
    );
  }
}

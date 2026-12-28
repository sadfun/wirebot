/**
 * A session an agent holds open while someone keeps asking it for what it
 * tells only through an open session. Claude's adapter reads the account's
 * quota that way: before its first session it has no quota to tell, and it
 * reads no newer one once its last session closes, which for Wirebot is
 * whenever every chat has been quiet for a while. The session opens on the
 * first ask and ends once nobody has asked for `idleMs`; a dropped connection
 * takes it along.
 */
import type { SessionId } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

export interface HeldSessionAgent {
  open(): Promise<SessionId>;
  end(sessionId: SessionId): Promise<void>;
}

export class HeldSession {
  readonly #agent: HeldSessionAgent;
  readonly #idleMs: number;
  readonly #logger: Logger;
  #held: Promise<SessionId> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  public constructor(agent: HeldSessionAgent, idleMs: number, logger: Logger) {
    this.#agent = agent;
    this.#idleMs = idleMs;
    this.#logger = logger;
  }

  /** Opens the session unless one is held, and keeps it for another `idleMs`. */
  public async hold(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.release(), this.#idleMs);
    this.#timer.unref();

    this.#held ??= this.#agent.open();
    const held = this.#held;
    try {
      await held;
    } catch (error) {
      // The next ask tries again.
      if (this.#held === held) this.#held = undefined;
      throw error;
    }
  }

  /** The connection dropped, and the session with it. */
  public forget(): void {
    clearTimeout(this.#timer);
    this.#held = undefined;
  }

  private async release(): Promise<void> {
    const held = this.#held;
    this.#held = undefined;
    const sessionId = await held?.catch(() => undefined);
    if (sessionId === undefined) return;
    await this.#agent.end(sessionId).catch((error: unknown) => {
      this.#logger.debug("Ending a held session failed", { error: errorMessage(error) });
    });
  }
}

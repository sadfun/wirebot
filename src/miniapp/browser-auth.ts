import { createHash, randomBytes } from "node:crypto";
import type { ScheduleBinding } from "../automations/schedules.js";
import { type ProviderReference, sameReference } from "../core/channel.js";
import { BridgeError } from "../shared/errors.js";

/** Who signed in, in a browser or by Telegram, and their own chat with the bot, where their schedules speak. */
export type AppPrincipal = Omit<ScheduleBinding, "session">;

interface Grant {
  readonly person: AppPrincipal;
  readonly expiresAt: number;
}

export const loginLifetimeMs = 5 * 60 * 1_000;
export const sessionLifetimeMs = 12 * 60 * 60 * 1_000;

/** In-memory, hashed credentials: restarting Wirebot revokes all browser access. */
export class BrowserAuth {
  readonly #links = new Map<string, Grant>();
  readonly #sessions = new Map<string, Grant>();
  readonly #authorize: (owner: ProviderReference) => boolean;
  readonly #now: () => number;

  public constructor(
    authorize: (owner: ProviderReference) => boolean,
    now: () => number = Date.now,
  ) {
    this.#authorize = authorize;
    this.#now = now;
  }

  public issue(person: AppPrincipal): string {
    this.requireOwner(person);
    // Only the latest unused link for this person remains valid.
    for (const [key, grant] of this.#links) {
      if (sameReference(grant.person.owner, person.owner)) this.#links.delete(key);
    }
    return this.grant(this.#links, person, loginLifetimeMs);
  }

  public exchange(link: string): string {
    const person = this.holder(this.#links, link);
    this.#links.delete(digest(link));
    return this.grant(this.#sessions, person, sessionLifetimeMs);
  }

  public authenticate(session: string): AppPrincipal {
    return this.holder(this.#sessions, session);
  }

  public revoke(session: string): void {
    this.#sessions.delete(digest(session));
  }

  /** Refuse whoever is not the owner in their messenger, however they signed in. */
  public requireOwner({ owner }: AppPrincipal): void {
    if (this.#authorize(owner)) return;
    throw new BridgeError("Only Wirebot's owner can open its settings.", "MINIAPP_FORBIDDEN");
  }

  private holder(grants: ReadonlyMap<string, Grant>, token: string): AppPrincipal {
    const grant = grants.get(digest(token));
    if (grant === undefined || grant.expiresAt <= this.#now()) {
      throw new BridgeError(
        "This sign-in has expired or was already used. Request a new link from the bot.",
        "MINIAPP_UNAUTHORIZED",
      );
    }
    this.requireOwner(grant.person);
    return grant.person;
  }

  private grant(grants: Map<string, Grant>, person: AppPrincipal, lifetime: number): string {
    for (const [key, { expiresAt }] of grants) {
      if (expiresAt <= this.#now()) grants.delete(key);
    }
    const token = randomBytes(32).toString("base64url");
    grants.set(digest(token), { person, expiresAt: this.#now() + lifetime });
    return token;
  }
}

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

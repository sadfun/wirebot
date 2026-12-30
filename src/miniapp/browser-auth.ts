import { createHash, randomBytes } from "node:crypto";
import { type ProviderReference, sameReference } from "../core/channel.js";
import { BridgeError } from "../shared/errors.js";

/** Provider-owned identity and destination, shared by both authentication methods. */
export interface AppPrincipal {
  /** The workspace whose bot the person signed in by. */
  readonly workspace: string;
  readonly owner: ProviderReference;
  readonly conversation: ProviderReference;
  readonly deliveryTarget: ProviderReference;
}

interface Grant {
  readonly principal: AppPrincipal;
  readonly expiresAt: number;
}

export const loginLifetimeMs = 5 * 60 * 1_000;
export const sessionLifetimeMs = 12 * 60 * 60 * 1_000;
const capacity = 1_000;

/** Whether a person is an admin of the bots of a workspace. */
type Authorize = (owner: ProviderReference, workspace: string) => boolean | Promise<boolean>;

/** In-memory, hashed credentials: restarting Wirebot revokes all browser access. */
export class BrowserAuth {
  readonly #links = new Map<string, Grant>();
  readonly #sessions = new Map<string, Grant>();
  readonly #authorize: Authorize;
  readonly #now: () => number;

  public constructor(authorize: Authorize, now: () => number = Date.now) {
    this.#authorize = authorize;
    this.#now = now;
  }

  public async issue(principal: AppPrincipal): Promise<string> {
    await this.requireAdmin(principal);
    // Only the latest unused link for this admin remains valid.
    for (const [key, grant] of this.#links) {
      const { owner, workspace } = grant.principal;
      if (workspace === principal.workspace && sameReference(owner, principal.owner)) {
        this.#links.delete(key);
      }
    }
    return this.store(this.#links, principal, loginLifetimeMs);
  }

  public async exchange(token: string): Promise<string> {
    const grant = this.lookup(this.#links, token);
    // Consume synchronously before awaiting authorization to prevent concurrent redemption.
    this.#links.delete(digest(token));
    await this.requireAdmin(grant.principal);
    if (grant.expiresAt <= this.#now()) throw unauthorized();
    return this.store(this.#sessions, grant.principal, sessionLifetimeMs);
  }

  public async authenticate(token: string): Promise<AppPrincipal> {
    const grant = this.lookup(this.#sessions, token);
    await this.requireAdmin(grant.principal);
    // Recheck after async authorization in case of concurrent logout or expiry.
    this.lookup(this.#sessions, token);
    return grant.principal;
  }

  public revoke(token: string): void {
    this.#sessions.delete(digest(token));
  }

  /** Refuse whoever is no admin of the workspace's bots now, however they signed in. */
  public async requireAdmin(principal: AppPrincipal): Promise<void> {
    const { workspace, owner, conversation, deliveryTarget } = principal;
    if (
      owner.resource !== "user" ||
      conversation.resource !== "conversation" ||
      deliveryTarget.resource !== "destination" ||
      owner.provider !== conversation.provider ||
      owner.provider !== deliveryTarget.provider ||
      !(await this.#authorize(owner, workspace))
    ) {
      throw new BridgeError("Browser access is limited to Wirebot admins.", "MINIAPP_FORBIDDEN");
    }
  }

  private lookup(entries: Map<string, Grant>, token: string): Grant {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw unauthorized();
    const key = digest(token);
    const grant = entries.get(key);
    if (grant === undefined || grant.expiresAt <= this.#now()) {
      entries.delete(key);
      throw unauthorized();
    }
    return grant;
  }

  private store(entries: Map<string, Grant>, principal: AppPrincipal, lifetime: number): string {
    for (const [key, grant] of entries) {
      if (grant.expiresAt <= this.#now()) entries.delete(key);
    }
    if (entries.size >= capacity) {
      throw new BridgeError("Too many browser sessions. Try again later.", "MINIAPP_FORBIDDEN");
    }
    const token = randomBytes(32).toString("base64url");
    entries.set(digest(token), {
      principal: structuredClone(principal),
      expiresAt: this.#now() + lifetime,
    });
    return token;
  }
}

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function unauthorized(): BridgeError {
  return new BridgeError(
    "This sign-in has expired or was already used. Request a new link from the bot.",
    "MINIAPP_UNAUTHORIZED",
  );
}

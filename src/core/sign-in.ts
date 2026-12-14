/**
 * Signing agents in and out from a chat, and holding a message until the
 * chat's agent is signed in. The agent says which sign-in methods it has and
 * whether it is signed in; Wirebot relays its sign-in page and, for a method
 * that asks for one, the code the user pastes back. Signing in changes the
 * account everyone shares, so only an admin does it, in a private chat.
 */
import type { AuthStatusResponse } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AcpAgent } from "../acp/agent.js";
import { type LoginPresenter, login, loginError } from "../acp/login.js";
import type { Agents } from "../agents/registry.js";
import { deferred } from "../shared/async.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { InboundMessage, MessageResponder } from "./channel.js";
import { commandText } from "./commands.js";

/** Whether a message may go to its agent: now, never, or once a sign-in it started ends. */
type SignInGate =
  | { readonly state: "ready" }
  | { readonly state: "refused" }
  | { readonly state: "signing-in"; readonly signedIn: Promise<boolean> };

export class SignIn {
  readonly #agents: Agents;
  readonly #logger: Logger;
  /** Sign-ins waiting for a pasted code, by chat and sender. */
  readonly #codes = new Map<string, (code: string) => void>();
  /** The sign-in under way for each agent: one at a time, as the account is shared. */
  readonly #running = new Map<string, Promise<boolean>>();

  public constructor(agents: Agents, logger: Logger) {
    this.#agents = agents;
    this.#logger = logger;
  }

  /** Take a message that answers a sign-in waiting for a code. */
  public takeCode(message: InboundMessage): boolean {
    const key = codeKey(message);
    const resolve = this.#codes.get(key);
    const code = message.text.trim();
    if (resolve === undefined || message.command !== undefined || code.length === 0) return false;
    this.#codes.delete(key);
    resolve(code);
    return true;
  }

  public async gate(agentId: string, message: InboundMessage): Promise<SignInGate> {
    const agent = this.#agents.get(agentId);
    const maySignIn = message.isAdmin && isPrivate(message);
    // Until a sign-in under way has ended, the messages that could start one wait for it, in order.
    const running = this.#running.get(agent.id);
    if (maySignIn && running !== undefined) return { state: "signing-in", signedIn: running };
    const status = await agent.knownAuthStatus().catch(() => undefined);
    // Without a status the message goes through, and the agent's own error shows.
    if (status?.state !== "unauthenticated") return { state: "ready" };
    if (!maySignIn) {
      await message.responder.sendText(
        `${agent.name} isn't signed in yet. A Wirebot admin can sign it in with ${commandText(message.address.channel, "login")} in a private chat with me.`,
      );
      return { state: "refused" };
    }
    const notice = `${agent.name} needs you to sign in first. I'll start on your message once you're in.`;
    return { state: "signing-in", signedIn: this.start(agent, message, notice) };
  }

  /** `/login`: sign an agent in, unless it already is. */
  public async login(agentId: string, message: InboundMessage): Promise<void> {
    const agent = this.#agents.get(agentId);
    const status = await agent.authStatus().catch(() => undefined);
    if (status?.state === "authenticated") {
      await message.responder.sendText(
        `${agent.name} is ${accountSummary(status)}. Send ${commandText(message.address.channel, "logout")} first to switch accounts.`,
      );
      return;
    }
    if (this.#running.has(agent.id)) {
      await message.responder.sendText(
        `A sign-in to ${agent.name} is already waiting; finish that one.`,
      );
      return;
    }
    await this.start(agent, message);
  }

  public async logout(agentId: string, message: InboundMessage): Promise<void> {
    const agent = this.#agents.get(agentId);
    if (this.#running.has(agent.id)) {
      await message.responder.sendText(
        `A sign-in to ${agent.name} is under way; finish that one first.`,
      );
      return;
    }
    await agent.logout();
    await message.responder.sendText(
      `Signed out of ${agent.name}. Send ${commandText(message.address.channel, "login")} to sign in again.`,
    );
  }

  /** A line per agent, for `/status` and `/start`; which account only to an admin in private. */
  public async statusLines(message: InboundMessage): Promise<readonly string[]> {
    const detailed = message.isAdmin && isPrivate(message);
    return await Promise.all(
      this.#agents.list().map(async (agent) => {
        try {
          const status = await agent.authStatus();
          const summary = detailed
            ? accountSummary(status)
            : accountSummary({ state: status.state });
          return `${agent.name}: ${summary}.`;
        } catch (error) {
          return `${agent.name}: unavailable (${errorMessage(error)}).`;
        }
      }),
    );
  }

  /**
   * Join the agent's sign-in under way, or start one with `notice` as its first
   * words; resolves with whether it succeeded.
   */
  private start(agent: AcpAgent, message: InboundMessage, notice?: string): Promise<boolean> {
    let running = this.#running.get(agent.id);
    if (running === undefined) {
      running = this.signIn(agent, message, notice).finally(() => this.#running.delete(agent.id));
      this.#running.set(agent.id, running);
    }
    return running;
  }

  private async signIn(
    agent: AcpAgent,
    message: InboundMessage,
    notice: string | undefined,
  ): Promise<boolean> {
    const responder = message.responder;
    let account: AuthStatusResponse;
    try {
      if (notice !== undefined) await responder.sendText(notice);
      const methods = (await agent.initialize()).authMethods ?? [];
      const chosen =
        methods.length <= 1
          ? methods[0]?.methodId
          : await responder.askChoice(
              `How do you want to sign in to ${agent.name}?`,
              methods.map((option) => ({ id: option.methodId, label: option.name })),
            );
      const method = methods.find((candidate) => candidate.methodId === chosen);
      if (method === undefined) {
        await responder.sendText(
          methods.length === 0
            ? `${agent.name} offers no sign-in that works from a chat.`
            : `No way to sign in was chosen. Send ${commandText(message.address.channel, "login")} to try again.`,
        );
        return false;
      }
      account = await login(agent, method, this.presenter(responder, codeKey(message)));
    } catch (error) {
      this.#logger.warn("Sign-in failed", { agent: agent.id, error: errorMessage(error) });
      await responder
        .sendText(
          `${loginError(error)} Send ${commandText(message.address.channel, "login")} to try again.`,
        )
        .catch(() => undefined);
      return false;
    }
    // Signed in, whether or not the chat hears of it.
    await responder
      .sendText(`✅ ${agent.name} is ${accountSummary(account)}.`)
      .catch((error: unknown) =>
        this.#logger.warn("Sign-in notice not delivered", { error: errorMessage(error) }),
      );
    return true;
  }

  private presenter(responder: MessageResponder, key: string): LoginPresenter {
    return {
      openUrl: async (text, url) => {
        await responder.sendText(text, { button: { label: "Open sign-in", kind: "url", url } });
      },
      pastedCode: async (signal) => {
        if (signal.aborted) return undefined;
        const code = deferred<string | undefined>();
        this.#codes.set(key, code.resolve);
        const abandon = (): void => {
          if (this.#codes.get(key) === code.resolve) this.#codes.delete(key);
          code.resolve(undefined);
        };
        signal.addEventListener("abort", abandon, { once: true });
        try {
          return await code.promise;
        } finally {
          signal.removeEventListener("abort", abandon);
        }
      },
    };
  }
}

export function accountSummary(status: AuthStatusResponse): string {
  switch (status.state) {
    case "authenticated": {
      const account = status.accounts?.find((candidate) => candidate.active !== false);
      return account === undefined ? "signed in" : `signed in (${account.label})`;
    }
    case "unauthenticated":
      return "not signed in";
    case "not_required":
      return "ready, no sign-in needed";
    default:
      return "not sure whether it is signed in";
  }
}

export function isPrivate(message: InboundMessage): boolean {
  return message.address.isPrivate && !message.address.isGuest;
}

function codeKey(message: InboundMessage): string {
  return `${message.address.channel}\0${message.address.key}\0${message.sender.id}`;
}

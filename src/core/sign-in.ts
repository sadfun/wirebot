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

const pasteTimeoutMs = 15 * 60 * 1_000;

export class SignIn {
  readonly #agents: Agents;
  readonly #logger: Logger;
  /** Sign-ins waiting for a pasted code, by chat and sender. */
  readonly #codes = new Map<string, (code: string) => void>();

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
    const status = await agent.knownAuthStatus().catch(() => undefined);
    // Without a status the message goes through, and the agent's own error shows.
    if (status?.state !== "unauthenticated") return { state: "ready" };
    if (!message.isAdmin || !isPrivate(message)) {
      await message.responder.sendText(
        `${agent.name} isn't signed in yet. A Wirebot admin can sign it in with ${commandText(message.address.channel, "login")} in a private chat with me.`,
      );
      return { state: "refused" };
    }
    await message.responder.sendText(
      `${agent.name} needs you to sign in first. I'll start on your message once you're in.`,
    );
    return { state: "signing-in", signedIn: this.start(agent, message) };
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
    await this.start(agent, message);
  }

  public async logout(agentId: string, message: InboundMessage): Promise<void> {
    const agent = this.#agents.get(agentId);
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

  /** Run a sign-in in the chat; resolves with whether it succeeded. */
  private async start(agent: AcpAgent, message: InboundMessage): Promise<boolean> {
    const responder = message.responder;
    try {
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
        await responder.sendText(`${agent.name} offers no sign-in that works from a chat.`);
        return false;
      }
      await login(agent, method, this.presenter(responder, codeKey(message)));
      const status = await agent.authStatus().catch(() => undefined);
      await responder.sendText(
        `✅ ${agent.name} is ${status === undefined ? "signed in" : accountSummary(status)}.`,
      );
      return true;
    } catch (error) {
      this.#logger.warn("Sign-in failed", { agent: agent.id, error: errorMessage(error) });
      await responder
        .sendText(
          `${loginError(error)} Send ${commandText(message.address.channel, "login")} to try again.`,
        )
        .catch(() => undefined);
      return false;
    }
  }

  private presenter(responder: MessageResponder, key: string): LoginPresenter {
    return {
      openUrl: async (text, url) => {
        await responder.sendText(text, { button: { label: "Open sign-in", kind: "url", url } });
      },
      pastedCode: async (signal) => {
        const code = deferred<string | undefined>();
        this.#codes.set(key, code.resolve);
        const abandon = (): void => {
          if (this.#codes.get(key) === code.resolve) this.#codes.delete(key);
          code.resolve(undefined);
        };
        signal.addEventListener("abort", abandon, { once: true });
        const timer = setTimeout(abandon, pasteTimeoutMs);
        try {
          return await code.promise;
        } finally {
          clearTimeout(timer);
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

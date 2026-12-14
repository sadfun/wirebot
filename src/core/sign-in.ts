/**
 * Signing agents in and out from a chat, and holding a message until the
 * chat's agent is signed in. The agent says which sign-in methods it has and
 * whether it is signed in; Wirebot relays its sign-in page and, for a method
 * that asks for one, the code the user pastes back. Signing in changes the
 * account everyone shares, so only an admin does it, in a private chat.
 *
 * A message held for a sign-in is always answered with what it waits for. On
 * a first start, when no agent is signed in, the person picks the agent they
 * sign in to; later, a message to an agent that is not signed in offers its
 * sign-in or a move to an agent that is.
 */
import type { AuthStatusResponse } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AcpAgent } from "../acp/agent.js";
import { type LoginPresenter, login, loginError } from "../acp/login.js";
import type { Agents } from "../agents/registry.js";
import { type AgentSettings, agentField } from "../agents/settings.js";
import type { Conversations } from "../conversation/service.js";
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

/** A sign-in under way, and the chat it asks its questions in. */
interface Running {
  /** Whether the messages it holds may go on. */
  readonly done: Promise<boolean>;
  readonly chat: string;
  readonly title: string | undefined;
}

export interface SignInOptions {
  readonly agents: Agents;
  /** To move a chat to an agent that is signed in. */
  readonly conversations: Conversations;
  /** To make the agent picked on a first start the one new chats use. */
  readonly settings: AgentSettings;
  readonly logger: Logger;
}

export class SignIn {
  readonly #agents: Agents;
  readonly #conversations: Conversations;
  readonly #settings: AgentSettings;
  readonly #logger: Logger;
  /** Sign-ins waiting for a pasted code, by chat and sender. */
  readonly #codes = new Map<string, (code: string) => void>();
  /** The sign-in under way for each agent: one at a time, as the account is shared. */
  readonly #running = new Map<string, Running>();

  public constructor(options: SignInOptions) {
    this.#agents = options.agents;
    this.#conversations = options.conversations;
    this.#settings = options.settings;
    this.#logger = options.logger;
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
    if (maySignIn && running !== undefined) return await this.hold(running, message);
    const status = await agent.knownAuthStatus().catch(() => undefined);
    // Without a status the message goes through, and the agent's own error shows.
    if (status?.state !== "unauthenticated") return { state: "ready" };
    if (!maySignIn) {
      await message.responder.sendText(
        `${agent.name} isn't signed in yet. A Wirebot admin can sign it in with ${commandText(message.address.channel, "login")} in a private chat with me.`,
      );
      return { state: "refused" };
    }
    // Another message may have started one while the status was read.
    const started = this.#running.get(agent.id);
    if (started !== undefined) return await this.hold(started, message);
    return {
      state: "signing-in",
      signedIn: this.track(agent, message, async () => await this.setUp(agent, message)),
    };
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
    return this.track(agent, message, async () => await this.signIn(agent, message, notice));
  }

  /** Join what is under way for the agent, or run `work` as it until it ends. */
  private track(
    agent: AcpAgent,
    message: InboundMessage,
    work: () => Promise<boolean>,
  ): Promise<boolean> {
    const running = this.#running.get(agent.id);
    if (running !== undefined) return running.done;
    const done = work().finally(() => this.#running.delete(agent.id));
    this.#running.set(agent.id, { done, chat: message.address.key, title: message.address.title });
    return done;
  }

  /** Hold a message for the agent's sign-in under way, saying where it waits. */
  private async hold(running: Running, message: InboundMessage): Promise<SignInGate> {
    await message.responder.sendText(waitingText(running, message));
    return { state: "signing-in", signedIn: this.held(running, message) };
  }

  /**
   * A message held for a sign-in: one from another chat, which was promised an
   * answer, hears it if the sign-in does not go through.
   */
  private async held(running: Running, message: InboundMessage): Promise<boolean> {
    const signedIn = await running.done;
    if (!signedIn && running.chat !== message.address.key) {
      await message.responder
        .sendText(
          "That sign-in didn't go through, so this message wasn't sent. Send it again once you're signed in.",
        )
        .catch(() => undefined);
    }
    return signedIn;
  }

  /**
   * A message came for an agent that is not signed in: sign it in, or move
   * the chat to the agent the person picks. Resolves with whether the message
   * may go on, to the chat's agent as it then is.
   */
  private async setUp(agent: AcpAgent, message: InboundMessage): Promise<boolean> {
    const responder = message.responder;
    let picked: AcpAgent | undefined;
    let signedIn: readonly AcpAgent[];
    let everywhere = false;
    try {
      signedIn = await this.signedInAgents();
      picked = await this.pick(agent, signedIn, message);
      if (picked !== undefined && picked !== agent) {
        everywhere = await this.use(picked, agent, message);
      }
    } catch (error) {
      this.#logger.warn("Choosing an agent failed", {
        agent: agent.id,
        error: errorMessage(error),
      });
      await responder.sendText(`Error: ${errorMessage(error)}`).catch(() => undefined);
      return false;
    }
    if (picked === undefined) {
      await responder.sendText("Nothing was chosen. Send your message again when you're ready.");
      return false;
    }
    if (signedIn.includes(picked)) {
      await responder.sendText(
        everywhere
          ? `Switched to ${picked.name}, here and in new chats.`
          : `Switched this chat to ${picked.name}.`,
      );
      return true;
    }
    // Another chat may have started its sign-in meanwhile: this message waits for that one.
    const running = picked === agent ? undefined : this.#running.get(picked.id);
    if (running !== undefined) {
      await responder.sendText(waitingText(running, message));
      return await this.held(running, message);
    }
    // A first start with one agent asks nothing, so it greets here.
    const greeting =
      signedIn.length === 0 && this.#agents.list().length === 1 ? `${introText}\n\n` : "";
    const notice = `${greeting}Let's sign you in to ${picked.name}. I'll start on your message once you're in.`;
    // The agent's own sign-in runs as this; another's is its own, which later messages wait for.
    return picked === agent
      ? await this.signIn(agent, message, notice)
      : await this.start(picked, message, notice);
  }

  /** The agents signed in now; one whose state cannot be read counts as not. */
  private async signedInAgents(): Promise<readonly AcpAgent[]> {
    const agents = this.#agents.list();
    const states = await Promise.all(
      agents.map(async (agent) => (await agent.knownAuthStatus().catch(() => undefined))?.state),
    );
    return agents.filter((_, index) => {
      const state = states[index];
      return state === "authenticated" || state === "not_required";
    });
  }

  /**
   * Which agent the message goes to: on a first start, when none is signed in,
   * the one the person uses; later, the chat's own or one signed in.
   */
  private async pick(
    agent: AcpAgent,
    signedIn: readonly AcpAgent[],
    message: InboundMessage,
  ): Promise<AcpAgent | undefined> {
    const agents = this.#agents.list();
    if (agents.length === 1) return agent;
    const choice =
      signedIn.length === 0
        ? await message.responder.askChoice(
            welcomeText,
            agents.map((option) => ({ id: option.id, label: option.name })),
          )
        : await message.responder.askChoice(
            `${agent.name} isn't signed in, so it can't answer yet.`,
            [
              { id: agent.id, label: `Sign in to ${agent.name}` },
              ...signedIn.map((option) => ({ id: option.id, label: `Use ${option.name}` })),
            ],
          );
    return choice === undefined ? undefined : this.#agents.find(choice);
  }

  /**
   * Move the chat from `from` to `to`; while new chats start on `from`, they
   * start on `to` from now on, as it is the agent the person uses. Resolves
   * with whether new chats moved.
   */
  private async use(to: AcpAgent, from: AcpAgent, message: InboundMessage): Promise<boolean> {
    const everywhere = this.#conversations.defaultAgent() === from.id;
    if (everywhere) await this.#settings.set(agentField, to.id);
    const key = message.address.key;
    if (this.#conversations.current(key)?.agent === from.id) {
      await this.#conversations.chooseModel(
        { conversationKey: key, connector: message.address.channel },
        to.id,
        undefined,
      );
    }
    return everywhere;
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

const introText =
  "👋 Hi, I'm Wirebot, a coding agent on this server. I work through a provider you sign in to, and send back what I do.";
const welcomeText = `${introText}\n\nWhich provider do you use? Sign in to it here, and I'll start on your message once you're in.`;

/** What a message held for a sign-in waits for, and where. */
function waitingText(running: Running, message: InboundMessage): string {
  const where =
    running.chat === message.address.key
      ? "above"
      : running.title === undefined
        ? "in another chat"
        : `in “${running.title}”`;
  return `A sign-in is waiting for you ${where}. Finish it, and I'll answer this message too.`;
}

function codeKey(message: InboundMessage): string {
  return `${message.address.channel}\0${message.address.key}\0${message.sender.id}`;
}

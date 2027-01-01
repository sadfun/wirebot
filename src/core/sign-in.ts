/**
 * Signing agents in and out from a chat, and holding a message until the
 * chat's agent is signed in. The agent says which sign-in methods it has and
 * whether it is signed in; Wirebot relays its sign-in page and, for a method
 * that asks for one, the code the user pastes back. Signing in changes the
 * account everyone shares, so only the owner does it, in a private chat.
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
import type { Access } from "./access.js";
import {
  askChoice,
  type ChoiceOption,
  type InboundMessage,
  type MessageResponder,
} from "./channel.js";
import { commandText } from "./command-text.js";

/**
 * How long a choice on the way to a sign-in stays open. It holds up everyone
 * whose messages wait for the account, so it is not left open for good.
 */
const choiceMs = 10 * 60_000;

/** Whether a message may go to its agent: now, never, or once a sign-in it started ends. */
type SignInGate =
  | { readonly state: "ready" }
  | { readonly state: "refused" }
  | { readonly state: "signing-in"; readonly signedIn: Promise<boolean> };

/** A sign-in under way: it asks its questions of whoever sent `message`, in that chat. */
interface Running {
  readonly agent: AcpAgent;
  readonly message: InboundMessage;
  /** Whether the messages it holds may go on. */
  readonly done: Promise<boolean>;
}

export interface SignInOptions {
  readonly agents: Agents;
  /** To move a chat to an agent that is signed in. */
  readonly conversations: Conversations;
  /** To make the agent picked on a first start the one new chats use. */
  readonly settings: AgentSettings;
  readonly access: Access;
  readonly logger: Logger;
}

export class SignIn {
  readonly #agents: Agents;
  readonly #conversations: Conversations;
  readonly #settings: AgentSettings;
  readonly #access: Access;
  readonly #logger: Logger;
  /** Sign-ins waiting for a pasted code, by chat and sender. */
  readonly #codes = new Map<string, (code: string) => void>();
  /** The sign-in under way for each agent: one at a time, as the account is shared. */
  readonly #running = new Map<string, Running>();

  public constructor(options: SignInOptions) {
    this.#agents = options.agents;
    this.#conversations = options.conversations;
    this.#settings = options.settings;
    this.#access = options.access;
    this.#logger = options.logger;
  }

  /**
   * Take a message that answers a sign-in waiting for a code. A code is one
   * word: whatever else the person writes meanwhile is not for the sign-in.
   */
  public takeCode(message: InboundMessage): boolean {
    const key = codeKey(message);
    const resolve = this.#codes.get(key);
    const code = message.text.trim();
    const isCode =
      /^\S+$/u.test(code) &&
      message.command === undefined &&
      message.syntheticText !== true &&
      message.attachments.length === 0;
    if (resolve === undefined || !isCode) return false;
    this.#codes.delete(key);
    resolve(code);
    return true;
  }

  public async gate(agentId: string, message: InboundMessage): Promise<SignInGate> {
    const agent = this.#agents.get(agentId);
    const maySignIn = this.isOwners(message) && isPrivate(message);
    // Until a sign-in under way has ended, the messages that could start one wait for it, in order.
    const running = this.#running.get(agent.id);
    if (maySignIn && running !== undefined) return await this.hold(running, message);
    const status = await agent.knownAuthStatus().catch(() => undefined);
    // Without a status the message goes through, and the agent's own error shows.
    if (status?.state !== "unauthenticated") return { state: "ready" };
    if (!maySignIn) {
      await message.responder.sendText(
        `${agent.name} isn't signed in yet. Wirebot's owner can sign it in with ${commandText({ ...message.address, isPrivate: true }, `login ${agent.id}`)} in a private chat with me. Send your message again then.`,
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
        `${agent.name} is ${accountSummary(status)}. Send ${commandText(message.address, `logout ${agent.id}`)} first to switch accounts.`,
      );
      return;
    }
    const running = this.#running.get(agent.id);
    if (running !== undefined) {
      await message.responder.sendText(
        isOwn(running, message)
          ? `A sign-in to ${agent.name} is already waiting; finish that one.`
          : `${signingIn(running)} already.`,
      );
      return;
    }
    await this.start(agent, message);
  }

  public async logout(agentId: string, message: InboundMessage): Promise<void> {
    const agent = this.#agents.get(agentId);
    if (this.#running.has(agent.id)) {
      await message.responder.sendText(
        `A sign-in to ${agent.name} is under way. Sign out once it is done.`,
      );
      return;
    }
    await agent.logout();
    await this.#agents.accountChanged(agent.id);
    await message.responder.sendText(
      `Signed out of ${agent.name}. Send ${commandText(message.address, `login ${agent.id}`)} to sign in again.`,
    );
  }

  /** A line per agent, for `/status` and `/start`; which account only to the owner in private. */
  public async statusLines(message: InboundMessage): Promise<readonly string[]> {
    const detailed = this.isOwners(message) && isPrivate(message);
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

  private isOwners({ address, sender }: InboundMessage): boolean {
    return this.#access.isOwner({ provider: address.channel, resource: "user", id: sender.id });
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
    this.#running.set(agent.id, { agent, message, done });
    return done;
  }

  /** Hold a message for the agent's sign-in under way, saying whom and where it waits for. */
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
    if (!signedIn && !isSameChat(running, message)) {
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
        ? await choose(
            message.responder,
            welcomeText,
            agents.map((option) => ({ id: option.id, label: option.name })),
          )
        : await choose(
            message.responder,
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
    if (
      this.#conversations.current(key) !== undefined &&
      this.#conversations.agentOf(key) === from.id
    ) {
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
          : await choose(
              responder,
              `How do you want to sign in to ${agent.name}?`,
              methods.map((option) => ({ id: option.methodId, label: option.name })),
            );
      const method = methods.find((candidate) => candidate.methodId === chosen);
      if (method === undefined) {
        await responder.sendText(
          methods.length === 0
            ? `${agent.name} offers no sign-in that works from a chat.`
            : `No way to sign in was chosen. Send ${commandText(message.address, `login ${agent.id}`)} to try again.`,
        );
        return false;
      }
      account = await login(agent, method, this.presenter(responder, codeKey(message)));
    } catch (error) {
      this.#logger.warn("Sign-in failed", { agent: agent.id, error: errorMessage(error) });
      await responder
        .sendText(
          `${sentence(loginError(error))} Send ${commandText(message.address, `login ${agent.id}`)} to try again.`,
        )
        .catch(() => undefined);
      return false;
    }
    await this.#agents.accountChanged(agent.id);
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
        await responder.sendText(text, { button: { label: "Open sign-in", url } });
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

async function choose(
  responder: MessageResponder,
  prompt: string,
  options: readonly ChoiceOption[],
): Promise<string | undefined> {
  return await askChoice(responder, prompt, options, AbortSignal.timeout(choiceMs));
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
  if (!isOwn(running, message)) {
    return `${signingIn(running)}. I'll answer this message once that is done.`;
  }
  const { title } = running.message.address;
  const where = isSameChat(running, message)
    ? "above"
    : title === undefined
      ? "in another chat"
      : `in “${title}”`;
  return `A sign-in is waiting for you ${where}. Finish it, and I'll answer this message too.`;
}

/** Whether the sign-in is that of the message's sender, who alone can finish it. */
function isOwn(running: Running, message: InboundMessage): boolean {
  return running.message.sender.id === message.sender.id;
}

function isSameChat(running: Running, message: InboundMessage): boolean {
  return running.message.address.key === message.address.key;
}

/** Whose sign-in it is, for everyone else. */
function signingIn({ agent, message }: Running): string {
  return `${message.sender.displayName} is signing in to ${agent.name}`;
}

/** A provider's own words may come without their full stop. */
function sentence(text: string): string {
  return /[.!?]$/u.test(text) ? text : `${text}.`;
}

function codeKey(message: InboundMessage): string {
  return `${message.address.channel}\0${message.address.key}\0${message.sender.id}`;
}

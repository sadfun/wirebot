/**
 * Tasks one agent hands to another, or to itself on another model or effort,
 * as T3 Code's delegated tasks are: each runs as a session of its own with
 * every tool its agent has. When it ends, its last message goes back to the
 * session that handed it over. The person asked that session, and hears from
 * it: the task works hidden, and only its questions (a permission request)
 * reach the chat it came from. When the person wants to follow it, it runs in
 * a chat opened for it instead (a Telegram topic, a Slack or Discord thread),
 * where they see it, answer it and can go on with it. The agents' own
 * subagents are untouched: this is for what they cannot do.
 */
import type { SessionConfigOption } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AcpAgent } from "../acp/agent.js";
import {
  chosenValue,
  findOption,
  isKnown,
  type KnownOption,
  type OptionValue,
  offers,
  selectValues,
} from "../acp/options.js";
import type { Agents } from "../agents/registry.js";
import type { OpenedChat, ProviderReference } from "../core/channel.js";
import type { Chats } from "../core/chats.js";
import { commandText } from "../core/commands.js";
import type { WirebotSettings } from "../core/settings-store.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { compactTruncate, truncate } from "../shared/text.js";
import type { Asking, Invocation } from "./invocation.js";
import { destination, forNobody } from "./messaging.js";
import type { FinishedReply } from "./reply.js";
import type { ChatRequest, Conversations } from "./service.js";
import type { LiveSession, SessionRef } from "./session.js";
import { modelOf } from "./sessions.js";

export interface TaskRequest {
  readonly agent: string;
  readonly task: string;
  readonly title?: string | undefined;
  readonly model?: string | undefined;
  /** Other options by id or category, such as `thought_level`; never the mode. */
  readonly options?: Readonly<Record<string, OptionValue>> | undefined;
  /** Keep it from changing anything, in its agent's read-only mode. */
  readonly readOnly?: boolean | undefined;
  /** The chat to open the task's own chat in, for the person to follow it there; hidden when omitted. */
  readonly startInChat?: string | undefined;
}

export interface DelegationsOptions {
  readonly agents: Agents;
  readonly conversations: Conversations;
  readonly chats: Chats;
  readonly settings: () => WirebotSettings;
  readonly logger: Logger;
}

type TaskState = "working" | "done" | "stopped" | "failed";

interface Task {
  readonly id: string;
  readonly title: string;
  readonly agentName: string;
  readonly model: string | undefined;
  /** The chat opened for it; undefined while it works hidden. */
  readonly opened: OpenedChat | undefined;
  readonly from: {
    readonly ref: SessionRef;
    readonly chat: ChatRequest;
    readonly invocation: Invocation;
  };
  /** Its session while it works. */
  session: LiveSession | undefined;
  readonly startedAt: string;
  state: TaskState;
  lastMessage?: string;
  reason?: string;
  endedAt?: string;
  /** Stopped by the session that handed it over, which needs no word of it. */
  cancelled: boolean;
}

/** A generic bound on tasks running at once, against a task that keeps handing work on. */
const runningLimit = 8;
/** How many ended tasks are kept for `task_status`. */
const keptEnded = 50;
/** How much of a task its chat shows, and how much of its last message goes back. */
const shownTask = 3_000;
const returnedMessage = 20_000;

export class Delegations {
  readonly #options: DelegationsOptions;
  readonly #tasks = new Map<string, Task>();
  /** Tasks on their way to their agent, not yet among `#tasks`. */
  #starting = 0;

  public constructor(options: DelegationsOptions) {
    this.#options = options;
  }

  /** Hand a task over; resolves once its agent has taken it in. */
  public async start(from: LiveSession, request: TaskRequest): Promise<object> {
    const { owner } = from.invocation;
    if (owner === undefined) throw new Error(forNobody);
    // Asked from a session's work, which a restart waits for.
    if (this.#options.conversations.restarting) {
      throw new BridgeError(
        "The agents are restarting. Hand the task over once they are back.",
        "RESTARTING",
      );
    }
    // Counted from now, so that tasks handed over at once cannot pass the bound together.
    const running = [...this.#tasks.values()].filter((task) => task.state === "working").length;
    if (running + this.#starting >= runningLimit) {
      throw new BridgeError(
        `${runningLimit} tasks are running already. Wait for one to end, or cancel one.`,
        "TOO_MANY_TASKS",
      );
    }
    this.#starting += 1;
    try {
      return described(await this.begin(from, owner, request));
    } finally {
      this.#starting -= 1;
    }
  }

  /** A task handed over in the session's chat. */
  public status(from: LiveSession, id: string): object {
    return described(this.task(from, id));
  }

  /** Stop a task's work; a chat opened for it stays, to go on in. */
  public async cancel(from: LiveSession, id: string): Promise<string> {
    const task = this.task(from, id);
    if (task.state !== "working") return `Task ${id} has ended already (${task.state}).`;
    task.cancelled = true;
    await task.session?.cancel();
    return `Stopping task ${id}.`;
  }

  /** The agents a task can go to, and the options it can set for each. */
  public async catalog(): Promise<readonly object[]> {
    return await Promise.all(
      this.#options.agents.list().map(async (agent) => {
        const [status, setup] = await Promise.all([
          agent.knownAuthStatus().catch(() => undefined),
          agent.sessionSetup().catch(() => undefined),
        ]);
        const starting = this.#options.settings().agentOptions[agent.id] ?? {};
        const offered = setup?.configOptions ?? [];
        const options = offered.filter(isKnown).filter((o) => !isMode(o));
        return {
          id: agent.id,
          name: agent.name,
          signed_in: status !== undefined && status.state !== "unauthenticated",
          read_only: this.readOnlyMode(agent, offered) !== undefined,
          options: options.map((option) => ({
            id: option.configId,
            ...(option.category == null ? {} : { category: option.category }),
            name: option.name,
            starts_with: chosenValue(option, starting[option.configId]) ?? option.currentValue,
            values:
              option.type === "boolean"
                ? [true, false]
                : selectValues(option).map((entry) => ({ value: entry.value, name: entry.name })),
          })),
        };
      }),
    );
  }

  private async begin(
    from: LiveSession,
    owner: ProviderReference,
    request: TaskRequest,
  ): Promise<Task> {
    const { responder, asks, deliveryTarget, run } = from.invocation;
    const agent = this.#options.agents.get(request.agent);
    await this.signedIn(agent, from.origin.connector);
    const { options, mode } = await this.optionsFor(agent, request);
    const title = compactTruncate(request.title ?? request.task.split("\n", 1)[0] ?? "", 80);
    const opened =
      request.startInChat === undefined
        ? undefined
        : await this.openChat(from, owner, request.startInChat, `${agent.name}: ${title}`);
    if (opened !== undefined) {
      const to = mode === undefined ? agent.name : `${agent.name} (read-only)`;
      await this.show(
        opened,
        `🤝 ${from.agent.name} handed this to ${to}:\n\n${truncate(request.task, shownTask)}`,
      );
    }
    const { session, reply } = await this.#options.conversations
      .handOver({
        from: from.origin.conversationKey,
        chat:
          opened === undefined
            ? from.origin
            : { conversationKey: opened.key, connector: from.origin.connector },
        own: opened !== undefined,
        agent: agent.id,
        options,
        mode,
        instructions: taskInstructions(from.agent.name, opened !== undefined),
        title,
        task: request.task,
        invocation:
          opened === undefined
            ? {
                asks: asksOf(responder ?? asks, `🤝 ${agent.name}, on “${title}”:`),
                owner,
                deliveryTarget,
              }
            : { responder: opened.responder, owner, deliveryTarget: opened.target },
      })
      .catch(async (error: unknown) => {
        if (opened !== undefined) await this.show(opened, `Error: ${errorMessage(error)}`);
        throw error;
      });
    const task: Task = {
      id: crypto.randomUUID().slice(0, 8),
      title,
      agentName: agent.name,
      model: modelOf(session.configOptions).model,
      opened,
      // The session's answer goes where the message it answers came from.
      from: {
        ref: from.ref,
        chat: from.origin,
        invocation: { responder, asks, owner, deliveryTarget, run },
      },
      session,
      startedAt: new Date().toISOString(),
      state: "working",
      cancelled: false,
    };
    this.#tasks.set(task.id, task);
    void reply.then(
      (finished) => this.ended(task, finished),
      (error: unknown) => this.ended(task, { stopReason: "error", text: "" }, errorMessage(error)),
    );
    return task;
  }

  private task(from: LiveSession, id: string): Task {
    const task = this.#tasks.get(id);
    if (task === undefined || task.from.chat.conversationKey !== from.origin.conversationKey) {
      throw new BridgeError(`There is no task ${id} handed over in this chat.`, "UNKNOWN_TASK");
    }
    return task;
  }

  private async signedIn(agent: AcpAgent, connector: string): Promise<void> {
    const status = await agent.knownAuthStatus();
    if (status.state !== "unauthenticated") return;
    throw new BridgeError(
      `${agent.name} isn't signed in. The person can sign in with ${commandText(connector, `login ${agent.id}`)} in a private chat with the bot.`,
      "NOT_SIGNED_IN",
    );
  }

  /**
   * The options the task sets over the person's for its agent, and the mode
   * it must run in: only ever read-only.
   */
  private async optionsFor(
    agent: AcpAgent,
    request: TaskRequest,
  ): Promise<{ readonly options: Record<string, OptionValue>; readonly mode?: string }> {
    const values: Record<string, OptionValue> = {
      ...request.options,
      ...(request.model === undefined ? {} : { model: request.model }),
    };
    const offered = (await agent.sessionSetup()).configOptions;
    for (const name of Object.keys(values)) {
      const option = findOption(offered, name);
      if (option === undefined) {
        throw new BridgeError(
          `${agent.name} has no option ${name}. The agents tool lists its options.`,
          "UNKNOWN_OPTION",
        );
      }
      if (isMode(option)) {
        throw new BridgeError(
          `A task runs in the person's mode for ${agent.name}; set read_only to keep it from changing anything.`,
          "MODE_NOT_SET",
        );
      }
      const value = values[name];
      if (value !== undefined && !offers(option, value)) {
        const offeredValues =
          option.type === "boolean"
            ? "true, false"
            : selectValues(option)
                .map((entry) => entry.value)
                .join(", ");
        throw new BridgeError(
          `${agent.name} has no ${option.name.toLowerCase()} ${String(value)}. It offers: ${offeredValues}.`,
          "UNKNOWN_VALUE",
        );
      }
    }
    if (request.readOnly !== true) return { options: values };
    const readOnly = this.readOnlyMode(agent, offered);
    if (readOnly === undefined) {
      throw new BridgeError(
        `${agent.name} has no mode here that keeps it from changing anything. Hand the task with read_only to an agent that can take it (the agents tool says which), or to ${agent.name} without it, saying in the task what to leave alone.`,
        "NO_READ_ONLY_MODE",
      );
    }
    return { options: { ...values, [readOnly.configId]: readOnly.value }, mode: readOnly.value };
  }

  /** The agent's mode option and its value that keep a session from changing anything, where it has them. */
  private readOnlyMode(
    agent: AcpAgent,
    offered: readonly SessionConfigOption[],
  ): { readonly configId: string; readonly value: string } | undefined {
    const value = this.#options.agents.readOnlyMode(agent.id);
    const mode = findOption(offered, "mode");
    if (value === undefined || mode === undefined || !offers(mode, value)) return undefined;
    return { configId: mode.configId, value };
  }

  /** Open a chat for a task in the one an id names, for the person who asked to follow it there. */
  private async openChat(
    from: LiveSession,
    owner: ProviderReference,
    id: string,
    title: string,
  ): Promise<OpenedChat> {
    const chat = await destination(this.#options.chats, from, id);
    const where = chat.title ?? chat.id;
    if (chat.channel !== from.origin.connector) {
      throw new BridgeError(
        `${where} is on ${chat.channel}, where Wirebot does not know the person who asked on ${from.origin.connector}. Name a chat on ${from.origin.connector}, or hand the task over without start_in_chat.`,
        "OTHER_MESSENGER",
      );
    }
    const opened = await this.#options.chats.openBeside(chat.id, chat.target, owner, title);
    if (opened !== undefined) return opened;
    throw new BridgeError(
      `Wirebot could not open a topic or a thread in ${where}, so the task did not start. Telegram has them in a group with topics where the bot may manage them, and in the person's private chat once topics are on for the bot in BotFather; Slack and Discord have them in channels, not in direct messages. Tell the person, or hand the task over without start_in_chat.`,
      "NO_ROOM",
    );
  }

  /** Write in the chat opened for a task. */
  private async show(opened: OpenedChat, text: string): Promise<void> {
    await opened.responder.sendText(text).catch((error: unknown) => {
      this.#options.logger.warn("Could not write in a task's chat", { error });
    });
  }

  private ended(task: Task, reply: FinishedReply, failure?: string): void {
    task.state = stateOf(reply.stopReason);
    task.endedAt = new Date().toISOString();
    if (reply.text.length > 0) task.lastMessage = truncate(reply.text, returnedMessage);
    if (task.state === "failed") task.reason = failure ?? `It stopped: ${reply.stopReason}.`;
    task.session = undefined;
    this.forgetEnded();
    // A hidden one is stopped with its chat's work, by the person there: they know, and its agent is not woken for it.
    if (task.cancelled || (task.state === "stopped" && task.opened === undefined)) return;
    void this.report(task);
  }

  /** Tell the session that handed the task over how it ended, or the person, once the chat has moved on. */
  private async report(task: Task): Promise<void> {
    const { ref, chat, invocation } = task.from;
    const told = await this.#options.conversations
      .tell(ref, chat, endedText(task), invocation)
      .catch((error: unknown) => {
        this.#options.logger.warn("Could not tell a session how its task ended", {
          task: task.id,
          error,
        });
        return false;
      });
    if (told) return;
    await invocation.responder?.sendText(endedForPerson(task)).catch((error: unknown) => {
      this.#options.logger.warn("Could not tell how a task ended", { task: task.id, error });
    });
  }

  /** Keep the latest ended tasks, for `task_status`. */
  private forgetEnded(): void {
    const ended = [...this.#tasks.values()].filter((task) => task.state !== "working");
    for (const task of ended.slice(0, Math.max(0, ended.length - keptEnded))) {
      this.#tasks.delete(task.id);
    }
  }
}

function isMode(option: KnownOption): boolean {
  return option.configId === "mode" || option.category === "mode";
}

function stateOf(stopReason: string | undefined): TaskState {
  if (stopReason === "cancelled") return "stopped";
  return stopReason === undefined || stopReason === "end_turn" ? "done" : "failed";
}

function taskInstructions(from: string, shown: boolean): string {
  const seen = shown
    ? "This chat is the task's own: the person sees it, and may write to you here."
    : `The person sees nothing of this session but your permission requests: what you write, link or generate reaches ${from} alone. Leave a file they should get in the workspace, and give its path in your last message.`;
  return `${from} handed you a task: it is this session's first message. Do it yourself (your own subagents are fine), without handing it on with delegate_task. When you end your turn, your last message goes back to ${from}, so end with what you did or found, complete enough to act on. ${seen}`;
}

/** Ask a hidden task's questions in the chat it came from, saying whose they are. */
function asksOf(chat: Asking | undefined, whose: string): Asking | undefined {
  if (chat === undefined) return undefined;
  return {
    askChoice: async (prompt, options, signal) =>
      await chat.askChoice(`${whose}\n\n${prompt}`, options, signal),
    sendText: async (text, options) => await chat.sendText(`${whose}\n\n${text}`, options),
  };
}

function howItEnded(task: Task): string {
  return {
    working: "is still working",
    done: "has finished",
    stopped: "was stopped",
    failed: `failed: ${task.reason ?? "it stopped"}`,
  }[task.state];
}

function endedText(task: Task): string {
  const model = task.model === undefined ? "" : ` (${task.model})`;
  const where =
    task.opened === undefined
      ? "The person has not seen it: they hear of it from you."
      : `It ran in “${task.opened.title}”, where the person can see it and go on with it.`;
  const message =
    task.lastMessage === undefined
      ? "It left no message."
      : `Its last message:\n\n${task.lastMessage}`;
  return `[Wirebot] Task ${task.id}, “${task.title}”, which you handed to ${task.agentName}${model}, ${howItEnded(task)}. ${where}\n\n${message}`;
}

/** How a task ended, for the person: the chat has left the session that handed it over. */
function endedForPerson(task: Task): string {
  const message =
    task.lastMessage === undefined ? "" : `\n\n${truncate(task.lastMessage, shownTask)}`;
  return `🤝 ${task.agentName}'s task “${task.title}” ${howItEnded(task)}.${message}`;
}

function described(task: Task): object {
  return {
    task_id: task.id,
    title: task.title,
    agent: task.agentName,
    ...(task.model === undefined ? {} : { model: task.model }),
    state: task.state,
    ...(task.opened === undefined
      ? {}
      : { chat: { id: task.opened.key, title: task.opened.title } }),
    started_at: task.startedAt,
    ...(task.endedAt === undefined ? {} : { ended_at: task.endedAt }),
    ...(task.reason === undefined ? {} : { reason: task.reason }),
    ...(task.lastMessage === undefined ? {} : { last_message: task.lastMessage }),
  };
}

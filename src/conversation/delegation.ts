/**
 * Tasks one agent hands to another, or to itself on another model or effort,
 * as T3 Code's delegated tasks are: each runs as a session of its own with
 * every tool its agent has, in a chat of its own beside the one it came from
 * where the messenger has room for one (a Telegram topic, a Slack or Discord
 * thread), so the person can follow it, answer it and go on with it there;
 * elsewhere in the chat it came from. When it ends, its last message goes
 * back to the session that handed it over. The agents' own subagents are
 * untouched: this is for what they cannot do.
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
import type { MessageResponder, ProviderReference } from "../core/channel.js";
import type { Chats } from "../core/chats.js";
import { commandText } from "../core/commands.js";
import type { WirebotSettings } from "../core/settings-store.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { compactTruncate, truncate } from "../shared/text.js";
import type { Invocation } from "./invocation.js";
import { forNobody } from "./messaging.js";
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
}

export interface DelegationsOptions {
  readonly agents: Agents;
  readonly conversations: Conversations;
  readonly chats: Chats;
  readonly settings: () => WirebotSettings;
  readonly logger: Logger;
}

type TaskState = "working" | "done" | "stopped" | "failed";

/** Where a task runs: a chat of its own, or the chat it came from. */
interface Place {
  readonly chat: ChatRequest;
  readonly title: string;
  readonly own: boolean;
  readonly responder: MessageResponder | undefined;
  readonly target: ProviderReference | undefined;
}

interface Task {
  readonly id: string;
  readonly title: string;
  readonly agentName: string;
  readonly model: string | undefined;
  readonly place: Place;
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

  /** Stop a task's work; its chat stays, to go on in. */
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
    const { responder, deliveryTarget, run } = from.invocation;
    const agent = this.#options.agents.get(request.agent);
    await this.signedIn(agent, from.origin.connector);
    const { options, mode } = await this.optionsFor(agent, request);
    const title = compactTruncate(request.title ?? request.task.split("\n", 1)[0] ?? "", 80);
    const place = await this.place(from, `${agent.name}: ${title}`);
    const to = mode === undefined ? agent.name : `${agent.name} (read-only)`;
    await this.announce(place, from.agent.name, to, title, request.task);
    const { session, reply } = await this.#options.conversations
      .handOver({
        from: from.origin.conversationKey,
        chat: place.chat,
        own: place.own,
        agent: agent.id,
        options,
        mode,
        instructions: taskInstructions(from.agent.name, place.own),
        title,
        task: request.task,
        invocation: { responder: place.responder, owner, deliveryTarget: place.target },
      })
      .catch(async (error: unknown) => {
        if (place.own) {
          await place.responder?.sendText(`Error: ${errorMessage(error)}`).catch(() => undefined);
        }
        throw error;
      });
    const task: Task = {
      id: crypto.randomUUID().slice(0, 8),
      title,
      agentName: agent.name,
      model: modelOf(session.configOptions).model,
      place,
      // The session's answer goes where the message it answers came from.
      from: {
        ref: from.ref,
        chat: from.origin,
        invocation: { responder, owner, deliveryTarget, run },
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

  /** A chat of its own beside the one the task came from, where there is room; else that chat. */
  private async place(from: LiveSession, title: string): Promise<Place> {
    const { owner, deliveryTarget, responder } = from.invocation;
    const opened =
      owner === undefined || deliveryTarget === undefined
        ? undefined
        : await this.#options.chats.openBeside(
            from.origin.conversationKey,
            deliveryTarget,
            owner,
            title,
          );
    if (opened === undefined) {
      return {
        chat: from.origin,
        title: "this chat",
        own: false,
        responder,
        target: deliveryTarget,
      };
    }
    return {
      chat: { conversationKey: opened.key, connector: from.origin.connector },
      title: opened.title,
      own: true,
      responder: opened.responder,
      target: opened.target,
    };
  }

  /** Show where the task runs what it is: in full in a chat of its own, by name in the chat it came from. */
  private async announce(
    place: Place,
    from: string,
    to: string,
    title: string,
    task: string,
  ): Promise<void> {
    const text = place.own
      ? `🤝 ${from} handed this to ${to}:\n\n${truncate(task, shownTask)}`
      : `🤝 ${from} handed “${title}” to ${to}.`;
    await place.responder?.sendText(text).catch((error: unknown) => {
      this.#options.logger.warn("Could not show a task where it runs", { error });
    });
  }

  private ended(task: Task, reply: FinishedReply, failure?: string): void {
    task.state = stateOf(reply.stopReason);
    task.endedAt = new Date().toISOString();
    if (reply.text.length > 0) task.lastMessage = truncate(reply.text, returnedMessage);
    if (task.state === "failed") task.reason = failure ?? `It stopped: ${reply.stopReason}.`;
    task.session = undefined;
    this.forgetEnded();
    // Stopped in the chat it came from, by the person there: they know, and its agent is not woken for it.
    if (task.cancelled || (task.state === "stopped" && !task.place.own)) return;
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

function taskInstructions(from: string, own: boolean): string {
  return `${from} handed you a task: it is this session's first message. Do it yourself (your own subagents are fine), without handing it on with delegate_task. When you end your turn, your last message goes back to ${from}, so end with what you did or found, complete enough to act on.${own ? " This chat is the task's own: the person sees it, and may write to you here." : ""}`;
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
  const where = task.place.own
    ? `It ran in “${task.place.title}”, where the person can see it and go on with it.`
    : "It ran in this chat.";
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
    chat: task.place.own
      ? { id: task.place.chat.conversationKey, title: task.place.title }
      : "this chat",
    started_at: task.startedAt,
    ...(task.endedAt === undefined ? {} : { ended_at: task.endedAt }),
    ...(task.reason === undefined ? {} : { reason: task.reason }),
    ...(task.lastMessage === undefined ? {} : { last_message: task.lastMessage }),
  };
}

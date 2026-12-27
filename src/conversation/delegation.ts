/**
 * Tasks one agent hands to another, or to itself on another model or effort.
 * A task is a chat like any other, with an ordinary session of its own: only
 * nobody sees it, unless the person wants to follow it in a topic or a thread
 * opened for it. The session that handed it over goes on meanwhile and is sent
 * the task's last message when its work ends. It can write to the task again,
 * and read all of it in the chat's record. The person hears of it from that
 * session; only the task's questions reach them by themselves. The agents' own
 * subagents are untouched: this is for what they cannot do.
 */
import type { SessionConfigOption } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AcpAgent } from "../acp/agent.js";
import { findOption, type OptionValue } from "../acp/options.js";
import type { Agents } from "../agents/registry.js";
import type { RunMessages, RunPlace } from "../automations/answer.js";
import { isAllowed } from "../automations/schedules.js";
import {
  commandText,
  type MessagingChannel,
  type OpenedChat,
  type ProviderReference,
  sameReference,
} from "../core/channel.js";
import type { Chats } from "../core/chats.js";
import type { Asking, Questions } from "../core/questions.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { compactTruncate } from "../shared/text.js";
import { connectorDisplayName } from "./context.js";
import type { Invocation } from "./invocation.js";
import { cutShort, type FinishedReply } from "./reply.js";
import type { ChatRequest, Conversations, RunAnswer } from "./service.js";
import type { LiveSession } from "./session.js";
import { modelOf, type Sessions } from "./sessions.js";
import { usableModes } from "./task-modes.js";
import {
  continued,
  describedAgent,
  describedTask,
  endedForPerson,
  endedText,
  interruptedReason,
  lostReason,
  notTakenText,
  stoppedNote,
  taskFraming,
  toldAgain,
} from "./task-words.js";
import { chatOf, type Task, type Tasks } from "./tasks.js";
import type { Incoming, Transcripts } from "./transcript.js";

/** A guest's mention is work for nobody: it reaches no chat but the one it came from. */
const forNobody = "This work is for nobody, so it hands no task over.";

export interface TaskRequest {
  readonly agent: string;
  readonly task: string;
  readonly title?: string | undefined;
  readonly model?: string | undefined;
  /** The mode it runs in; the person's for its agent, or the widest its giver may allow, when omitted. */
  readonly mode?: string | undefined;
  /** Other options by id or category, such as `thought_level`. */
  readonly options?: Readonly<Record<string, OptionValue>> | undefined;
  /** The chat to open the task's own chat in, for the person to follow it there; hidden when omitted. */
  readonly startInChat?: string | undefined;
}

export interface DelegationsOptions {
  readonly agents: Agents;
  readonly sessions: Sessions;
  readonly conversations: Conversations;
  readonly transcripts: Transcripts;
  readonly tasks: Tasks;
  readonly chats: Chats;
  /** The messengers: whether the owner of a scheduled run's tasks may still use Wirebot. */
  readonly channels: readonly MessagingChannel[];
  readonly questions: Questions;
  /** Where a scheduled run that goes on once a task it handed over ended posts its answer. */
  readonly runMessages: RunMessages;
  /** The person's options for each agent's new sessions. */
  readonly startingOptions: (agent: string) => Readonly<Record<string, OptionValue>>;
  readonly logger: Logger;
}

/** How often a task is taken up again after Wirebot restarted, before it counts as failed. */
const restartLimit = 3;

export class Delegations {
  readonly #options: DelegationsOptions;
  readonly #tasks: Tasks;
  /** What is on its way to each task's agent: until it has it, no reply there is the task's end. */
  readonly #sending = new Map<string, Promise<unknown>>();
  /** The latest reply in the chat of each task whose session goes on with more it was sent. */
  readonly #latest = new Map<string, FinishedReply>();
  /** Let go by start(): what a restart left waits for it. */
  readonly #started = Promise.withResolvers<void>();
  /** Wirebot is shutting down: work that ends now was cut short, and goes on after. */
  #stopping = false;

  public constructor(options: DelegationsOptions) {
    this.#options = options;
    this.#tasks = options.tasks;
    options.sessions.onReply((session, reply, invocation) => {
      void this.replied(session, reply, invocation).catch((error: unknown) => {
        options.logger.error("Could not take in how a task ended", error);
      });
    });
    this.leftByRestart();
  }

  /**
   * Take what a restart left as the list was loaded, before any chat or
   * schedule could change it: tasks that were working, and ends nobody was
   * told of. A working one's restore is on its way to it from now on, so that
   * a reply there, even before start(), waits for what the restore sends it.
   */
  private leftByRestart(): void {
    for (const task of this.#tasks.all()) {
      if (task.state !== "working" && task.reported) continue;
      const restoring = this.#started.promise
        .then(async () => await this.restore(task))
        .catch((error: unknown) => {
          this.#options.logger.error("Could not go on with a task after a restart", error, {
            task: task.id,
          });
        });
      if (task.state === "working") this.onItsWay(task.id, restoring);
    }
  }

  /** Go on with what a restart cut short. */
  public start(): void {
    this.#started.resolve();
  }

  /**
   * What a scheduled run handed over goes on only while the schedule's owner
   * may still use Wirebot, as the runs do; otherwise it is left as it is, for
   * a later start to look at again.
   */
  private async restore(task: Task): Promise<void> {
    const { unattended, owner } = task.from;
    if (unattended && !(await isAllowed(this.#options.channels, owner))) {
      this.#options.logger.warn("Left a schedule's task alone: its owner is not allowed any more", {
        task: task.id,
      });
      return;
    }
    if (task.state === "working") await this.takeUp(task);
    else await this.onGiversWay(task.from.chat, this.report(task, false, true));
  }

  /** Before the agents stop: what they cut short is not the tasks' end. */
  public async stop(): Promise<void> {
    this.#stopping = true;
    const goingOn = this.#tasks.all().filter((task) => task.state === "done" && this.works(task));
    for (const { id } of goingOn) {
      await this.#tasks.change(id, { state: "working", reported: false });
    }
  }

  /** Hand a task over; resolves once its agent has taken it in. */
  public async begin(from: LiveSession, request: TaskRequest): Promise<object> {
    const owner = ownerOf(from);
    return await this.giving(
      from.origin.conversationKey,
      async (signal) => await this.handOver(from, owner, request, signal),
    );
  }

  /** Give a task's agent, or a scheduled run's, work from a chat: a stop of the chat ends that on its way too. */
  private async giving<T>(chat: string, give: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const work = this.#options.conversations.sideWork(chat);
    try {
      return await give(work.signal);
    } finally {
      work.done();
    }
  }

  /** Note what is on its way to a task's agent, with what was before. */
  private onItsWay(id: string, sending: Promise<unknown>): void {
    const all = Promise.allSettled([this.#sending.get(id), sending]).then(() => {
      if (this.#sending.get(id) === all) this.#sending.delete(id);
    });
    this.#sending.set(id, all);
  }

  private async handOver(
    from: LiveSession,
    owner: ProviderReference,
    request: TaskRequest,
    signal: AbortSignal,
  ): Promise<object> {
    const agent = this.#options.agents.get(request.agent);
    await this.signedIn(agent, from);
    const options = await this.optionsFor(from, agent, request);
    const title = compactTruncate(request.title ?? request.task.split("\n", 1)[0] ?? "", 80);
    const opened =
      request.startInChat === undefined
        ? undefined
        : await this.openChat(from, owner, request.startInChat, `${agent.name}: ${title}`);
    const task: Task = {
      id: crypto.randomUUID().slice(0, 8),
      title,
      agent: agent.id,
      ...(opened === undefined ? {} : { opened }),
      from: this.givenBy(from, owner),
      state: "working",
      startedAt: new Date().toISOString(),
      reported: false,
      restarts: 0,
    };
    refuseStopped(signal);
    const begun = this.launch(task, from, request.task, options, signal);
    this.onItsWay(task.id, begun);
    return await this.told(await begun);
  }

  /**
   * Send a task another message: into its work, or to start it again once it
   * has ended. Resolves at once: a task in the middle of something reads it
   * after. From then on the task is that session's, which hears of its end.
   */
  public async followUp(from: LiveSession, id: string, text: string): Promise<object> {
    const owner = ownerOf(from);
    return await this.giving(
      from.origin.conversationKey,
      async (signal) => await this.write(from, owner, this.task(from, id), text, signal),
    );
  }

  private async write(
    from: LiveSession,
    owner: ProviderReference,
    task: Task,
    text: string,
    signal: AbortSignal,
  ): Promise<object> {
    await this.refuseWider(from, task);
    if (task.opened !== undefined) {
      await this.show(task, `🤝 ${from.agent.name} wrote to this task:\n\n${text}`);
    }
    refuseStopped(signal);
    // As the list has it now: it may have ended or been stopped while the above was awaited.
    const now = this.#tasks.find(task.id) ?? task;
    // Words it had not read went with the work they were for, which goes on only while it works.
    const unread = now.state === "working" ? (now.unread ?? []) : [];
    const given: Task = {
      ...now,
      from: this.givenBy(from, owner),
      state: "working",
      unread: [...unread, text],
      reason: undefined,
      reported: false,
      restarts: 0,
    };
    const noted = this.#tasks.change(task.id, given);
    const said: Incoming = { role: "user", name: giverName(from), text };
    // On its way from the moment the task counts as working again.
    this.onItsWay(
      task.id,
      noted.then(async () => {
        // Stopped while the list was written: a stop ends what is on its way only from the
        // sending on. Or shutting down: the next start brings it.
        if (this.#stopping || !this.goesOn(given)) return;
        await this.send(given, said, [text]);
      }),
    );
    await noted;
    return await this.told(given);
  }

  /** A task handed over in the session's chat, with its whole last message once it has ended. */
  public async status(from: LiveSession, id: string): Promise<object> {
    return await this.told(this.task(from, id));
  }

  /** Stop a task's work, and what it handed on; its chat stays, to go on in. */
  public async cancel(from: LiveSession, id: string): Promise<string> {
    const task = this.task(from, id);
    if (!this.works(task)) return `Task ${id} has ended already (${task.state}).`;
    await this.halt(task);
    return `Stopped task ${id}.`;
  }

  /**
   * Stop every task handed over in a chat, with the chat's own work. A chat
   * that starts over leaves all of them behind (`forGood`): what ended ones
   * left running, and ends its agent has not been told of.
   */
  public async stopAll(chat: string, forGood = false): Promise<boolean> {
    const { conversations } = this.#options;
    // The chat's own task, when it only waits for others, has no turn whose stop would end it.
    const own = this.#tasks.at(chat);
    const waits =
      own?.state === "working" && !this.#sending.has(own.id) && !conversations.worksIn(chat);
    const tasks = this.#tasks.all().filter((task) => task.from.chat === chat);
    if (forGood) await Promise.all(tasks.map(async ({ id }) => await this.settled(id)));
    const working = tasks.filter((task) => this.works(task));
    // An ended one may still ask the person something, which would take their next message.
    const hidden = tasks.filter((task) => task.opened === undefined && !working.includes(task));
    const [asked] = await Promise.all([
      Promise.all(
        hidden.map(async (task) =>
          forGood ? await conversations.end(chatOf(task)) : await conversations.stop(chatOf(task)),
        ),
      ),
      ...working.map(async (task) => await this.halt(task)),
      // What those that ended handed on may still tell them of the background it left.
      ...(forGood ? hidden : []).map(async (task) => await this.stopAll(chatOf(task), true)),
    ]);
    // Its agent handed them over and waits for their word, so the next message tells it.
    const handedOver = working.filter((task) => task.from.run === undefined);
    if (handedOver.length > 0 && !forGood) await conversations.note(chat, stoppedNote(handedOver));
    // Not waited for: whoever is told of it may be busy.
    if (waits) void this.ended(own, { state: "stopped", reason: undefined });
    return waits || working.length > 0 || asked.includes(true);
  }

  /** The agents a task can go to from this session, and what it can set for each. */
  public async catalog(from: LiveSession): Promise<readonly object[]> {
    return await Promise.all(
      this.#options.agents.list().map(async (agent) => {
        const [status, setup] = await Promise.all([
          agent.knownAuthStatus().catch(() => undefined),
          agent.sessionSetup().catch(() => undefined),
        ]);
        const offered = setup?.configOptions ?? [];
        return describedAgent({
          id: agent.id,
          name: agent.name,
          signedIn: status !== undefined && status.state !== "unauthenticated",
          offered,
          starting: this.#options.startingOptions(agent.id),
          modes: this.modesFor(from, agent, offered),
        });
      }),
    );
  }

  private async launch(
    task: Task,
    from: LiveSession,
    text: string,
    options: Readonly<Record<string, OptionValue>>,
    signal: AbortSignal,
  ): Promise<Task> {
    const { conversations } = this.#options;
    for (const dropped of await this.#tasks.add(task)) {
      if (dropped.opened === undefined) await conversations.forget(chatOf(dropped));
    }
    try {
      if (task.opened !== undefined) {
        await this.show(task, `🤝 ${from.agent.name} handed this over:\n\n${text}`);
      }
      refuseStopped(signal);
      const session = await conversations.begin({
        chat: requestOf(task),
        agent: task.agent,
        options,
        title: task.title,
        said: { role: "user", name: giverName(from), text },
        context: { "wirebot.task": taskFraming(from.agent.name, task) },
        invocation: this.invocationOf(task),
      });
      const { model } = modelOf(session.configOptions);
      return (await this.#tasks.change(task.id, model === undefined ? {} : { model })) ?? task;
    } catch (error) {
      const shown = error instanceof BridgeError && error.code === "REPORTED";
      if (!shown) await this.show(task, `Error: ${errorMessage(error)}`);
      await this.#tasks.remove(task.id);
      throw error;
    }
  }

  /** Go on with a task a restart cut short. */
  private async takeUp(task: Task): Promise<void> {
    const chat = chatOf(task);
    const session = this.#options.conversations.current(chat);
    const last = await this.#options.transcripts.last(
      chat,
      (entry) => session !== undefined && entry.session === session.sessionId,
    );
    // Stopped meanwhile, or ended by what took it up; or shutting down, and the next start looks
    // at it again. Words written to it meanwhile do not stand in for this: they bring neither the
    // caution nor what it had not read before.
    if (this.#stopping || !this.goesOn(task)) return;
    if (last === undefined) return await this.failed(task, lostReason);
    const { unread = [] } = task;
    // It had ended its turn, to go on when the tasks it handed on end.
    const waits = last.role === "agent" && last.ended === undefined && unread.length === 0;
    if (waits && this.#tasks.unheardFrom(chat).length > 0) return;
    if (task.restarts >= restartLimit) return await this.failed(task, interruptedReason);
    const said: Incoming = { role: "wirebot", text: continued(unread) };
    // On its way like all else sent to it, so that a reply there waits for it. It is a try once
    // its agent has the words: one that a stop or the shutdown cuts short before is none.
    const sending = this.send(task, said, unread, { restarts: task.restarts + 1 });
    this.onItsWay(task.id, sending);
    await sending;
  }

  /**
   * Whether a task goes on as `task`, which the list held, had it: nobody
   * stopped or ended it since, nor set it working again after that. A stop
   * and an end write its `endedAt`, which nothing writes back, and working
   * again its `state`; more words for the same work, or what its agent has
   * read, are no change of its course.
   */
  private goesOn(task: Task): boolean {
    const now = this.#tasks.find(task.id);
    return now?.state === task.state && now.endedAt === task.endedAt;
  }

  /**
   * Send words to a task's session, with those `unread` in them, and note
   * `counted` too once its agent has them. Should they not get there, that
   * is the task's end.
   */
  private async send(
    task: Task,
    said: Incoming,
    unread: readonly string[],
    counted: Partial<Task> = {},
  ): Promise<void> {
    const { conversations } = this.#options;
    try {
      const read = await conversations.tell(requestOf(task), said, this.invocationOf(task));
      // Cut short by the shutdown, they come again after it. Stopped or ended meanwhile, they
      // ended with it: whatever it does now is not theirs to note or to end.
      if ((this.#stopping && !read) || !this.goesOn(task)) return;
      if (!read && !conversations.worksIn(chatOf(task))) {
        // Stopped before there was a reply to end, which would have said so.
        return await this.ended(task, { state: "stopped", reason: undefined });
      }
      const left = this.leftUnread(task, unread);
      await this.#tasks.change(task.id, { ...(read ? counted : {}), unread: left });
    } catch (error) {
      if (this.#stopping || !this.goesOn(task)) return;
      const reason = errorMessage(error);
      // What it was at already goes on, and ends the task.
      if (unread.length > 0 && conversations.worksIn(chatOf(task))) {
        await this.notTaken(task, unread, reason);
      } else await this.failed(task, reason);
    }
  }

  private async notTaken(task: Task, words: readonly string[], reason: string): Promise<void> {
    const unread = this.leftUnread(task, words);
    const now = await this.#tasks.change(task.id, { unread });
    const giver = this.#tasks.at(task.from.chat);
    const text = notTakenText(task, words, reason);
    if (now !== undefined) await this.tellGiver(now, giver, { role: "wirebot", text });
  }

  /** What a task was sent and has not read, but for `read`. */
  private leftUnread(task: Task, read: readonly string[]): string[] | undefined {
    const left = (this.#tasks.find(task.id)?.unread ?? []).filter((text) => !read.includes(text));
    return left.length === 0 ? undefined : left;
  }

  /** A reply ended: a task's, when its chat is one. */
  private async replied(
    session: LiveSession,
    reply: FinishedReply,
    invocation: Invocation,
  ): Promise<void> {
    const chat = session.origin.conversationKey;
    // As the reply found it: should that work end otherwise while the reply waits, as when its
    // agent's process ended before taking words in, it ended once, and this reply does not end it.
    const task = this.#tasks.at(chat);
    // A scheduled run in a task's chat, or another person's turn there, is no work of the task's.
    if (task === undefined || invocation.run !== undefined) return;
    if (invocation.owner === undefined || !sameReference(invocation.owner, task.from.owner)) return;
    const { id } = task;
    // Sent more that it has not read yet, it goes on: its last reply is its end.
    this.#latest.set(id, reply);
    await session.idle();
    while (this.#sending.has(id)) {
      await this.#sending.get(id);
      await this.#options.conversations.idle(chat);
    }
    if (this.#latest.get(id) !== reply) return;
    this.#latest.delete(id);
    const now = this.#tasks.find(id);
    if (now === undefined) return;
    if (now.state === "stopped") {
      await this.#tasks.change(id, { endedAt: reply.at });
      return;
    }
    // Once it has ended, what follows in a chat of its own is between the agent and the person.
    if (now.opened !== undefined && now.state !== "working") return;
    const end = endOf(reply);
    // Cut short by the shutdown, it goes on after it.
    if (this.#stopping && end.state !== "done") return;
    // Words the shutdown kept from it are its work as much as those on their way: the next start
    // brings them.
    if (this.#stopping && (now.unread ?? []).length > 0) return;
    // It has handed on some of its work, and goes on when that ends.
    if (end.state === "done" && this.#tasks.workingFrom(chat).length > 0) return;
    await this.ended(task, end, reply.at, session.runsOn);
  }

  private async failed(task: Task, reason: string): Promise<void> {
    await this.ended(task, { state: "failed", reason });
  }

  /**
   * The work `task` was under way for has ended: note it, and tell the session
   * that handed it over, or do so after the shutdown. That work ends once: when
   * it has ended already, or the task went on to other work, this is no end.
   */
  private async ended(
    task: Task,
    end: Pick<Task, "state" | "reason">,
    endedAt = new Date().toISOString(),
    runsOn = false,
  ): Promise<void> {
    if (!this.goesOn(task)) return;
    const { id } = task;
    const noted = this.#tasks.change(id, { ...end, endedAt, unread: undefined, reported: false });
    const reporting = noted.then(async (now) => {
      if (now !== undefined) await this.report(now, runsOn);
    });
    await this.onGiversWay(this.#tasks.find(id)?.from.chat ?? "", reporting);
  }

  /** A report to a giver that is a task too, which goes on with it, is on its way to that one. */
  private async onGiversWay(chat: string, reporting: Promise<void>): Promise<void> {
    const giver = this.#tasks.at(chat);
    if (giver !== undefined) this.onItsWay(giver.id, reporting);
    await reporting;
  }

  /**
   * Whether a task is under way. A hidden one that has ended may go on by
   * itself, when something it left in the background ends.
   */
  private works(task: Task): boolean {
    if (task.state === "working") return true;
    return task.opened === undefined && this.#options.conversations.worksIn(chatOf(task));
  }

  /** Nobody is to be told how a task ended any more. */
  private async settled(id: string): Promise<void> {
    if (this.#tasks.find(id)?.reported === false) await this.#tasks.change(id, { reported: true });
  }

  /** Stop a task and what it handed on, for whoever knows of it already. */
  private async halt(task: Task): Promise<void> {
    // What it had not read is stopped with it: no later work brings it.
    await this.#tasks.change(task.id, {
      state: "stopped",
      endedAt: new Date().toISOString(),
      unread: undefined,
      reported: true,
    });
    const { conversations } = this.#options;
    const chat = chatOf(task);
    const handedOn = this.#tasks.workingFrom(chat);
    await Promise.all([
      // What a hidden one left in the background would have it go on, with nobody to see it.
      task.opened === undefined ? conversations.end(chat) : conversations.stop(chat),
      ...handedOn.map(async (nested) => await this.halt(nested)),
    ]);
    if (handedOn.length > 0) await conversations.note(chat, stoppedNote(handedOn));
  }

  /**
   * Tell the session that handed the task over how it ended: the chat's, on
   * whatever agent the chat is by now, or the scheduled run's.
   */
  private async report(task: Task, runsOn = false, restored = false): Promise<void> {
    const ended = endedText(task, this.nameOf(task), await this.lastMessage(task), runsOn);
    // Shutting down: the next start tells it. Or since this end it was stopped, went on, or was
    // left behind by a chat that started over.
    if (this.#stopping || !this.goesOn(task) || this.#tasks.find(task.id)?.reported) return;
    const text = restored ? `${ended}\n\n${toldAgain}` : ended;
    const { chat } = task.from;
    const giver = this.#tasks.at(chat);
    try {
      const told = await this.tellGiver(task, giver, { role: "wirebot", text });
      if (!told && this.#stopping) return;
      // Stopped by the person before the agent read it: the next message brings it, unless
      // the chat started over.
      if (!told && this.#tasks.find(task.id)?.reported !== true) {
        await this.#options.conversations.note(chat, text);
      }
    } catch (error) {
      if (this.#stopping) return;
      this.#options.logger.warn("Could not tell a session how its task ended", {
        task: task.id,
        error,
      });
      await this.#options.conversations.note(chat, text);
      if (giver === undefined) await this.tellPerson(task);
      // A task that waited for this one cannot go on: whoever handed that one over hears of it.
      else if (giver.state === "working") await this.failed(giver, errorMessage(error));
    }
    // It may have gone on, or ended again, meanwhile, which is told by itself.
    if (!this.goesOn(task)) return;
    await this.#tasks.change(task.id, { reported: true });
  }

  private async tellGiver(task: Task, giver: Task | undefined, said: Incoming): Promise<boolean> {
    const { from } = task;
    const { conversations } = this.#options;
    const chat: ChatRequest =
      giver === undefined
        ? { conversationKey: from.chat, connector: from.connector }
        : requestOf(giver);
    const { run } = from;
    const continued = run?.apart === true && conversations.holds(from.chat, run);
    if (run === undefined || continued) {
      return await conversations.tell(chat, said, this.invocationIn(task, giver));
    }
    const request = { ...chat, unattended: true };
    const invocation = { owner: from.owner, deliveryTarget: from.target, run };
    // Its turn and the posting of its answer are one work, which a stop of its chat ends.
    return await this.giving(from.chat, async (signal) => {
      const told = await conversations.tellRun(run, request, said, invocation, signal);
      // Stopped by its chat before it read this: a run in a session of the chat's hears of it
      // with the chat's next message. One in another is not reported, and the chat's own
      // session, which did not hand the task over, is not told either.
      if (!told.taken) return !conversations.holds(from.chat, run) && !this.#stopping;
      if (told.answer === undefined || from.target === undefined) return true;
      const place = { runId: run.id, name: run.name, target: from.target, chat: from.chat };
      return await this.posted(place, told.answer, signal);
    });
  }

  /**
   * Post what a scheduled run answered once it was told how a task ended, as
   * its first answer is: one that cannot go tells the chat that the run
   * failed, and never the task's own words. False when the shutdown cut it
   * short, for the next start to tell the run again.
   */
  private async posted(place: RunPlace, answer: RunAnswer, signal: AbortSignal): Promise<boolean> {
    const { runMessages } = this.#options;
    try {
      await runMessages.answer(place, answer, signal);
    } catch (error) {
      if (this.#stopping) return false;
      await runMessages.failed(place, error, signal);
    }
    return true;
  }

  /** Tell the person themselves: the agent they asked cannot. */
  private async tellPerson(task: Task): Promise<void> {
    const { target, owner } = task.from;
    if (target === undefined) return;
    try {
      await this.#options.chats
        .responder(target, owner)
        .sendText(endedForPerson(task, this.nameOf(task), await this.lastMessage(task)));
    } catch (error) {
      this.#options.logger.warn("Could not tell how a task ended", { task: task.id, error });
    }
  }

  /** Whom a task's session works for, and how it reaches them. */
  private invocationOf(task: Task): Invocation {
    const { from, opened } = task;
    if (opened !== undefined) return this.inChat(opened.key, opened.target, from.owner);
    return {
      asks: from.unattended ? undefined : this.asksFor(task),
      owner: from.owner,
      deliveryTarget: from.target,
      personChat: from.personChat,
    };
  }

  /**
   * The same for the chat a task was handed over in, which may be a task's too:
   * its own work until it has ended, and that of the people in its chat after.
   */
  private invocationIn(task: Task, giver: Task | undefined): Invocation {
    const { chat, target, owner } = task.from;
    if (giver !== undefined && (giver.opened === undefined || giver.state === "working")) {
      return this.invocationOf(giver);
    }
    return target === undefined ? { owner } : this.inChat(chat, target, owner);
  }

  /** Work the person sees in a chat, though no message of theirs began it. */
  private inChat(chat: string, target: ProviderReference, owner: ProviderReference): Invocation {
    const responder = this.#options.chats.responder(target, owner);
    return {
      responder,
      asks: this.#options.questions.asking(responder, chat, owner),
      owner,
      deliveryTarget: target,
    };
  }

  /**
   * A hidden task asks in the person's chat, saying whose question it is. What
   * they write there instead of deciding on a permission is for the chat's own
   * agent, not for this one, so it asks for a decision alone.
   */
  private asksFor(task: Task): Asking | undefined {
    const { target, owner, personChat } = task.from;
    if (target === undefined) return undefined;
    const { asks } = this.inChat(personChat, target, owner);
    if (asks === undefined) return undefined;
    const whose = `🤝 ${this.nameOf(task)}, on “${task.title}”:`;
    return {
      ask: async ({ written, ...question }, signal) =>
        await asks.ask(
          {
            ...question,
            prompt: `${whose}\n\n${question.prompt}`,
            ...(written === "answer" ? { written } : {}),
          },
          signal,
        ),
      sendText: async (text, options) => await asks.sendText(`${whose}\n\n${text}`, options),
    };
  }

  private nameOf(task: Task): string {
    return this.#options.agents.find(task.agent)?.name ?? task.agent;
  }

  private async told(task: Task): Promise<object> {
    const last = task.state === "working" ? undefined : await this.lastMessage(task);
    const record = this.#options.transcripts.path(chatOf(task));
    return describedTask(task, this.nameOf(task), last, record);
  }

  /** What the task's agent wrote at the end of its work. */
  private async lastMessage(task: Task): Promise<string | undefined> {
    if (task.endedAt === undefined) return undefined;
    const entry = await this.#options.transcripts.last(
      chatOf(task),
      ({ role, at }) => role === "agent" && at === task.endedAt,
    );
    return entry === undefined || entry.text.length === 0 ? undefined : entry.text;
  }

  private task(from: LiveSession, id: string): Task {
    const task = this.#tasks.find(id);
    if (task === undefined || task.from.chat !== from.origin.conversationKey) {
      throw new BridgeError(`There is no task ${id} handed over in this chat.`, "UNKNOWN_TASK");
    }
    return task;
  }

  /** The chat, the person and the run a session works for, for a task it hands over. */
  private givenBy(from: LiveSession, owner: ProviderReference): Task["from"] {
    const { asks, deliveryTarget, personChat, run } = from.invocation;
    const chat = from.origin.conversationKey;
    return {
      chat,
      connector: from.origin.connector,
      personChat: personChat ?? chat,
      ...(deliveryTarget === undefined ? {} : { target: deliveryTarget }),
      owner,
      ...(run === undefined ? {} : { run: { ...run, ...from.ref } }),
      unattended: asks === undefined,
    };
  }

  /** Refuse to write to a task that may do more than the session that writes. */
  private async refuseWider(from: LiveSession, task: Task): Promise<void> {
    const { agents, conversations } = this.#options;
    const agent = agents.get(conversations.current(chatOf(task))?.agent ?? task.agent);
    const offered = (await conversations.setup(chatOf(task)))?.configOptions ?? [];
    const mode = findOption(offered, "mode")?.currentValue;
    if (this.modesFor(from, agent, offered)?.exceeds(String(mode)) !== true) return;
    throw new BridgeError(
      `Task ${task.id} runs in the mode ${String(mode)}, which allows more than yours. Hand the work over as a new task.`,
      "MODE_TOO_WIDE",
    );
  }

  private async signedIn(agent: AcpAgent, from: LiveSession): Promise<void> {
    const status = await agent.knownAuthStatus();
    if (status.state !== "unauthenticated") return;
    const command = commandText(
      { channel: from.origin.connector, isPrivate: true },
      `login ${agent.id}`,
    );
    throw new BridgeError(
      `${agent.name} isn't signed in. The person can sign in with ${command} in a private chat with the bot.`,
      "NOT_SIGNED_IN",
    );
  }

  /**
   * The options the task sets over the person's for its agent, with the mode it
   * must run in. The model goes first: the others there are depend on it. Its
   * agent judges the values as it takes them.
   */
  private async optionsFor(
    from: LiveSession,
    agent: AcpAgent,
    { model, mode, options = {} }: TaskRequest,
  ): Promise<Record<string, OptionValue>> {
    const { mode: listed, ...others } = options;
    const wanted = mode ?? (listed === undefined ? undefined : String(listed));
    const values = { ...(model === undefined ? {} : { model }), ...others };
    const modes = this.modesFor(from, agent, (await agent.sessionSetup()).configOptions);
    if (modes === undefined) return wanted === undefined ? values : { ...values, mode: wanted };
    const picked = modes.pick(wanted);
    return { ...values, [picked.configId]: picked.value };
  }

  private modesFor(from: LiveSession, agent: AcpAgent, offered: readonly SessionConfigOption[]) {
    const { agents } = this.#options;
    return usableModes({
      giver: {
        name: from.agent.name,
        ranks: agents.modes(from.agent.id),
        options: from.configOptions,
      },
      agent: { name: agent.name, ranks: agents.modes(agent.id), options: offered },
      starting: this.#options.startingOptions(agent.id),
    });
  }

  /** Open a chat for a task beside the one a native id names, for the person who asked to follow it there. */
  private async openChat(
    from: LiveSession,
    owner: ProviderReference,
    id: string,
    title: string,
  ): Promise<OpenedChat> {
    const { connector } = from.origin;
    const chat = this.#options.chats.named(connector, id);
    if (chat === undefined) {
      throw new BridgeError(
        `${id} is no chat id of ${connectorDisplayName(connector)}, so the task did not start. Give one as its API names it: the ids of this chat come with each message.`,
        "UNKNOWN_CHAT",
      );
    }
    const opened = await this.#options.chats.openBeside(chat.key, chat.target, owner, title);
    if (opened !== undefined) return opened;
    throw new BridgeError(
      `Wirebot could not open a topic or a thread in ${id}, so the task did not start. Telegram has them in a group with topics where the bot may manage them, and in the person's private chat once topics are on for the bot in BotFather; Slack and Discord have them in channels, not in direct messages. Tell the person, or hand the task over without start_in_chat.`,
      "NO_ROOM",
    );
  }

  /** Write in the chat opened for a task. */
  private async show(task: Task, text: string): Promise<void> {
    const { opened, from } = task;
    if (opened === undefined) return;
    try {
      await this.#options.chats.responder(opened.target, from.owner).sendText(text);
    } catch (error) {
      this.#options.logger.warn("Could not write in a task's chat", { error });
    }
  }
}

/** Who writes to a task, as its chat's record names them. */
function giverName(from: LiveSession): string {
  return `${from.agent.name}, who handed you this task`;
}

/** Whom a session works for, which a task it hands over is for too. */
function ownerOf(from: LiveSession): ProviderReference {
  const { owner } = from.invocation;
  if (owner === undefined) throw new Error(forNobody);
  return owner;
}

function refuseStopped(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw new BridgeError("The task was stopped before it began.", "INTERRUPTED");
}

function requestOf(task: Task): ChatRequest {
  return {
    conversationKey: chatOf(task),
    connector: task.from.connector,
    ...(task.opened === undefined && task.from.unattended ? { unattended: true } : {}),
  };
}

function endOf(reply: FinishedReply): Pick<Task, "state" | "reason"> {
  switch (reply.ended) {
    case undefined:
      return { state: "done", reason: undefined };
    case "stopped":
      return { state: "stopped", reason: undefined };
    default:
      return { state: "failed", reason: cutShort(reply) };
  }
}

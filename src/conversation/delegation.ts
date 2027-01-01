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
import { type OpenedChat, type ProviderReference, sameReference } from "../core/channel.js";
import type { Chats } from "../core/chats.js";
import { commandText } from "../core/command-text.js";
import type { Asking, Questions } from "../core/questions.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { compactTruncate } from "../shared/text.js";
import type { Atomic } from "../storage/database.js";
import { connectorDisplayName } from "./context.js";
import type { Invocation } from "./invocation.js";
import { cutShort, type Ending, type FinishedReply } from "./reply.js";
import type { ChatRequest, Conversations, OnRecord, RunAnswer } from "./service.js";
import type { LiveSession } from "./session.js";
import { modelOf, type Sessions } from "./sessions.js";
import { usableModes } from "./task-modes.js";
import {
  describedAgent,
  describedTask,
  describedWork,
  endedForPerson,
  endedText,
  notTakenText,
  stoppedNote,
  taskFraming,
} from "./task-words.js";
import { chatOf, type Task, type Tasks } from "./tasks.js";
import type { Incoming, Transcripts } from "./transcript.js";
import {
  goOnText,
  restartLimit,
  type Turn,
  type Turns,
  turnOf,
  type WaitingTurn,
} from "./turns.js";

/** A guest's mention is work for nobody: it reaches no chat but the one it came from. */
const forNobody = "This work is for nobody, so it hands no task over.";
/** Why a task failed that a restart left with nothing to go on with. */
const cutByRestart = "Wirebot restarted before it was done.";
/** How many ended tasks a list shows. */
const listedEnded = 10;

export interface TaskRequest {
  readonly agent: string;
  readonly task: string;
  readonly title?: string | undefined;
  readonly model?: string | undefined;
  /** The mode it runs in; the person's for its agent, or the widest its giver may allow, when omitted. */
  readonly mode?: string | undefined;
  /** It may change no file; so it is for whoever may change none itself. */
  readonly readOnly?: boolean | undefined;
  /** Other options by id or category, such as `thought_level`. */
  readonly options?: Readonly<Record<string, OptionValue>> | undefined;
  /** The chat to open the task's own chat in, for the person to follow it there; hidden when omitted. */
  readonly startInChat?: string | undefined;
}

/** Where a session works, for whom, and for which scheduled run. */
type Address = Pick<Task["from"], "chat" | "connector" | "target" | "owner" | "run">;

export interface DelegationsOptions {
  readonly storage: Atomic;
  readonly agents: Agents;
  readonly sessions: Sessions;
  readonly conversations: Conversations;
  readonly transcripts: Transcripts;
  readonly tasks: Tasks;
  readonly turns: Turns;
  readonly chats: Chats;
  /** Whether a person whose work a restart cut short is still let in to its chat; asked until it is known. */
  readonly mayGoOn: (person: ProviderReference, target: ProviderReference) => Promise<boolean>;
  readonly questions: Questions;
  /** Where a scheduled run that goes on once a task it handed over ended posts its answer. */
  readonly runMessages: RunMessages;
  /** The person's options for each agent's new sessions. */
  readonly startingOptions: (agent: string) => Readonly<Record<string, OptionValue>>;
  readonly logger: Logger;
}

export class Delegations {
  readonly #options: DelegationsOptions;
  readonly #tasks: Tasks;
  /** What is on its way to each task's agent: until it has it, no reply there is the task's end. */
  readonly #sending = new Map<string, Promise<unknown>>();
  /** The latest reply in the chat of each task whose session goes on with more it was sent. */
  readonly #latest = new Map<string, FinishedReply>();
  /** The tasks that were not settled as Wirebot started: no restart has cut short what began since. */
  readonly #before: readonly Task[];
  /** Wirebot is shutting down: what ends now was cut short, which the next start tells. */
  #stopping = false;

  public constructor(options: DelegationsOptions) {
    this.#options = options;
    this.#tasks = options.tasks;
    options.sessions.onReply((session, reply, invocation) => {
      void this.replied(session, reply, invocation).catch((error: unknown) => {
        options.logger.error("Could not take in how a task ended", error);
      });
    });
    this.#before = this.#tasks.unsettled();
  }

  /**
   * Go on after a restart in a messenger's chats: with the turns it cut short,
   * a chat's or a task's, and with telling whoever handed them over of the
   * tasks that had ended.
   */
  public start(connector: string, turns: readonly WaitingTurn[]): void {
    const { turns: onRecord } = this.#options;
    const tasks = this.#before.filter(
      (task) => task.from.connector === connector && this.goesOn(task),
    );
    const untold = tasks.filter((task) => task.state !== "working");
    const goingOn = new Set([
      ...turns.map((turn) => this.taskOf(turn)?.id),
      ...untold.map(({ from }) => this.#tasks.at(from.chat)?.id),
    ]);
    const left = tasks.filter((task) => {
      const chat = chatOf(task);
      const isWaiting = goingOn.has(task.id) || this.#tasks.workingFrom(chat).length > 0;
      // Its giver may have sent it more since.
      const hasMore =
        this.#sending.has(task.id) || onRecord.has(turnOf(task.from.owner, chat, task.agent));
      return task.state === "working" && !isWaiting && !hasMore;
    });
    for (const turn of turns) this.inBackground(this.goOn(turn));
    for (const task of untold) this.inBackground(this.tellAfterRestart(task));
    for (const task of left) this.inBackground(this.settle(task));
  }

  private inBackground(work: Promise<void>): void {
    work.catch((error: unknown) => {
      this.#options.logger.error("Could not see to a task or a turn", error);
    });
  }

  /** The task under way whose work a turn is: a scheduled run or another person may work in its chat too. */
  private taskOf(turn: Turn): Task | undefined {
    const task = this.#tasks.at(turn.chat);
    if (turn.run !== undefined || !isFor(task, turn.owner)) return undefined;
    return task.state === "working" ? task : undefined;
  }

  /** Send a turn that the restart cut short on, in the session it was in, while its owner may use Wirebot. */
  private async goOn(turn: WaitingTurn): Promise<void> {
    const { turns, mayGoOn, storage, logger } = this.#options;
    const isAllowed = await mayGoOn(turn.owner, turn.target);
    // Stopped while that was asked.
    if (!turns.take(turn)) return;
    const said: Incoming = { role: "wirebot", text: goOnText(turn) };
    const task = this.taskOf(turn);
    if (!isAllowed || turn.restarts >= restartLimit) {
      logger.warn("Left a turn alone that a restart cut short", { chat: turn.chat, isAllowed });
      const failed = storage.transaction(() => {
        turns.giveUp(turn);
        return task && this.leave(task, { state: "failed", reason: cutByRestart });
      });
      if (failed !== undefined) await this.tellAfterRestart(failed);
      return;
    }
    if (task !== undefined) {
      this.onItsWay(task.id, this.send(task, said, turn));
      return;
    }
    try {
      await this.tellAt(turn, this.#tasks.at(turn.chat), said, { goesOn: turn });
    } catch (error) {
      if (this.#stopping) return;
      turns.giveUp(turn);
      if (error instanceof BridgeError && error.code === "REPORTED") return;
      const responder = this.#options.chats.responder(turn.target, turn.owner);
      await responder.sendText(`Wirebot restarted and could not go on: ${errorMessage(error)}`);
    }
  }

  /**
   * A task had nothing under way to go on with: its last answer was its end,
   * unless a stop had cut that short, or its agent had not begun.
   */
  private async settle(task: Task): Promise<void> {
    const answer = this.#options.transcripts.answers(chatOf(task), task.startedAt).at(-1);
    const ended =
      answer === undefined || answer.ended === "stopped"
        ? this.leave(task, { state: "failed", reason: cutByRestart })
        : this.leave(task, { ...endOf(answer), endedAt: answer.at });
    if (ended !== undefined) await this.tellAfterRestart(ended);
  }

  private leave(task: Task, end: Pick<Task, "state" | "reason" | "endedAt">): Task | undefined {
    return this.#tasks.change(task.id, { endedAt: new Date().toISOString(), ...end });
  }

  /** Its giver goes on with it only while its owner may use Wirebot; a later start looks again. */
  private async tellAfterRestart(task: Task): Promise<void> {
    const { owner, chat, target } = task.from;
    if (target !== undefined && (await this.#options.mayGoOn(owner, target))) {
      await this.onGiversWay(chat, this.report(task));
      return;
    }
    this.#options.logger.warn("Left a task alone: its owner is not allowed any more", {
      task: task.id,
    });
  }

  /** Before the agents stop: what they cut short is not the tasks' end, and goes on after. */
  public async stop(): Promise<void> {
    this.#stopping = true;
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
    const { agents } = this.#options;
    await this.signedIn(agents.get(request.agent), from);
    const agent = this.takes(request.agent, from, request.readOnly);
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
    };
    refuseStopped(signal);
    const begun = this.launch(task, from, request.task, options, signal);
    this.onItsWay(task.id, begun);
    return this.told(await begun);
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
    this.#options.conversations.requireSession(chatOf(task));
    await this.refuseWider(from, task);
    if (task.opened !== undefined) {
      await this.show(task, `🤝 ${from.agent.name} wrote to this task:\n\n${text}`);
    }
    refuseStopped(signal);
    const said: Incoming = { role: "user", name: giverName(from), text };
    // As the list has it now: it may have ended or been stopped while the above was awaited.
    const now = this.#tasks.find(task.id) ?? task;
    const given: Task = {
      ...now,
      ...(now.state === "working" ? {} : { startedAt: new Date().toISOString() }),
      from: this.givenBy(from, owner),
      state: "working",
      reason: undefined,
      reported: false,
    };
    const { conversations, storage } = this.#options;
    const turn = storage.transaction(() => {
      this.#tasks.change(task.id, given);
      return conversations.waiting(requestOf(given), said, this.invocationOf(given));
    });
    this.onItsWay(task.id, this.send(given, said, turn));
    return this.told(given);
  }

  /** A task handed over in the session's chat: how far it is, or its whole last message once it has ended. */
  public status(from: LiveSession, id: string): object {
    const task = this.task(from, id);
    return { ...this.told(task), record: this.#options.transcripts.file(chatOf(task)) };
  }

  /** The tasks handed over in the session's chat: all that work, then the latest that have ended. */
  public list(from: LiveSession): object {
    const all = this.#tasks.from(from.origin.conversationKey);
    const working = all.filter((task) => task.state === "working");
    const ended = all
      .filter((task) => task.state !== "working")
      .toSorted((left, right) => (right.endedAt ?? "").localeCompare(left.endedAt ?? ""));
    return {
      tasks: [...working, ...ended.slice(0, listedEnded)].map((task) => ({
        ...this.described(task),
        ...this.lastStep(task),
      })),
      ...(ended.length > listedEnded ? { ended_before: ended.length - listedEnded } : {}),
    };
  }

  /** Whether a task handed over in a chat works. */
  public worksFor(chat: string): boolean {
    return this.#tasks.from(chat).some((task) => this.works(task));
  }

  /** Stop a task's work, and what it handed on; its chat stays, to go on in. */
  public async cancel(from: LiveSession, id: string): Promise<string> {
    const task = this.task(from, id);
    if (!this.works(task)) return `Task ${id} has ended already (${task.state}).`;
    await this.halt([task]);
    return `Stopped task ${id}.`;
  }

  /**
   * Stop every task handed over in a chat, with the chat's own work, and the
   * task that the chat itself is. A chat that starts over leaves all of them
   * behind (`forGood`).
   */
  public async stopAll(chat: string, forGood = false): Promise<boolean> {
    const own = this.#tasks.at(chat);
    const isWorking = own?.state === "working";
    const end = { state: "stopped", endedAt: new Date().toISOString(), reported: false } as const;
    const stopped = await this.halt(this.under(chat), () => {
      if (isWorking) this.#tasks.change(own.id, end);
      this.letGo(chat, forGood);
    });
    // Not waited for: whoever is told of it may be busy.
    if (isWorking) {
      this.inBackground(this.onGiversWay(own.from.chat, this.report({ ...own, ...end })));
    }
    return isWorking || stopped;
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
          modes: this.modesFor(from, this.takes(agent.id, from), offered),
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
    this.#tasks.add(task);
    let session: LiveSession;
    try {
      if (task.opened !== undefined) {
        await this.show(task, `🤝 ${from.agent.name} handed this over:\n\n${text}`);
      }
      refuseStopped(signal);
      session = await conversations.begin({
        chat: requestOf(task),
        agent: task.agent,
        options,
        title: task.title,
        said: { role: "user", name: giverName(from), text },
        context: { "wirebot.task": taskFraming(from.agent.name, task) },
        invocation: this.invocationOf(task),
      });
    } catch (error) {
      this.#tasks.remove(task.id);
      const shown = error instanceof BridgeError && error.code === "REPORTED";
      if (!shown) await this.show(task, `Error: ${errorMessage(error)}`);
      throw error;
    }
    const { model } = modelOf(session.configOptions);
    // It is under way, whatever becomes of this.
    this.inBackground((async () => void this.#tasks.change(task.id, { model }))());
    return { ...(this.#tasks.find(task.id) ?? task), model };
  }

  /**
   * Whether a task goes on as `task`, which the list held, had it: nobody
   * stopped or ended it since, nor set it working again after that. An end
   * writes its `endedAt`, which nothing writes back, and working again its
   * `state`; more words for the same work are no change of its course, and
   * neither is the reply that a stop cut short, which comes after it.
   */
  private goesOn(task: Task): boolean {
    const now = this.#tasks.find(task.id);
    if (now?.state !== task.state) return false;
    return task.state === "stopped" || now.endedAt === task.endedAt;
  }

  /** Send a task's session words, those of a turn (`goesOn`) that is on record. Should they not get there, that is the task's end. */
  private async send(task: Task, said: Incoming, goesOn?: WaitingTurn): Promise<void> {
    const { conversations, turns } = this.#options;
    try {
      const invocation = this.invocationOf(task);
      const read = await conversations.tell(requestOf(task), said, invocation, { goesOn });
      // Stopped or ended meanwhile, they ended with it: whatever it does now is not theirs to end.
      if (read || this.#stopping || !this.goesOn(task)) return;
      // Stopped before there was a reply to end, which would have said so.
      if (!conversations.worksIn(chatOf(task))) {
        await this.ended(task, { state: "stopped", reason: undefined });
      }
    } catch (error) {
      if (this.#stopping || !this.goesOn(task)) return;
      const reason = errorMessage(error);
      if (goesOn !== undefined) turns.giveUp(goesOn);
      // What it was at already goes on, and ends the task.
      if (conversations.worksIn(chatOf(task))) await this.notTaken(task, said.text, reason);
      else await this.failed(task, reason);
    }
  }

  private async notTaken(task: Task, words: string, reason: string): Promise<void> {
    const giver = this.#tasks.at(task.from.chat);
    const text = notTakenText(task, words, reason);
    await this.tellAt(task.from, giver, { role: "wirebot", text });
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
    if (invocation.run !== undefined || !isFor(task, invocation.owner)) return;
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
    // The next start takes it from there: its turn, or this reply, is on record.
    if (this.#stopping) return;
    const now = this.#tasks.find(id);
    if (now === undefined) return;
    if (now.state === "stopped") {
      this.#tasks.change(id, { endedAt: reply.at });
      return;
    }
    // Once it has ended, what follows in a chat of its own is between the agent and the person.
    if (now.opened !== undefined && now.state !== "working") return;
    const end = endOf(reply);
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
    const now = this.#tasks.change(task.id, { ...end, endedAt, reported: false });
    if (now !== undefined) await this.onGiversWay(now.from.chat, this.report(now, runsOn));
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

  /**
   * Stop tasks and all under them, for whoever knows of it already; false when
   * there was nothing to stop. All of it is stopped at once, with what `kept`
   * writes: no restart goes on with a part.
   */
  private async halt(tasks: readonly Task[], kept?: () => void): Promise<boolean> {
    const { conversations, storage, turns } = this.#options;
    const all = tasks.flatMap((task) => this.withHandedOn(task));
    const working = all.filter((task) => this.works(task));
    const endedAt = new Date().toISOString();
    let asked: readonly boolean[] = [];
    try {
      storage.transaction(() => {
        kept?.();
        for (const task of all) this.letGo(chatOf(task));
        for (const task of working) {
          this.#tasks.change(task.id, { state: "stopped", endedAt, reported: true });
          turns.endIn(chatOf(task));
        }
      });
    } finally {
      // Their agents too when that could not be kept, as on a full disk.
      asked = await Promise.all(
        all.map(async (task) => {
          const chat = chatOf(task);
          // What waits for a hidden one would have it go on, with nobody to see it.
          return task.opened === undefined
            ? await conversations.end(chat)
            : await conversations.stop(chat);
        }),
      );
    }
    return working.length > 0 || asked.includes(true);
  }

  /** What was handed over in a chat and is not over: a hidden one that has ended may run on, or ask the person something. */
  private under(chat: string): readonly Task[] {
    return this.#tasks
      .from(chat)
      .filter((task) => task.state === "working" || task.opened === undefined);
  }

  private withHandedOn(task: Task): readonly Task[] {
    return [task, ...this.under(chatOf(task)).flatMap((nested) => this.withHandedOn(nested))];
  }

  /**
   * Nothing handed over in a chat has it go on from now on, also after a
   * restart: the next message tells its agent, unless the chat starts over
   * (`forGood`). A scheduled run that is stopped does not hear of it.
   */
  private letGo(chat: string, forGood = false): void {
    const handedOver = this.#tasks.from(chat).filter((task) => !task.reported || this.works(task));
    for (const { id } of handedOver) this.#tasks.change(id, { reported: true });
    const named = forGood ? [] : handedOver.filter(({ from }) => from.run === undefined);
    if (named.length > 0) this.#options.conversations.note(chat, stoppedNote(named));
  }

  /**
   * Tell the session that handed the task over how it ended: the chat's, on
   * whatever agent the chat is by now, or the scheduled run's.
   */
  private async report(task: Task, runsOn = false): Promise<void> {
    const text = endedText(task, this.nameOf(task), this.lastMessage(task), runsOn);
    let isOnRecord = false;
    /** Whether its giver was stopped, which settled this too. */
    const isSettled = (): boolean => !isOnRecord && this.#tasks.find(task.id)?.reported === true;
    // Shutting down: the next start tells it. Or since this end it was stopped, or went on.
    if (this.#stopping || !this.goesOn(task) || isSettled()) return;
    const { chat } = task.from;
    const giver = this.#tasks.at(chat);
    const { conversations, storage } = this.#options;
    // On its way it is a part of the giver's turn, which a restart goes on with and a stop ends.
    const reported = (): void => {
      // It may have gone on, or ended again, meanwhile, which is told by itself.
      if (this.goesOn(task)) this.#tasks.change(task.id, { reported: true });
    };
    const kept = (): boolean => {
      if (isSettled()) return false;
      reported();
      isOnRecord = true;
      return true;
    };
    /** For the giver's next message to bring. */
    const noted = (): void =>
      storage.transaction(() => {
        conversations.note(chat, text);
        reported();
      });
    try {
      // A hidden one would go on with nobody to see it.
      const isOver =
        giver?.opened === undefined && (giver?.state === "stopped" || giver?.state === "failed");
      const said: Incoming = { role: "wirebot", text };
      const told = !isOver && (await this.tellAt(task.from, giver, said, { kept }));
      if (this.#stopping || isSettled()) return;
      // Stopped by the person before the agent read it: the next message brings it, unless
      // the chat started over.
      if (told || conversations.startsOver(chat)) reported();
      else noted();
    } catch (error) {
      if (this.#stopping || isSettled()) return;
      this.#options.logger.warn("Could not tell a session how its task ended", {
        task: task.id,
        error,
      });
      noted();
      if (giver === undefined) await this.tellPerson(task);
      // A task that waited for this one cannot go on: whoever handed that one over hears of it.
      else if (giver.state === "working") await this.failed(giver, errorMessage(error));
    }
  }

  /**
   * Send words to the session that works in a chat, a person's, a task's
   * (`task`) or a scheduled run's, whose answer to them is posted. False when a
   * stop came before it took them in.
   */
  private async tellAt(
    at: Address,
    task: Task | undefined,
    said: Incoming,
    onRecord: OnRecord = {},
  ): Promise<boolean> {
    const { conversations } = this.#options;
    const chat: ChatRequest =
      task === undefined ? { conversationKey: at.chat, connector: at.connector } : requestOf(task);
    const { run } = at;
    // The person has gone on in the run's session since. A turn of the run's own still ends as one.
    const isContinued = run?.apart === true && conversations.holds(at.chat, run);
    const ownTurn = onRecord.goesOn?.key;
    if (run === undefined || (isContinued && ownTurn === undefined)) {
      return await conversations.tell(chat, said, this.invocationAt(at, task), onRecord);
    }
    const request = { ...chat, unattended: true };
    // Not the run's own turn, whose answer may still be on its way to the chat.
    const turn = ownTurn ?? crypto.randomUUID();
    const invocation = { owner: at.owner, deliveryTarget: at.target, run, turn };
    // Its turn and the posting of its answer are one work, which a stop of its chat ends.
    return await this.giving(at.chat, async (signal) => {
      const told = await conversations.tellRun(run, request, said, invocation, signal, onRecord);
      // Stopped by its chat before it read this: a run in a session of the chat's hears of it
      // with the chat's next message. One in another is not reported, and the chat's own
      // session, which did not hand the task over, is not told either.
      if (!told.taken) return !conversations.holds(at.chat, run);
      if (told.answer !== undefined && at.target !== undefined) {
        const place = { runId: run.id, name: run.name, target: at.target, chat: at.chat };
        await this.posted(place, told.answer, signal, turn);
      }
      return true;
    });
  }

  /**
   * Post what a scheduled run answered once it was told how a task ended, or
   * went on after a restart, as its first answer is: one that cannot go tells
   * the chat that the run failed. Cut short by the shutdown, it goes on after.
   */
  private async posted(
    place: RunPlace,
    answer: RunAnswer,
    signal: AbortSignal,
    turn: string,
  ): Promise<void> {
    const { runMessages, turns, storage } = this.#options;
    const kept = await runMessages.answer(place, answer, signal).catch(async (error: unknown) => {
      if (!this.#stopping) await runMessages.failed(place, error, signal);
      return undefined;
    });
    if (kept === undefined && this.#stopping) return;
    storage.transaction(() => {
      kept?.();
      turns.end(turn);
    });
  }

  /** Tell the person themselves: the agent they asked cannot. */
  private async tellPerson(task: Task): Promise<void> {
    const { target, owner } = task.from;
    if (target === undefined) return;
    try {
      await this.#options.chats
        .responder(target, owner)
        .sendText(endedForPerson(task, this.nameOf(task), this.lastMessage(task)));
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
   * The same for any chat, which may be a task's: its own work until it has
   * ended, and that of the people in its chat after, or of another of them.
   */
  private invocationAt({ chat, target, owner }: Address, task: Task | undefined): Invocation {
    if (isFor(task, owner) && (task.opened === undefined || task.state === "working")) {
      return this.invocationOf(task);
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

  private described(task: Task): object {
    return describedTask(task, this.nameOf(task), this.#options.agents.isReadOnly(task.agent));
  }

  private told(task: Task): object {
    const chat = chatOf(task);
    if (task.state !== "working") {
      const last = this.lastMessage(task);
      return { ...this.described(task), ...(last && { last_message: last }) };
    }
    const waitsForTasks = this.#tasks.workingFrom(chat).length > 0;
    const work = this.#options.conversations.workUnderWay(chat);
    return { ...this.described(task), ...describedWork(work, waitsForTasks) };
  }

  private lastStep(task: Task): object {
    const work = this.#options.conversations.workUnderWay(chatOf(task));
    const at = task.state === "working" ? work?.latest.at(-1)?.at : undefined;
    return at === undefined ? {} : { last_step_at: at };
  }

  /** What the task's agent wrote at the end of its work. */
  private lastMessage(task: Task): string | undefined {
    const { endedAt } = task;
    if (endedAt === undefined) return undefined;
    const [answer] = this.#options.transcripts.answers(chatOf(task), endedAt);
    return answer?.at === endedAt && answer.text.length > 0 ? answer.text : undefined;
  }

  private task(from: LiveSession, id: string): Task {
    const task = this.#tasks.find(id);
    if (task === undefined || task.from.chat !== from.origin.conversationKey) {
      throw new BridgeError(
        `There is no task ${id} handed over in this chat. task_status without an id lists those there are.`,
        "UNKNOWN_TASK",
      );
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
      `${agent.name} isn't signed in. Wirebot's owner can sign it in with ${command} in a private chat with the bot.`,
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

  /** The provider's agent that takes a task: the read-only one when that is asked for, or its giver is so itself. */
  private takes(provider: string, from: LiveSession, readOnly = false): AcpAgent {
    const { agents } = this.#options;
    return agents.get(agents.variant(provider, readOnly || agents.isReadOnly(from.agent.id)));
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
      starting: this.#options.startingOptions(agents.providerOf(agent.id)),
      offersReadOnly: agents.offersReadOnly,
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

/** Whether a chat is a task's and the person the one it works for, not another in its chat. */
function isFor(task: Task | undefined, person: ProviderReference | undefined): task is Task {
  return task !== undefined && person !== undefined && sameReference(person, task.from.owner);
}

function requestOf(task: Task): ChatRequest {
  return {
    conversationKey: chatOf(task),
    connector: task.from.connector,
    ...(task.opened === undefined && task.from.unattended ? { unattended: true } : {}),
  };
}

function endOf(reply: Ending): Pick<Task, "state" | "reason"> {
  switch (reply.ended) {
    case undefined:
      return { state: "done", reason: undefined };
    case "stopped":
      return { state: "stopped", reason: undefined };
    default:
      return { state: "failed", reason: cutShort(reply) };
  }
}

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
import type { RunMessages } from "../automations/answer.js";
import { type OpenedChat, type ProviderReference, sameReference } from "../core/channel.js";
import type { Chats } from "../core/chats.js";
import { commandText } from "../core/command-text.js";
import type { Asking, Questions } from "../core/questions.js";
import { KeyedSerialQueue } from "../shared/async.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { compactTruncate } from "../shared/text.js";
import type { Atomic } from "../storage/database.js";
import { connectorDisplayName } from "./context.js";
import type { TaskRequest } from "./delegation-tools.js";
import { filesSent } from "./history.js";
import type { Invocation } from "./invocation.js";
import { cutShort, type Ending } from "./reply.js";
import {
  type ChatRequest,
  type Conversations,
  type OnRecord,
  type RunAnswer,
  runStopped,
  stoppedBefore,
  type TurnEnd,
} from "./service.js";
import type { LiveSession } from "./session.js";
import { modelOf } from "./sessions.js";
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
  cutByRestart,
  goOnText,
  type RunSession,
  restartLimit,
  type Turn,
  type Turns,
  type WaitingTurn,
} from "./turns.js";

/** How many ended tasks a list shows. */
const listedEnded = 10;

/** What a person is told of a turn of theirs that restarts have cut short too often. */
const leftAlone =
  "Restarts of Wirebot keep cutting this short, so it no longer goes on by itself. Write again to go on.";

/** Where a session works, for whom, and for which scheduled run. */
type Address = Pick<Task["from"], "chat" | "connector" | "owner" | "run">;

export interface DelegationsOptions {
  readonly storage: Atomic;
  readonly agents: Agents;
  readonly conversations: Conversations;
  readonly transcripts: Transcripts;
  readonly tasks: Tasks;
  readonly turns: Turns;
  readonly chats: Chats;
  /** Whether a person whose work a restart cut short is still let in to its chat; asked until it is known. */
  readonly mayGoOn: (person: ProviderReference, chat: string) => Promise<boolean>;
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
  /** The chats with something to go on with after a restart, one thing at a time. */
  readonly #afterRestart = new KeyedSerialQueue();

  public constructor(options: DelegationsOptions) {
    this.#options = options;
    this.#tasks = options.tasks;
    options.conversations.onTurnEnd = (session, end, invocation) =>
      this.turnEnded(session, end, invocation);
    // Up to 0.7.0-beta6 a task was on record before its agent had begun, which a restart could cut short.
    for (const task of this.#tasks.working()) {
      if (!this.goesOn(task)) this.end(task, { state: "failed", reason: cutByRestart });
    }
  }

  /**
   * Go on after a restart in a messenger's chats: with the turns it cut short,
   * a chat's or a task's, and with telling whoever handed them over of the
   * tasks that had ended.
   */
  public start(connector: string): void {
    for (const turn of this.#options.turns.cutShort) {
      if (turn.connector !== connector) continue;
      this.inOrder(turn, async (isAllowed) => await this.goOn(turn, isAllowed));
    }
    for (const task of this.#tasks.untold()) {
      if (task.from.connector === connector) this.tellAfterRestart(task);
    }
  }

  /**
   * What a restart left in a chat goes on in the order it came, and the chat
   * hears of its tasks after that, however long the messenger takes to say
   * whether one's owner is let in. So does each scheduled run, once its own work
   * is done, and no chat waits for a run.
   */
  private inOrder(
    { chat, owner, run }: Pick<Address, "chat" | "owner" | "run">,
    goOn: (isAllowed: boolean) => Promise<void>,
  ): void {
    this.inBackground(async () => {
      // In an object: the next would wait for the whole of it otherwise, not for its place in the chat.
      const { going } = await this.#afterRestart.run(run?.id ?? chat, async () => {
        const isAllowed = await this.#options.mayGoOn(owner, this.#tasks.personChat(chat));
        const going = goOn(isAllowed);
        if (run !== undefined) await going;
        return { going };
      });
      await going;
    });
  }

  /** Begun once what is being written is kept. */
  private inBackground(work: () => Promise<void>): void {
    void Promise.resolve()
      .then(work)
      .catch((error: unknown) => {
        this.#options.logger.error("Could not see to a task or a turn", error);
      });
  }

  /** The task under way whose work a turn is: a scheduled run or another person may work in its chat too. */
  private taskOf({ chat, owner, run }: Turn): Task | undefined {
    const task = this.#tasks.at(chat);
    if (run !== undefined || !isFor(task, owner)) return undefined;
    return task.state === "working" ? task : undefined;
  }

  /** Send a turn that the restart cut short on, in the session it was in, while its owner may use Wirebot. */
  private async goOn(turn: WaitingTurn, isAllowed: boolean): Promise<void> {
    const { turns, chats, logger } = this.#options;
    const { chat, owner, run } = turn;
    if (!isAllowed || turn.restarts >= restartLimit) {
      logger.warn("Left a turn alone that a restart cut short", { chat, isAllowed });
      await this.leave(turn, isAllowed);
      return;
    }
    if (run !== undefined) {
      await this.goOnRun(turn, run);
      return;
    }
    // Stopped while that was asked.
    if (!turns.take(turn)) return;
    const said: Incoming = { role: "wirebot", text: goOnText(turn) };
    const task = this.taskOf(turn);
    if (task !== undefined) {
      await this.send(task, said, turn);
      return;
    }
    try {
      await this.tellAt(turn, this.#tasks.at(chat), said, { goesOn: turn });
    } catch (error) {
      if (this.isStopping) return;
      turns.giveUp(turn);
      if (error instanceof BridgeError && error.code === "REPORTED") return;
      const responder = chats.responder(this.#tasks.personChat(chat), owner);
      await responder.sendText(`Wirebot restarted and could not go on: ${errorMessage(error)}`);
    }
  }

  /** A turn that the restart cut short does not go on: whatever it was of has failed. Its owner is told while still let in. */
  private async leave(turn: WaitingTurn, isAllowed: boolean): Promise<void> {
    const { turns, runMessages, storage, chats } = this.#options;
    const { chat, connector, owner, run, key } = turn;
    if (run !== undefined) {
      await runMessages.giveUp({ run, chat, connector }, key);
      return;
    }
    const task = this.taskOf(turn);
    storage.transaction(() => {
      turns.giveUp(turn);
      if (task !== undefined) this.end(task, { state: "failed", reason: cutByRestart });
    });
    if (task !== undefined) this.tellAfterRestart(task);
    else if (isAllowed) {
      await chats.responder(this.#tasks.personChat(chat), owner).sendText(leftAlone);
    }
  }

  /** A scheduled run's turn goes on in its session, also where the person has gone on there since, and ends as any of a run's. */
  private async goOnRun(turn: WaitingTurn, run: RunSession): Promise<void> {
    const { conversations, runMessages, turns } = this.#options;
    const { chat, connector, owner, key } = turn;
    await this.giving(chat, async (signal) => {
      const going = async (): Promise<RunAnswer> => {
        // Stopped while its owner was asked for, or while it waits for a place.
        const isTaken = turns.take(turn) && (await conversations.runPlaces.take(signal));
        if (!isTaken) throw runStopped();
        try {
          const { answer } = await conversations.tellRun(run, {
            chat: { conversationKey: chat, connector },
            said: { role: "wirebot", text: goOnText(turn) },
            invocation: { owner, run, turn: key },
            signal,
            goesOn: turn,
          });
          // Also one that was stopped before it went on.
          if (answer === undefined) throw runStopped();
          return answer;
        } finally {
          conversations.runPlaces.release();
        }
      };
      await runMessages.finish({ run, chat, connector }, key, signal, going());
    });
  }

  /** Its giver goes on with it only while its owner may use Wirebot; a later start looks again. */
  private tellAfterRestart(task: Task): void {
    const { logger } = this.#options;
    this.inOrder(task.from, async (isAllowed) => {
      if (isAllowed) await this.report(task);
      else logger.warn("Left a task alone: its owner is not allowed any more", { task: task.id });
    });
  }

  /** Wirebot is shutting down: what ends now was cut short, which the next start tells. */
  private get isStopping(): boolean {
    return this.#options.conversations.isStopping;
  }

  /** Hand a task over; resolves once it is on its way to its agent. */
  public async begin(from: LiveSession, request: TaskRequest): Promise<object> {
    const given = givenBy(from);
    return await this.giving(
      given.chat,
      async (signal) => await this.handOver(from, given, request, signal),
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

  private async handOver(
    from: LiveSession,
    given: Task["from"],
    request: TaskRequest,
    signal: AbortSignal,
  ): Promise<object> {
    const { agents } = this.#options;
    await this.signedIn(agents.get(request.agent), from);
    const agent = this.takes(request.agent, from, request.read_only);
    const options = await this.optionsFor(from, agent, request);
    const title = compactTruncate(request.title ?? request.task.split("\n", 1)[0] ?? "", 80);
    const opened =
      request.start_in_chat === undefined
        ? undefined
        : await this.openChat(given, request.start_in_chat, `${agent.name}: ${title}`);
    const task: Task = {
      id: crypto.randomUUID().slice(0, 8),
      title,
      agent: agent.id,
      ...(opened === undefined ? {} : { opened }),
      from: given,
      state: "working",
      startedAt: new Date().toISOString(),
      reported: false,
    };
    if (signal.aborted) throw stoppedBefore();
    try {
      await this.show(task, `🤝 ${from.agent.name} handed this over:\n\n${request.task}`);
      await this.#options.conversations.begin({
        chat: requestOf(task),
        agent: agent.id,
        options,
        title,
        said: { role: "user", name: giverName(from), text: request.task },
        context: { "wirebot.task": taskFraming(from.agent.name, task) },
        invocation: this.invocationOf(task),
        signal,
        // From here on it has a turn, or waits for tasks it handed on, for as long as it works.
        begun: (session) => this.#tasks.add({ ...task, ...modelOf(session.configOptions) }),
      });
    } catch (error) {
      await this.show(task, `Error: ${errorMessage(error)}`);
      throw error;
    }
    return this.told(this.#tasks.find(task.id) ?? task);
  }

  /**
   * Send a task another message: into its work, or to start it again once it
   * has ended. Resolves at once: a task in the middle of something reads it
   * after. From then on the task is that session's, which hears of its end.
   */
  public async followUp(from: LiveSession, id: string, text: string): Promise<object> {
    const given = givenBy(from);
    return await this.giving(
      given.chat,
      async (signal) => await this.write(from, given, this.task(from, id), text, signal),
    );
  }

  private async write(
    from: LiveSession,
    given: Task["from"],
    task: Task,
    text: string,
    signal: AbortSignal,
  ): Promise<object> {
    this.#options.conversations.requireAgent(chatOf(task));
    await this.refuseWider(from, task);
    await this.show(task, `🤝 ${from.agent.name} wrote to this task:\n\n${text}`);
    if (signal.aborted) throw stoppedBefore();
    const said: Incoming = { role: "user", name: giverName(from), text };
    // As the list has it now: it may have ended or been stopped while the above was awaited.
    const now = this.#tasks.find(task.id) ?? task;
    const resumed: Task = {
      ...now,
      ...(now.state === "working" ? {} : { startedAt: new Date().toISOString() }),
      from: given,
      state: "working",
      reason: undefined,
      reported: false,
    };
    const { conversations, storage } = this.#options;
    const turn = storage.transaction(() => {
      this.#tasks.change(task.id, resumed);
      return conversations.waiting(requestOf(resumed), said, this.invocationOf(resumed));
    });
    this.inBackground(async () => await this.send(resumed, said, turn));
    return this.told(resumed);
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
    if (isWorking) this.inBackground(async () => await this.report(own));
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

  /** Whether a task under way has more to do: a turn, or what a task it handed on comes back with. */
  private goesOn(task: Task): boolean {
    return this.hasTurn(task) || this.#tasks.unsettledFrom(chatOf(task)).length > 0;
  }

  private hasTurn(task: Task): boolean {
    return this.#options.turns.has(chatOf(task), task.opened && task.from.owner);
  }

  /** Send a task's session words, those of a turn (`goesOn`) that is on record. Should they not get there, that is its end, unless it is at something else. */
  private async send(task: Task, said: Incoming, goesOn?: WaitingTurn): Promise<void> {
    const { conversations, turns } = this.#options;
    try {
      await conversations.tell(requestOf(task), said, this.invocationOf(task), { goesOn });
    } catch (error) {
      if (this.isStopping) return;
      if (goesOn !== undefined) turns.giveUp(goesOn);
      const now = this.#tasks.find(task.id) ?? task;
      // Stopped, or its turn has ended with them.
      if (now.state === "stopped" || now.state === "failed") return;
      // What it was at already goes on, and ends the task.
      const isAtWork = now.state === "working" && this.goesOn(now);
      if (isAtWork) await this.notTaken(now, said.text, errorMessage(error));
      else await this.failed(now, errorMessage(error));
    }
  }

  private async notTaken(task: Task, words: string, reason: string): Promise<void> {
    const giver = this.#tasks.at(task.from.chat);
    const text = notTakenText(task, words, reason);
    await this.tellAt(task.from, giver, { role: "wirebot", text });
  }

  /** A turn in a chat has ended, which is kept with this: a task's, when the chat is one. */
  private turnEnded(session: LiveSession, last: TurnEnd, invocation: Invocation): void {
    const task = this.#tasks.at(session.origin.conversationKey);
    // A scheduled run in a task's chat is no work of the task's.
    if (task === undefined || invocation.run !== undefined) return;
    // Once it was stopped it has ended. Once it has ended, what follows in a chat of its own is
    // between the agent and the person.
    if (task.state === "stopped" || (task.opened !== undefined && task.state !== "working")) return;
    // Sent more that it has not read yet, it goes on: its last turn's end is its own.
    if (this.hasTurn(task)) return;
    // Another person's turn in its chat says nothing of how it did, but may be the last thing it waited for.
    const end = endOf(isFor(task, invocation.owner) ? last : {});
    // It has handed on some of its work, and goes on when that ends.
    if (end.state === "done" && this.goesOn(task)) return;
    this.end(task, end, last.at);
    const { runsOn } = session;
    this.inBackground(async () => await this.report(task, runsOn));
  }

  private async failed(task: Task, reason: string): Promise<void> {
    this.end(task, { state: "failed", reason });
    await this.report(task);
  }

  private end(
    task: Task,
    end: Pick<Task, "state" | "reason">,
    endedAt = new Date().toISOString(),
  ): void {
    this.#tasks.change(task.id, { ...end, endedAt, reported: false });
  }

  /**
   * Whether a task is under way. A hidden one that has ended may go on by
   * itself, when something it left in the background ends.
   */
  private works(task: Task): boolean {
    if (task.state === "working") return true;
    return (
      task.opened === undefined && this.#options.conversations.live(chatOf(task))?.busy === true
    );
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
   * Tell the session that handed a task over how it ended: the chat's, on
   * whatever agent the chat is by now, or the scheduled run's. Told once, and
   * not when a stop of that session settled it.
   */
  private async report({ id }: Task, runsOn = false): Promise<void> {
    const { conversations, storage, logger } = this.#options;
    const task = this.#tasks.find(id);
    if (task === undefined || task.state === "working") return;
    const { chat } = task.from;
    const giver = this.#tasks.at(chat);
    const text = endedText(task, this.nameOf(task), this.lastMessage(task), runsOn);
    let isOnRecord = false;
    /** Kept with the words, whichever way they go: on their way, they are a part of the giver's turn. */
    const kept = (): boolean => {
      const now = this.#tasks.find(id);
      if (!isOnRecord && now?.reported !== false) return false;
      isOnRecord = true;
      // It may have gone on, or ended again, meanwhile, which is told by itself.
      if (now?.state === task.state && now.endedAt === task.endedAt) {
        this.#tasks.change(id, { reported: true });
      }
      return true;
    };
    /** For the giver's next message to bring; false when it is settled. */
    const note = (): boolean =>
      storage.transaction(() => {
        if (!kept()) return false;
        conversations.note(chat, text);
        return true;
      });
    // A hidden one would go on with nobody to see it.
    const isOver =
      giver?.opened === undefined && (giver?.state === "stopped" || giver?.state === "failed");
    try {
      const said: Incoming = { role: "wirebot", text };
      const told = !isOver && (await this.tellAt(task.from, giver, said, { kept }));
      // Shutting down: the next start tells it, or goes on with the turn it is a part of. Stopped by
      // the person before the agent read it, the next message brings it, unless the chat started over.
      if (!told && !this.isStopping && !conversations.startsOver(chat)) note();
    } catch (error) {
      if (this.isStopping || !note()) return;
      logger.warn("Could not tell a session how its task ended", { task: id, error });
      if (giver === undefined) {
        await this.tellPerson(task);
        return;
      }
      // A task that waited for this one cannot go on: whoever handed that one over hears of it.
      const waiting = this.#tasks.find(giver.id);
      if (waiting?.state === "working") await this.failed(waiting, errorMessage(error));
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
    // The person has gone on in the run's session since.
    const isContinued = run?.apart === true && conversations.holds(at.chat, run);
    if (run === undefined || isContinued) {
      return await conversations.tell(chat, said, this.invocationAt(at, task), onRecord);
    }
    // Not the run's own turn, whose answer may still be on its way to the chat.
    const turn = crypto.randomUUID();
    const invocation = { owner: at.owner, run, turn };
    // Its turn and the posting of its answer are one work, which a stop of its chat ends.
    return await this.giving(at.chat, async (signal) => {
      const words = { chat, said, invocation, signal, ...onRecord };
      const { taken, answer } = await conversations.tellRun(run, words);
      // Stopped by its chat before it read this: a run in a session of the chat's hears of it
      // with the chat's next message. One in another is not reported, and the chat's own
      // session, which did not hand the task over, is not told either.
      if (!taken) return !conversations.holds(at.chat, run);
      if (answer !== undefined) {
        const place = { run, chat: at.chat, connector: at.connector };
        await this.#options.runMessages.finish(place, turn, signal, Promise.resolve(answer));
      }
      return true;
    });
  }

  /** Tell the person themselves: the agent they asked cannot. */
  private async tellPerson(task: Task): Promise<void> {
    const { personChat, owner } = task.from;
    try {
      await this.#options.chats
        .responder(personChat, owner)
        .sendText(endedForPerson(task, this.nameOf(task), this.lastMessage(task)));
    } catch (error) {
      this.#options.logger.warn("Could not tell how a task ended", { task: task.id, error });
    }
  }

  /** Whom a task's session works for, and how it reaches them. */
  private invocationOf(task: Task): Invocation {
    const { from, opened } = task;
    if (opened !== undefined) return this.inChat(opened.key, from.owner);
    return {
      asks: from.unattended ? undefined : this.asksFor(task),
      owner: from.owner,
      personChat: from.personChat,
    };
  }

  /**
   * The same for any chat, which may be a task's: its own work until it has
   * ended, and that of the people in its chat after, or of another of them.
   */
  private invocationAt({ chat, owner }: Address, task: Task | undefined): Invocation {
    if (isFor(task, owner) && (task.opened === undefined || task.state === "working")) {
      return this.invocationOf(task);
    }
    return this.inChat(chat, owner);
  }

  /** Work the person sees in a chat, though no message of theirs began it. */
  private inChat(chat: string, owner: ProviderReference): Invocation {
    const responder = this.#options.chats.responder(chat, owner);
    return {
      responder,
      asks: this.#options.questions.asking(responder, chat, owner),
      owner,
    };
  }

  /**
   * A hidden task asks in the person's chat, saying whose question it is. What
   * they write there instead of deciding on a permission is for the chat's own
   * agent, not for this one, so it asks for a decision alone.
   */
  private asksFor(task: Task): Asking | undefined {
    const { owner, personChat } = task.from;
    const { asks } = this.inChat(personChat, owner);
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
    const waitsForTasks = this.#tasks.unsettledFrom(chat).length > 0;
    const session = this.#options.conversations.live(chat);
    return { ...this.described(task), ...describedWork(session, waitsForTasks) };
  }

  private lastStep(task: Task): object {
    const work = this.#options.conversations.live(chatOf(task))?.soFar;
    const at = task.state === "working" ? work?.latest.at(-1)?.at : undefined;
    return at === undefined ? {} : { last_step_at: at };
  }

  /**
   * What the task's agent said last, since it was last written to, with the
   * files it sent: in bot mode what it sent last, and the words before a file
   * that went by itself. What a stop cut short comes after the task's end.
   */
  private lastMessage(task: Task): string | undefined {
    const { startedAt, endedAt = "", state } = task;
    const said = this.#options.transcripts
      .since(chatOf(task), startedAt)
      .filter(({ unsent }) => unsent !== true);
    const next = said.find(({ role, at }) => role === "agent" && at > endedAt);
    const isCut = state === "stopped" && next?.ended === "stopped";
    const last = isCut ? next : said.findLast(({ role, at }) => role === "agent" && at <= endedAt);
    if (last === undefined) return undefined;
    // Its answers since it was last written to, up to that one.
    const upTo = said.slice(0, said.indexOf(last) + 1);
    const answers = upTo.slice(upTo.findLastIndex(({ role }) => role !== "agent") + 1);
    const words = answers.findLastIndex(({ text }) => text.length > 0);
    const files = answers.slice(Math.max(words, 0)).flatMap(({ files = [] }) => files);
    const sent = files.length === 0 ? undefined : filesSent(files);
    return [answers[words]?.text, sent].filter(Boolean).join("\n\n") || undefined;
  }

  private task(from: LiveSession, id: string): Task {
    const task = this.#tasks.find(id);
    if (task === undefined || task.from.chat !== from.origin.conversationKey) {
      throw new BridgeError(
        `There is no task ${id} handed over in this chat. task_status without an id lists those there are.`,
      );
    }
    return task;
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
    { connector, owner }: Task["from"],
    id: string,
    title: string,
  ): Promise<OpenedChat> {
    const chat = this.#options.chats.named(connector, id);
    if (chat === undefined) {
      throw new BridgeError(
        `${id} is no chat id of ${connectorDisplayName(connector)}, so the task did not start. Give one as its API names it: the ids of this chat come with each message.`,
      );
    }
    const opened = await this.#options.chats.openBeside(chat, owner, title);
    if (opened !== undefined) return opened;
    throw new BridgeError(
      `Wirebot could not open a topic or a thread in ${id}, so the task did not start. Telegram has them in a group with topics where the bot may manage them, and in the person's private chat once topics are on for the bot in BotFather; Slack and Discord have them in channels, not in direct messages. Tell the person, or hand the task over without start_in_chat.`,
    );
  }

  /** Write in the chat opened for a task. */
  private async show(task: Task, text: string): Promise<void> {
    const { opened, from } = task;
    if (opened === undefined) return;
    try {
      await this.#options.chats.responder(opened.key, from.owner).sendText(text);
    } catch (error) {
      this.#options.logger.warn("Could not write in a task's chat", { error });
    }
  }
}

/** Who writes to a task, as its chat's record names them. */
function giverName(from: LiveSession): string {
  return `${from.agent.name}, who handed you this task`;
}

/** The chat, the person and the run a session works for, which a task it hands over is for too. */
function givenBy(from: LiveSession): Task["from"] {
  const { owner, asks, personChat, run } = from.invocation;
  // A guest's mention is work for nobody: it reaches no chat but the one it came from.
  if (owner === undefined) {
    throw new Error("This work is for nobody, so it hands no task over.");
  }
  const chat = from.origin.conversationKey;
  return {
    chat,
    connector: from.origin.connector,
    personChat: personChat ?? chat,
    owner,
    ...(run === undefined ? {} : { run: { ...run, ...from.ref } }),
    unattended: asks === undefined,
  };
}

/** Whether what a chat does for a person is a task's: all is in a hidden one, and in one opened what it does for whom the task works. */
function isFor(task: Task | undefined, person: ProviderReference | undefined): task is Task {
  if (task === undefined || person === undefined) return false;
  return task.opened === undefined || sameReference(person, task.from.owner);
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

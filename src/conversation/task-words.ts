/** What is said of a task: to its agent, to the session that handed it over, to the person. */
import type { SessionConfigOption } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
  chosenValue,
  findOption,
  isKnown,
  type OptionValue,
  selectValues,
} from "../acp/options.js";
import { compactTruncate } from "../shared/text.js";
import type { LiveSession } from "./session.js";
import type { UsableModes } from "./task-modes.js";
import type { Task } from "./tasks.js";

/** What a task's agent knows beside the task. */
export function taskFraming(from: string, task: Task): string {
  const asked = task.from.unattended
    ? `you cannot ask anyone a question or wait for approval, so leave what needs a decision to ${from}`
    : "the person gets your questions and permission requests, and nothing else of it";
  const seen =
    task.opened !== undefined
      ? "This chat is the task's own: the person sees it, and may write to you here."
      : `Nobody sees this session: ${asked}. What you write reaches ${from} alone. Leave a file the person should get in the workspace, and give its path in your last message.`;
  return `${from} handed you a task: it is this session's first message, and ${from} may write to you again. Do it yourself (your own subagents are fine), without handing it on with delegate_task. When you end your turn, your last message goes back to ${from}, so end with what you did or found, complete enough to act on. ${seen}`;
}

/** For whoever wrote to a task whose agent did not take the words, and goes on without them. */
export function notTakenText(task: Task, words: string, reason: string): string {
  return `[Wirebot] Task ${task.id}, “${task.title}”, works on without what you wrote to it, since its agent did not take that in: ${reason}\n\n> ${compactTruncate(words, 300)}`;
}

/** How a task ended, for the session that handed it over. */
export function endedText(
  task: Task,
  agentName: string,
  message: string | undefined,
  runsOn: boolean,
): string {
  const facts = [
    `[Wirebot] Task ${task.id}, “${task.title}”, which you handed to ${withModel(task, agentName)}, ${howItEnded(task)}.`,
    runsOn
      ? "It left work running in the background: if that has it go on, you hear from it again."
      : "",
    task.opened === undefined
      ? "The person has not seen it: they hear of it from you."
      : `It ran in “${task.opened.title}”, where the person sees it and can go on with it.`,
  ];
  const none =
    task.state === "stopped" ? "task_status shows what it had said." : "It left no message.";
  const words = message === undefined ? none : `Its last message:\n\n${message}`;
  return `${facts.filter(Boolean).join(" ")} ${words}`;
}

/** The same for the person, when the agent they asked cannot be told. */
export function endedForPerson(task: Task, agentName: string, message: string | undefined): string {
  const words = message === undefined ? "" : `\n\n${message}`;
  return `🤝 ${agentName}'s task “${task.title}” ${howItEnded(task)}.${words}`;
}

/** For the agent whose tasks were stopped with its own work. */
export function stoppedNote(tasks: readonly Task[]): string {
  const named = tasks.map((task) => `“${task.title}” (${task.id})`).join(", ");
  return `[Wirebot] Your work was stopped, and with it the tasks you had handed over: ${named}. They will not report back. task_status shows what each had said, and delegate_task with its task_id goes on with one.`;
}

function howItEnded(task: Task): string {
  return {
    working: "is still working",
    done: "has finished",
    stopped: "was stopped by the person",
    failed: `failed: ${(task.reason ?? "it stopped").replace(/\.$/u, "")}`,
  }[task.state];
}

function withModel(task: Task, agentName: string): string {
  return task.model === undefined ? agentName : `${agentName} (${task.model})`;
}

/** A task, as the tools show it. */
export function describedTask(task: Task, agentName: string, readOnly: boolean): object {
  return {
    task_id: task.id,
    title: task.title,
    agent: agentName,
    ...(task.model === undefined ? {} : { model: task.model }),
    ...(readOnly ? { read_only: true } : {}),
    state: task.state,
    ...(task.opened === undefined ? {} : { chat_title: task.opened.title }),
    started_at: task.startedAt,
    ...(task.endedAt === undefined || task.state === "working" ? {} : { ended_at: task.endedAt }),
    ...(task.reason === undefined ? {} : { reason: task.reason }),
  };
}

/** How far a working task is, and what it waits for. Its agent may not have begun: then nothing of it. */
export function describedWork(session: LiveSession | undefined, waitsForTasks: boolean): object {
  const work = session?.soFar;
  const waitsFor =
    work !== undefined && session?.waitsForPerson
      ? "the person, who was asked something"
      : work === undefined && waitsForTasks
        ? "tasks it handed on"
        : undefined;
  return {
    ...(waitsFor === undefined ? {} : { waits_for: waitsFor }),
    ...(work === undefined ? {} : { steps: work.steps, latest_steps: work.latest }),
    next: "Its end comes to you as a message in this chat. Do not wait for it or poll it: go on with other work, and end your turn when none is left.",
  };
}

export interface AgentOffer {
  readonly id: string;
  readonly name: string;
  readonly signedIn: boolean;
  /** A new session's options. */
  readonly offered: readonly SessionConfigOption[];
  /** The person's values for them. */
  readonly starting: Readonly<Record<string, OptionValue>>;
  readonly modes: UsableModes | undefined;
}

/** An agent a task can go to, and what it can set for it. */
export function describedAgent(agent: AgentOffer): object {
  const { offered, starting, modes } = agent;
  const mode = findOption(offered, "mode");
  return {
    id: agent.id,
    name: agent.name,
    signed_in: agent.signedIn,
    ...(modes === undefined
      ? {}
      : {
          modes: modes.values.map(({ value, name, description }) => ({
            value,
            name,
            ...(description == null ? {} : { description }),
          })),
          ...(modes.inherited === undefined ? {} : { starts_in: modes.inherited }),
        }),
    options: offered
      .filter(isKnown)
      .filter((option) => option !== mode)
      .map((option) => ({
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
}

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
import type { UsableModes } from "./task-modes.js";
import { chatOf, type Task } from "./tasks.js";

/** How long a last message goes back whole, in UTF-8 bytes; a longer one is read with `task_status`, not cut. */
const wholeMessage = 16_000;

/** What a task's agent knows beside the task. */
export function taskFraming(from: string, shown: boolean): string {
  const seen = shown
    ? "This chat is the task's own: the person sees it, and may write to you here."
    : `Nobody sees this session: the person gets your questions and permission requests, and nothing else of it. What you write reaches ${from} alone. Leave a file they should get in the workspace, and give its path in your last message.`;
  return `${from} handed you a task: it is this session's first message, and ${from} may write to you again. Do it yourself (your own subagents are fine), without handing it on with delegate_task. When you end your turn, your last message goes back to ${from}, so end with what you did or found, complete enough to act on. ${seen}`;
}

/** Sent to a task that a restart of Wirebot cut short. */
export function continued(unread: readonly string[]): string {
  const more =
    unread.length === 0 ? "" : `\n\nSent to you since, and not read:\n\n${unread.join("\n\n")}`;
  return `[Wirebot] Wirebot restarted. Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.${more}`;
}

export const lostReason = "Wirebot restarted before the task began.";
export const interruptedReason = "Wirebot restarted while it worked, too many times in a row.";

/** For whoever wrote to a task whose agent did not take the words, and goes on without them. */
export function notTakenText(task: Task, words: readonly string[], reason: string): string {
  const missed = words.map((text) => `> ${compactTruncate(text, 300)}`).join("\n");
  return `[Wirebot] Task ${task.id}, “${task.title}”, works on without what you wrote to it, since its agent did not take that in: ${reason}\n\n${missed}`;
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
  return `${facts.filter(Boolean).join(" ")} ${lastWords(task, message)}`;
}

function lastWords(task: Task, message: string | undefined): string {
  if (message === undefined) return "It left no message.";
  if (Buffer.byteLength(message) <= wholeMessage) return `Its last message:\n\n${message}`;
  return `Its last message is long: read it whole with task_status, task_id ${task.id}.`;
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
export function describedTask(task: Task, agentName: string, message: string | undefined): object {
  return {
    task_id: task.id,
    title: task.title,
    agent: agentName,
    ...(task.model === undefined ? {} : { model: task.model }),
    state: task.state,
    chat: chatOf(task),
    ...(task.opened === undefined ? {} : { chat_title: task.opened.title }),
    started_at: task.startedAt,
    ...(task.endedAt === undefined || task.state === "working" ? {} : { ended_at: task.endedAt }),
    ...(task.reason === undefined ? {} : { reason: task.reason }),
    ...(message === undefined ? {} : { last_message: message }),
    ...(task.state === "working"
      ? {
          next: "Its end comes to you as a message in this chat. Do not wait for it or poll it: go on with other work, and end your turn when none is left.",
        }
      : {}),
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

/**
 * What an agent did on the way to its answer, for the chat's record: a step
 * per tool call with the files it touched, the end of a command's output, and
 * what the agent wrote in between. It tells an agent that joins the chat later
 * what was done here, not only what was said, and one that handed work over how
 * far that is.
 */
import { stripVTControlCharacters } from "node:util";
import type {
  SessionUpdate,
  ToolCallContent,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { known } from "../acp/known.js";
import { truncate } from "../shared/text.js";
import { textOf } from "./content.js";
import { handedBytes } from "./history.js";

const keptOutput = 2_000;
const keptTitle = 500;
/** What is told of work that goes on: its latest steps, and this many characters of each. */
const latestSteps = 10;
const latestStepLength = 1_000;

/** How far work that goes on is. */
export interface WorkSoFar {
  /** How many steps it has taken. */
  readonly steps: number;
  /** The latest of them, oldest first, each with when it began. */
  readonly latest: readonly { readonly at: string; readonly step: string }[];
}

interface SaidStep {
  readonly at: string;
  readonly said: string;
}

interface ToolStep {
  readonly at: string;
  title: string;
  /** A command: what it printed tells what came of it. */
  command: boolean;
  readonly paths: Set<string>;
  output: string;
  terminal: string | undefined;
}

export class WorkLog {
  /** What the agent wrote, and its tool calls by id, in order. */
  readonly #steps: (SaidStep | ToolStep)[] = [];
  public readonly tools = new Map<string, ToolStep>();
  readonly #terminals = new Map<string, Terminal>();

  /** The agent wrote this, and then went on working. */
  public said(text: string): void {
    if (text.length > 0) this.#steps.push({ at: new Date().toISOString(), said: text });
  }

  public apply(update: SessionUpdate): void {
    const event = known(update, "sessionUpdate");
    switch (event.sessionUpdate) {
      case "tool_call_update":
        this.toolCall(event);
        return;
      case "terminal_output_chunk":
        this.terminal(event.terminalId).append(event.data);
        return;
      case "terminal_update":
        if (event.output !== undefined) {
          this.terminal(event.terminalId).replace(event.output?.data ?? "");
        }
        return;
      default:
    }
  }

  /**
   * The latest steps, oldest first, as much as another agent can be handed at
   * once; undefined when the agent answered without doing anything first.
   */
  public steps(): readonly string[] | undefined {
    const steps = this.#steps.map((step) => this.text(step));
    const kept: string[] = [];
    let left = handedBytes;
    for (const step of steps.toReversed()) {
      left -= Buffer.byteLength(step);
      if (left < 0) break;
      kept.unshift(step);
    }
    const dropped = steps.length - kept.length;
    if (dropped > 0)
      kept.unshift(`(${dropped} earlier ${dropped === 1 ? "step" : "steps"} left out)`);
    return kept.length === 0 ? undefined : kept;
  }

  /** How far the work is now. */
  public get soFar(): WorkSoFar {
    return {
      steps: this.#steps.length,
      latest: this.#steps.slice(-latestSteps).map((step) => ({
        at: step.at,
        step: middleCut(this.text(step), latestStepLength),
      })),
    };
  }

  private toolCall(update: ToolCallUpdate): void {
    const known = this.tools.get(update.toolCallId);
    const step = known ?? {
      at: new Date().toISOString(),
      title: "",
      command: false,
      paths: new Set<string>(),
      output: "",
      terminal: undefined,
    };
    if (known === undefined) {
      this.tools.set(update.toolCallId, step);
      this.#steps.push(step);
    }
    step.title = update.title ?? step.title;
    if (update.kind != null) step.command = update.kind === "execute";
    for (const location of update.locations ?? []) step.paths.add(location.path);
    for (const content of update.content ?? []) this.content(step, content);
  }

  private content(step: ToolStep, received: ToolCallContent): void {
    const content = known(received, "type");
    switch (content.type) {
      case "content":
        step.output = textOf([content.content]).slice(-keptOutput) || step.output;
        return;
      case "terminal":
        step.terminal = content.terminalId;
        return;
      case "diff":
        for (const change of content.changes) {
          if ("path" in change && typeof change.path === "string") step.paths.add(change.path);
        }
        return;
      default:
    }
  }

  private text(step: SaidStep | ToolStep): string {
    return "said" in step ? step.said : this.line(step);
  }

  private line(step: ToolStep): string {
    const title = truncate(step.title.trim() || "Used a tool", keptTitle);
    const paths = [...step.paths].filter((path) => !title.includes(path));
    const line = `- ${title}${paths.length === 0 ? "" : ` (${truncate(paths.join(", "), keptTitle)})`}`;
    if (!step.command) return line;
    const terminal = step.terminal === undefined ? undefined : this.#terminals.get(step.terminal);
    const output = (terminal?.text ?? step.output).trim();
    if (output.length === 0) return line;
    return `${line}\n${output.replaceAll(/^/gmu, "  | ")}`;
  }

  private terminal(id: string): Terminal {
    const terminal = this.#terminals.get(id) ?? new Terminal();
    this.#terminals.set(id, terminal);
    return terminal;
  }
}

/** The start of a step says what it was, and its end what came of it. */
function middleCut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return `${text.slice(0, half)}\n…\n${text.slice(-half)}`;
}

/** The end of what a command printed, from its bytes in base64. */
class Terminal {
  #decoder = new TextDecoder();
  #tail = "";

  public append(data: string): void {
    const text = this.#decoder.decode(Buffer.from(data, "base64"), { stream: true });
    // An escape sequence cut at the start of what is kept shows as a few stray characters.
    this.#tail = (this.#tail + text).slice(-keptOutput * 2);
  }

  public replace(data: string): void {
    this.#decoder = new TextDecoder();
    this.#tail = "";
    this.append(data);
  }

  public get text(): string {
    return stripVTControlCharacters(this.#tail).slice(-keptOutput);
  }
}

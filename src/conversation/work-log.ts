/**
 * What an agent did on the way to its answer, for the chat's record: a step
 * per tool call with the files it touched, the end of a command's output, and
 * what the agent wrote in between. It tells an agent that joins the chat later
 * what was done here, not only what was said.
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

interface ToolStep {
  title: string;
  /** A command: what it printed tells what came of it. */
  command: boolean;
  readonly paths: Set<string>;
  output: string;
  terminal: string | undefined;
}

export class WorkLog {
  /** What the agent wrote, and its tool calls by id, in order. */
  readonly #steps: (string | ToolStep)[] = [];
  readonly #tools = new Map<string, ToolStep>();
  readonly #terminals = new Map<string, Terminal>();

  /** The agent wrote this, and then went on working. */
  public said(text: string): void {
    if (text.length > 0) this.#steps.push(text);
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
    const steps = this.#steps.map((step) => (typeof step === "string" ? step : this.line(step)));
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

  private toolCall(update: ToolCallUpdate): void {
    const known = this.#tools.get(update.toolCallId);
    const step = known ?? {
      title: "",
      command: false,
      paths: new Set<string>(),
      output: "",
      terminal: undefined,
    };
    if (known === undefined) {
      this.#tools.set(update.toolCallId, step);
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

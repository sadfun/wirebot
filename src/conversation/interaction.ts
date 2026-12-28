/**
 * The agent's questions to the person, asked in the chat: permission requests
 * with the agent's own options, forms one question after another, and pages
 * to open. Nobody to ask means no.
 */
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { z } from "zod";
import { known } from "../acp/known.js";
import type { Question } from "../core/channel.js";
import type { Answer, Asking } from "../core/questions.js";
import { type Form, type FormQuestion, readForm } from "./form.js";

const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
/** The person passed on it, and the agent goes on without an answer. */
const declined: CreateElicitationResponse = { action: "decline" };
/** Nobody waits for the answer any more: the agent withdrew the question, or its work was stopped. */
const withdrawn: CreateElicitationResponse = { action: "cancel" };

/** What was asked and answered, for the chat's record. */
export interface Exchange {
  readonly question: string;
  readonly answer: string;
}

export async function answerPermission(
  asks: Asking | undefined,
  request: RequestPermissionRequest,
  signal: AbortSignal,
): Promise<RequestPermissionResponse> {
  const reject = request.options.find((option) => option.kind === "reject_once");
  const rejected = reject === undefined ? cancelled : selected(reject.optionId);
  if (asks === undefined) return rejected;
  const answer = await asks.ask(
    {
      prompt: permissionPrompt(request),
      options: request.options.map((option) => ({ id: option.optionId, label: option.name })),
      // What the person writes instead of deciding goes to the agent as their next message.
      ...(reject === undefined ? {} : { written: "instead" }),
    },
    signal,
  );
  if (answer === undefined) return cancelled;
  if ("written" in answer) return rejected;
  const option = request.options.find((candidate) => candidate.optionId === answer.picked[0]);
  return option === undefined ? cancelled : selected(option.optionId);
}

/** What is asked, a command in it as code: whole, and with its lines as they are. */
function permissionPrompt({ title, description, subject }: RequestPermissionRequest): string {
  const command = commandOf(subject);
  // Claude gives the command itself as the title.
  const heading = title === command ? "Run this command?" : title;
  const code = command === undefined ? undefined : codeBlock(command);
  return [heading, code, description].filter(Boolean).join("\n\n");
}

function commandOf(received: RequestPermissionRequest["subject"]): string | undefined {
  if (received == null) return undefined;
  const subject = known(received, "type");
  if (subject.type === "command") return subject.command;
  if (subject.type !== "tool_call") return undefined;
  return z.object({ command: z.string() }).safeParse(subject.toolCall.rawInput).data?.command;
}

/** Its fence is longer than any in the text, which would end it otherwise. */
function codeBlock(text: string): string {
  const inside = text.match(/`+/gu)?.map(({ length }) => length) ?? [];
  const fence = "`".repeat(Math.max(3, ...inside.map((length) => length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

/** Answer a form or a page to open; `answered` hears what the person said to a form. */
export async function answerElicitation(
  asks: Asking | undefined,
  received: CreateElicitationRequest,
  signal: AbortSignal,
  answered: (exchanges: readonly Exchange[]) => void,
): Promise<CreateElicitationResponse> {
  if (asks === undefined) return declined;
  const request = known(received, "mode");
  if (request.mode === "url") {
    await asks.sendText(request.message, {
      button: { label: "Open", kind: "url", url: request.url },
    });
    return { action: "accept" };
  }
  const form = request.mode === "form" ? readForm(request) : undefined;
  if (form === undefined) return declined;
  if (form.questions.length === 0) return await confirm(asks, request.message, signal);
  return await fill(asks, form, signal, answered);
}

/** A form with nothing to fill in asks whether to go on. */
async function confirm(
  asks: Asking,
  message: string,
  signal: AbortSignal,
): Promise<CreateElicitationResponse> {
  const options = [
    { id: "accept", label: "Accept" },
    { id: "decline", label: "Decline" },
  ];
  const answer = await asks.ask({ prompt: message, options }, signal);
  if (signal.aborted) return withdrawn;
  return answer !== undefined && "picked" in answer && answer.picked[0] === "accept"
    ? { action: "accept", content: {} }
    : declined;
}

async function fill(
  asks: Asking,
  form: Form,
  signal: AbortSignal,
  answered: (exchanges: readonly Exchange[]) => void,
): Promise<CreateElicitationResponse> {
  let content: NonNullable<Extract<CreateElicitationResponse, { action: "accept" }>["content"]> =
    {};
  const exchanges: Exchange[] = [];
  for (const [index, question] of form.questions.entries()) {
    const prompt = promptOf(form, question, index);
    const filled = await askUntilRead(asks, question, prompt, signal);
    if (signal.aborted) return withdrawn;
    if (filled === undefined) {
      if (question.required) return declined;
      continue;
    }
    content = { ...content, ...filled.content };
    exchanges.push({
      question: question.text,
      answer: question.secret ? "(a secret)" : wordsOf(filled.answer, question),
    });
  }
  if (exchanges.length === 0) return declined;
  answered(exchanges);
  return { action: "accept", content };
}

/** Ask until the answer fits the form; undefined when the person passes, or the question is withdrawn. */
async function askUntilRead(
  asks: Asking,
  question: FormQuestion,
  prompt: string,
  signal: AbortSignal,
) {
  const asked: Question = {
    prompt,
    options: question.options,
    ...(question.multiple ? { multiple: true } : {}),
    ...(question.secret ? { secret: true } : {}),
    written: "answer",
    skippable: true,
  };
  for (;;) {
    const answer = await asks.ask(asked, signal);
    if (answer === undefined || signal.aborted) return undefined;
    const read = question.read(answer);
    if ("content" in read) return { answer, content: read.content };
    await asks.sendText(read.problem);
  }
}

function promptOf(form: Form, question: FormQuestion, index: number): string {
  const step = form.questions.length === 1 ? undefined : `${index + 1} of ${form.questions.length}`;
  const heading = [question.header, step].filter(Boolean).join(" · ");
  return [
    index === 0 ? form.message : undefined,
    heading.length === 0 ? undefined : `**${heading}**`,
    // A server may say the same in the message and the field.
    index === 0 && form.message === question.text ? undefined : question.text,
    question.secret
      ? "Your answer stays in this chat: delete your message once it is taken."
      : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function wordsOf(answer: Answer, question: FormQuestion): string {
  if ("written" in answer) return answer.written;
  return answer.picked
    .map((id) => question.options.find((option) => option.id === id)?.label ?? id)
    .join(", ");
}

function selected(optionId: string): RequestPermissionResponse {
  return { outcome: { outcome: "selected", optionId } };
}

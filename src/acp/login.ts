/**
 * Sign-in through ACP, for a user who is in a chat rather than at the
 * machine. Both of the protocol's method types are relayed: an `agent` method
 * runs `auth/login`, whose device code or sign-in page arrives as a URL
 * elicitation; a `terminal` method runs the agent's own command with the
 * method's arguments, whose sign-in page is read from its output and whose
 * prompt for a pasted code is answered with the user's reply.
 */
import { spawn } from "node:child_process";
import type {
  AuthMethod,
  AuthStatusResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { BridgeError, errorMessage } from "../shared/errors.js";
import { behindFence } from "../shared/process.js";
import type { AcpAgent } from "./agent.js";
import { known } from "./known.js";

/** The chat side of a sign-in. */
export interface LoginPresenter {
  /** Show the page to sign in on, with the agent's own words about it. */
  openUrl(message: string, url: string): Promise<void>;
  /** The code the user pastes back; undefined when they don't. */
  pastedCode(signal: AbortSignal): Promise<string | undefined>;
}

const loginTimeoutMs = 15 * 60 * 1_000;
/** A whole URL: output comes in chunks, and one may end inside it. */
const urlPattern = /https:\/\/[^\s"'<>]+(?=[\s"'<>])/u;

export async function login(
  agent: AcpAgent,
  method: AuthMethod,
  presenter: LoginPresenter,
): Promise<AuthStatusResponse> {
  const signal = AbortSignal.any([AbortSignal.timeout(loginTimeoutMs), agent.stopped]);
  const kind = known(method, "type");
  if (kind.type === "terminal") {
    await terminalLogin(agent, kind.args ?? [], kind.env ?? [], presenter, signal);
  } else {
    await agentLogin(agent, kind.methodId, presenter, signal);
  }
  return await agent.signedIn();
}

async function agentLogin(
  agent: AcpAgent,
  methodId: string,
  presenter: LoginPresenter,
  signal: AbortSignal,
): Promise<void> {
  const context = await agent.context();
  await agent.withRequestElicitations(
    async (received) => {
      const request = known(received, "mode");
      if (request.mode !== "url") return { action: "decline" };
      await presenter.openUrl(request.message, request.url);
      return { action: "accept" };
    },
    async () => {
      await context.request(
        "auth/login",
        { methodId },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
    },
  );
}

async function terminalLogin(
  agent: AcpAgent,
  args: readonly string[],
  env: readonly { readonly name: string; readonly value: string }[],
  presenter: LoginPresenter,
  signal: AbortSignal,
): Promise<void> {
  const child = spawn(...behindFence(agent.command.command, [...agent.command.args, ...args]), {
    cwd: agent.command.cwd,
    env: {
      ...agent.command.env,
      ...Object.fromEntries(env.map((entry) => [entry.name, entry.value])),
    },
    stdio: ["pipe", "pipe", "pipe"],
    signal,
  });
  let output = "";
  let relayed: Promise<void> | undefined;
  const pasting = new AbortController();
  const read = (chunk: Buffer): void => {
    output = `${output}${chunk.toString("utf8")}`.slice(-4_000);
    const url = urlPattern.exec(output)?.[0];
    if (url === undefined || relayed !== undefined) return;
    relayed = (async () => {
      // Waiting for the code starts before the page is shown, so a code pasted at once is taken.
      const pasted = presenter.pastedCode(AbortSignal.any([signal, pasting.signal]));
      await presenter.openUrl(
        "Open this page and sign in. If it shows a code, paste it here.",
        url,
      );
      const code = await pasted;
      if (code !== undefined) child.stdin?.write(`${code.trim()}\n`);
    })().catch(() => {
      // The user cannot be shown the page, so nobody will sign in.
      child.kill();
    });
  };
  child.stdout?.on("data", read);
  child.stderr?.on("data", read);
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  }).finally(() => pasting.abort());
  await relayed;
  if (exitCode !== 0) {
    throw new BridgeError(lastLine(output) ?? `${agent.name} sign-in failed.`, "LOGIN_FAILED");
  }
}

function lastLine(output: string): string | undefined {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.replace(/^.*>\s*/u, "").trim())
    .filter((line) => line.length > 0 && !line.includes("https://"));
  return lines.at(-1);
}

export function loginError(error: unknown): string {
  return error instanceof BridgeError ? error.message : `Sign-in failed: ${errorMessage(error)}`;
}

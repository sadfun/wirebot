/**
 * Voice messages transcribed with the ChatGPT subscription Codex is signed
 * in with. Wirebot reads Codex's stored sign-in; when it has expired, asking
 * Codex to sign in again refreshes it without asking the user anything.
 */
import { type ExecFileException, execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { AcpAgent } from "../acp/agent.js";
import { externalProcessEnvironment } from "../shared/environment.js";
import { BridgeError } from "../shared/errors.js";

const authSchema = z.object({
  auth_mode: z.literal("chatgpt"),
  tokens: z.object({
    access_token: z.string().min(1),
    account_id: z.string().min(1),
  }),
});
type Tokens = z.infer<typeof authSchema>["tokens"];

const responseSchema = z.object({ text: z.string() });

const responseLimit = 1_024 * 1_024;
const requestTimeoutMs = 90_000;
const refreshTimeoutMs = 60_000;
/** Resolved from PATH; the container image installs the pinned build there (see Dockerfile). */
const curlImpersonate = "curl-impersonate";
/** Browser fingerprint supported by the pinned curl-impersonate build. */
const impersonated = "chrome146";

export interface VoiceTranscriber {
  transcribe(path: string): Promise<string>;
}

export class ChatGptVoiceTranscriber implements VoiceTranscriber {
  readonly #authPath: string;
  readonly #codex: AcpAgent;
  #refreshing: Promise<void> | undefined;

  public constructor(codex: AcpAgent, codexHome: string) {
    this.#codex = codex;
    this.#authPath = join(codexHome, "auth.json");
  }

  public async transcribe(path: string): Promise<string> {
    let { status, body } = await upload(path, await this.tokens());
    if (status === "401") {
      this.#refreshing ??= this.refresh().finally(() => {
        this.#refreshing = undefined;
      });
      await this.#refreshing;
      ({ status, body } = await upload(path, await this.tokens()));
    }
    if (status !== "200") {
      throw new BridgeError(
        `Voice transcription failed with HTTP ${status}`,
        "TRANSCRIPTION_HTTP_ERROR",
      );
    }

    let transcript: string;
    try {
      transcript = responseSchema.parse(JSON.parse(body)).text.trim();
    } catch (error) {
      throw new BridgeError(
        "Voice transcription returned an invalid response",
        "TRANSCRIPTION_INVALID_RESPONSE",
        { cause: error },
      );
    }
    if (transcript.length === 0) {
      throw new BridgeError("No speech was detected in the voice message", "TRANSCRIPTION_EMPTY");
    }
    return transcript;
  }

  private async tokens(): Promise<Tokens> {
    try {
      return authSchema.parse(JSON.parse(await readFile(this.#authPath, "utf8"))).tokens;
    } catch (error) {
      throw new BridgeError(
        "Voice transcription needs Codex signed in with a ChatGPT subscription (/login codex)",
        "TRANSCRIPTION_CHATGPT_AUTH_REQUIRED",
        { cause: error },
      );
    }
  }

  /**
   * Codex's device-code sign-in refreshes a sign-in that still works and
   * returns; one that does not would ask the user, which is declined here.
   */
  private async refresh(): Promise<void> {
    const context = await this.#codex.context();
    await this.#codex.withRequestElicitations(
      async () => ({ action: "decline" }),
      async () =>
        await context.request(
          "auth/login",
          { methodId: "chat-gpt-device-code" },
          // A refresh that hangs would hold up every voice message and the agent's sign-in.
          { cancellationSignal: AbortSignal.timeout(refreshTimeoutMs), stopWaitingOnCancel: true },
        ),
    );
  }
}

/** Send a voice message to ChatGPT's own transcription, as a browser would: it refuses what is none. */
async function upload(
  path: string,
  { access_token: token, account_id: account }: Tokens,
): Promise<{ readonly status: string; readonly body: string }> {
  const headers = [
    `Authorization: Bearer ${token}`,
    `ChatGPT-Account-Id: ${account}`,
    "originator: Wirebot",
    "accept: application/json",
  ];
  const config = headers.map((header) => `header = ${quoted(header)}\n`).join("");
  const running = promisify(execFile)(
    curlImpersonate,
    [
      // First of all, or curl reads settings from the home too, where agents write.
      "--disable",
      ...["--impersonate", impersonated],
      ...["--compressed", "--silent", "--show-error"],
      ...["--connect-timeout", "15"],
      ...["--max-time", String(requestTimeoutMs / 1_000)],
      ...["--form", `file=@${quoted(path)};type=audio/ogg;filename=voice.ogg`],
      ...["--write-out", "\n%{http_code}"],
      // The tokens come over stdin: arguments are open to every process.
      ...["--config", "-"],
      "https://chatgpt.com/backend-api/transcribe",
    ],
    {
      env: externalProcessEnvironment(),
      timeout: requestTimeoutMs + 1_000,
      killSignal: "SIGKILL",
      maxBuffer: responseLimit,
    },
  );
  // Written to one that could not start, it fails as that does.
  running.child.stdin?.on("error", () => undefined);
  running.child.stdin?.end(config);
  try {
    const { stdout } = await running;
    const end = stdout.lastIndexOf("\n");
    return { status: stdout.slice(end + 1), body: stdout.slice(0, end) };
  } catch (error) {
    const { code, signal, stderr = "" } = error as ExecFileException;
    if (code === "ENOENT") {
      throw new BridgeError(
        "This deployment has no curl-impersonate transcription transport",
        "TRANSCRIPTION_UNAVAILABLE",
      );
    }
    throw new BridgeError(
      `Voice transcription transport exited with ${signal ?? code}: ${stderr.trim().slice(0, 500)}`,
      "TRANSCRIPTION_TRANSPORT_FAILED",
    );
  }
}

/** Curl reads a quoted value of its configuration and of a form alike. */
function quoted(value: string): string {
  if (/[\r\n]/u.test(value)) throw new BridgeError("Invalid value for curl", "INVALID_CURL_VALUE");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

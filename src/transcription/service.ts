/**
 * Voice messages transcribed with the ChatGPT subscription Codex is signed
 * in with. Wirebot reads Codex's stored sign-in; when it has expired, asking
 * Codex to sign in again refreshes it without asking the user anything.
 */
import { join } from "node:path";
import { z } from "zod";
import type { AcpAgent } from "../acp/agent.js";
import { BridgeError } from "../shared/errors.js";
import { readFileIfExists } from "../shared/fs.js";
import { jwtPayload } from "../shared/text.js";
import type { TranscriptionTransport } from "./transport.js";

const authSchema = z.object({
  auth_mode: z.literal("chatgpt"),
  tokens: z.object({
    access_token: z.string().min(1),
    account_id: z.string().min(1),
  }),
});

const responseSchema = z
  .object({
    text: z.string(),
  })
  .loose();

const refreshTimeoutMs = 60_000;

export interface ChatGptCredentials {
  readonly accessToken: string;
  readonly accountId: string;
}

export interface VoiceTranscriber {
  transcribe(path: string): Promise<string>;
}

export class ChatGptVoiceTranscriber implements VoiceTranscriber {
  readonly #authPath: string;
  readonly #isolated: boolean;
  readonly #transport: TranscriptionTransport;
  readonly #codex: AcpAgent;
  #refreshPromise: Promise<void> | undefined;

  /** `isolated`: the agent, whose home it is, reaches less than Wirebot. */
  public constructor(
    codex: AcpAgent,
    codexHome: string,
    isolated: boolean,
    transport: TranscriptionTransport,
  ) {
    this.#codex = codex;
    this.#isolated = isolated;
    this.#authPath = join(codexHome, "auth.json");
    this.#transport = transport;
  }

  public async transcribe(path: string): Promise<string> {
    let credentials = await this.readCredentials();
    if (expiresSoon(credentials.accessToken)) {
      await this.refresh();
      credentials = await this.readCredentials();
    }

    let response = await this.#transport.transcribe({ path, ...credentials });
    if (response.status === 401) {
      await this.refresh();
      credentials = await this.readCredentials();
      response = await this.#transport.transcribe({ path, ...credentials });
    }
    if (response.status !== 200) {
      throw new BridgeError(
        `Voice transcription failed with HTTP ${response.status}`,
        "TRANSCRIPTION_HTTP_ERROR",
      );
    }

    let parsed: z.infer<typeof responseSchema>;
    try {
      parsed = responseSchema.parse(JSON.parse(response.body));
    } catch (error) {
      throw new BridgeError(
        "Voice transcription returned an invalid response",
        "TRANSCRIPTION_INVALID_RESPONSE",
        { cause: error },
      );
    }
    const transcript = parsed.text.trim();
    if (transcript.length === 0) {
      throw new BridgeError("No speech was detected in the voice message", "TRANSCRIPTION_EMPTY");
    }
    return transcript;
  }

  private async readCredentials(): Promise<ChatGptCredentials> {
    let auth: z.infer<typeof authSchema>;
    try {
      const stored = await readFileIfExists(this.#authPath, this.#isolated);
      auth = authSchema.parse(JSON.parse(stored ?? ""));
    } catch (error) {
      throw new BridgeError(
        "Voice transcription needs Codex signed in with a ChatGPT subscription (/login codex)",
        "TRANSCRIPTION_CHATGPT_AUTH_REQUIRED",
        { cause: error },
      );
    }
    return {
      accessToken: auth.tokens.access_token,
      accountId: auth.tokens.account_id,
    };
  }

  private async refresh(): Promise<void> {
    if (this.#refreshPromise !== undefined) return await this.#refreshPromise;
    const refresh = this.refreshSignIn().finally(() => {
      if (this.#refreshPromise === refresh) this.#refreshPromise = undefined;
    });
    this.#refreshPromise = refresh;
    await refresh;
  }

  /**
   * Codex's device-code sign-in refreshes a sign-in that still works and
   * returns; one that does not would ask the user, which is declined here.
   */
  private async refreshSignIn(): Promise<void> {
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

function expiresSoon(accessToken: string, now = Date.now()): boolean {
  // Opaque future token formats parse as undefined and still get a native
  // refresh-and-retry on 401.
  const decoded = z.object({ exp: z.number() }).safeParse(jwtPayload(accessToken));
  return decoded.success && decoded.data.exp * 1_000 <= now + 2 * 60_000;
}

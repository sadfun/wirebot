/**
 * Makes the calls of the web app (calls.ts), as the person signed in: with
 * Telegram's signed init data or the browser's session. A refusal surfaces as
 * ApiError with the server's words and code and, for a rejected input, its issues.
 */
import type { AppPrincipal } from "./browser-auth.js";
import type { WebCalls } from "./calls.js";
import type { ValidationIssue } from "./server.js";
import { webApp } from "./telegram.js";

export class ApiError extends Error {
  /** Wirebot's own; what stands between, such as a proxy, has none. */
  public readonly code: string | undefined;
  public readonly issues: readonly ValidationIssue[];

  public constructor(message: string, code?: string, issues: readonly ValidationIssue[] = []) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.issues = issues;
  }
}

/** What a call takes besides the person, which the server adds; some take nothing. */
type Input<Name extends keyof WebCalls> =
  Parameters<WebCalls[Name]> extends [AppPrincipal, infer Given] ? [input: Given] : [];

/** One call to Wirebot; `null` stands for an input or an answer there is none of. */
export async function call<Name extends keyof WebCalls>(
  name: Name,
  ...input: Input<Name>
): Promise<Awaited<ReturnType<WebCalls[Name]>>> {
  try {
    return (await post(name, input[0])) as Awaited<ReturnType<WebCalls[Name]>>;
  } catch (error) {
    const isOut =
      error instanceof ApiError &&
      (error.code === "MINIAPP_UNAUTHORIZED" || error.code === "MINIAPP_FORBIDDEN");
    if (isOut && webApp === undefined) window.dispatchEvent(new Event("wirebot:session-expired"));
    throw error;
  }
}

/** Trades the token of a sign-in link for a session. */
export async function signIn(token: string): Promise<void> {
  await post("login", { token });
}

export async function signOut(): Promise<void> {
  await post("logout");
}

async function post(name: string, input: unknown = null): Promise<unknown> {
  const response = await fetch(`/api/${name}`, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(webApp === undefined
        ? { "X-Wirebot-Request": "1" }
        : { Authorization: `tma ${webApp.initData}` }),
    },
    body: JSON.stringify(input),
  });
  if (response.ok) return await response.json();
  // What answers need not be Wirebot: a tunnel's page about its own error is no JSON.
  const { error, code, issues } = (await response.json().catch(() => ({}))) as {
    readonly error?: string;
    readonly code?: string;
    readonly issues?: readonly ValidationIssue[];
  };
  throw new ApiError(error ?? `Request failed (${response.status}).`, code, issues);
}

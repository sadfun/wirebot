/** The ACP errors Wirebot answers in its own way. */
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2/unstable";

/** The agent said no; what fails a request otherwise is that the agent's process ended. */
export function isRefusal(error: unknown): boolean {
  return error instanceof RequestError;
}

/** The agent is not signed in (`-32000`). */
export function isAuthRequired(error: unknown): boolean {
  return error instanceof RequestError && error.code === -32000;
}

/** The agent has no such session (`-32002`), such as one it no longer keeps. */
export function isSessionNotFound(error: unknown): boolean {
  return error instanceof RequestError && error.code === -32002;
}

/** The same, of a session known to be gone without asking the agent. */
export function sessionNotFound(sessionId: string): RequestError {
  return RequestError.resourceNotFound(sessionId);
}

/** The agent refused a value it was sent (`-32602`). */
export function isInvalidParams(error: unknown): boolean {
  return error instanceof RequestError && error.code === -32602;
}

/** The request was cancelled (`-32800`), as a message is that the agent held when its work was stopped. */
export function isRequestCancelled(error: unknown): boolean {
  return error instanceof RequestError && error.code === -32800;
}

/**
 * An answer to an agent's permission request that nobody was asked for. ACP's
 * own answer only says which option the person picked, and the agent would take
 * a refusal for theirs; an error's words reach it as they are.
 */
export function notAsked(words: string): RequestError {
  return new RequestError(-32603, words);
}

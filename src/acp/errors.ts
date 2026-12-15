/** The ACP errors Wirebot answers in its own way. */
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2/unstable";

/** The agent has no such session (`-32002`), such as one it no longer keeps. */
export function isSessionNotFound(error: unknown): boolean {
  return error instanceof RequestError && error.code === -32002;
}

/** The agent refused a value it was sent (`-32602`). */
export function isInvalidParams(error: unknown): boolean {
  return error instanceof RequestError && error.code === -32602;
}

/** The request was cancelled (`-32800`), as a message is that the agent held when its work was stopped. */
export function isRequestCancelled(error: unknown): boolean {
  return error instanceof RequestError && error.code === -32800;
}

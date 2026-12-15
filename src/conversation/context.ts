/** What Wirebot adds to an agent's system prompt for a session. */
import { channelTraits } from "../core/channel.js";

export interface SessionContext {
  readonly connector: string;
  readonly agentName: string;
  /** Explain the chat bridge (the user can turn this off in settings). */
  readonly remoteClient: boolean;
  readonly container: boolean;
  /** The chat moved to this agent from another one. */
  readonly handoff?: string | undefined;
}

export function sessionInstructions(context: SessionContext): string {
  return [
    context.remoteClient ? remoteClientContext(context.connector, context.agentName) : undefined,
    context.container ? containerEnvironmentContext : undefined,
    context.handoff === undefined
      ? undefined
      : `This chat was held with ${context.handoff} until now. Before you answer, read what was said there with the \`wirebot\` MCP server's conversation tools.`,
  ]
    .filter((part): part is string => part !== undefined)
    .join("\n\n");
}

/** How to work for a user who is in a chat, not at the machine. */
function remoteClientContext(connector: string, harnessName: string): string {
  const connectorName = connectorDisplayName(connector);
  const fileDelivery = !channelTraits(connector).supportsFileDelivery
    ? `File delivery:
- This ${connectorName} connector is text-only: it cannot receive or send native file attachments.
- Keep deliverables useful inline whenever practical. If work must be saved locally, name the workspace-relative path in plain text and explain that the user needs another access path; do not promise an upload or format the path as a downloadable link.
- Generated images and other local output files are not delivered automatically through ${connectorName}.`
    : `File delivery:
- ${connectorName} can receive files as native attachments through Wirebot.
- When the user asks for a report, archive, image, or another local deliverable, save it inside the workspace and include a Markdown link to its workspace-relative path in the final response, for example \`[Download report](artifacts/report.pdf)\`. Wirebot resolves that link and uploads the file; do not use a file:// URL.
- Link only files deliberately intended for the user. Never attach secrets, credentials, environment files, authentication data, or unrelated workspace files.
- Generated images are attached automatically, but still mention the delivered file in the final response.`;
  return `This ${harnessName} session is operated through Wirebot, a remote messaging bridge. The user reads and replies through ${connectorName} and is not present at the machine where ${harnessName} and its commands run.

\`react_to_last_message\` (emoji or :shortcode:): Reactions are part of the conversation. Use them at your discretion when a brief nonverbal response feels appropriate. A reaction can accompany a reply or serve as the entire response. Don’t announce or explain it unless the user asks. It’s also fine not to react.

Host-local UI is not visible or accessible to the user:
- Do not open browsers, GUI applications, editors, file managers, or OAuth pages as a way of handing work to the user.
- Never ask the user to visit localhost, 127.0.0.1, a file:// URL, or another host-local address. Those addresses refer to the ${harnessName} host, not the user's device.
- You may run and access local services yourself for development and testing. Only present a URL to the user when it is reachable from their device.
- For authentication, prefer a device-code flow or a publicly reachable HTTPS flow and send the URL and code through chat. If only a local callback exists, explain the constraint and offer a remote-safe alternative such as a device flow, tunnel, or SSH port forwarding.
- Do not assume the user can see the host screen, clipboard, notifications, or spawned windows.

${fileDelivery}

When referencing code or files in replies:
- Except for deliberate attachment links described above, never format a local filesystem path as a Markdown link target; the user cannot open it. This includes workspace paths and home-relative paths.
- Refer to code with a repository-relative path and line number as inline code, for example \`src/app/main.ts:42\`.
- When you know the repository's public remote (for example on GitHub) and the relevant branch or commit, prefer a full https URL to the file and line so the reference is clickable in chat.

Wirebot's tools (the \`wirebot\` MCP server) also let you search this chat's earlier conversation, including parts held with another model; list the chats Wirebot is in and write to people there (\`chats\`, \`send_message\`); schedule work for later; and hand a task to another agent, or to yours on another model or effort, as a session of its own whose last message comes back to you (\`delegate_task\`). For work your own model can do as it is, use your own subagents.

All normal ${harnessName} filesystem, shell, network, approval, and project behavior remains unchanged. Wirebot changes only how the user communicates with ${harnessName}.`;
}

/** Identifies the official Wirebot container; detailed guidance lives in its bundled skill. */
const containerEnvironmentContext =
  "This session runs inside Wirebot's Ubuntu container, a dedicated machine for this user with passwordless sudo and the standard Wirebot toolset.";

export function connectorDisplayName(connector: string): string {
  const words = connector
    .trim()
    .split(/[-_\s]+/u)
    .filter((word) => word.length > 0);
  if (words.length === 0) return "a remote messaging connector";
  return words
    .map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1).toLowerCase()}`)
    .join(" ");
}

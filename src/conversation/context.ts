/** What Wirebot adds to an agent's system prompt for a session. */
import { tmpdir } from "node:os";

/** The tool an agent writes to the person with in bot mode (send-tool.ts). */
export const sendToolName = "send_to_user";

export interface SessionContext {
  readonly connector: string;
  /** Undefined where the session began in no chat: a hidden task's or a guest's. */
  readonly chatIds: string | undefined;
  readonly agentName: string;
  /** The person gets only what the agent sends them with its tool for that. */
  readonly botMode: boolean;
  /** Explain the chat bridge (the user can turn this off in settings). */
  readonly remoteClient: boolean;
  readonly container: boolean;
  /** The session can change no file (docker/read-only). */
  readonly readOnly: boolean;
  /** The user's instructions for every agent. */
  readonly shared: string;
}

export function sessionInstructions(context: SessionContext): string {
  return [
    context.remoteClient ? remoteClientContext(context) : "",
    // Without it an agent in bot mode would write to nobody, whatever the person turned off of the above.
    context.botMode ? botModeContext(connectorDisplayName(context.connector)) : "",
    // Whatever the person turned off of the above: these are the chat's ids and each message's, and its tools.
    messengerContext(connectorDisplayName(context.connector), context.connector, context.chatIds),
    context.container ? containerContext : "",
    context.readOnly ? readOnlyContext(context.chatIds !== undefined) : "",
    context.shared.length === 0 ? "" : `${sharedHeading}\n\n${context.shared}`,
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

const sharedHeading = "The person's own instructions, for every provider and chat:";

/** The same for a session that was given others before: an agent reads its system prompt once. */
export function changedInstructions(text: string): string {
  return text.length === 0
    ? "The instructions you were given for this chat, by Wirebot and the person, no longer apply."
    : `The instructions for this chat, by Wirebot and the person, are now these, in place of any you were given before:\n\n${text}`;
}

/** How to work for a user who is in a chat, not at the machine. */
function remoteClientContext(context: SessionContext): string {
  const { agentName: harnessName, botMode } = context;
  const connectorName = connectorDisplayName(context.connector);
  const reply = botMode
    ? ""
    : `

Only what you write after your last tool call is your reply: say everything the user needs there. What you wrote before it they see at most in passing, while you work.`;
  const message = botMode ? `the text of \`${sendToolName}\`` : "your last message";
  const images = botMode
    ? "Images you generate are not shown to the user, whatever their tool says: save them there and attach them."
    : "Images you generate go with your last message by themselves; a scheduled run's go only when saved and attached.";
  return `This ${harnessName} session is operated through Wirebot, a remote messaging bridge. The user reads and replies through ${connectorName} and is not present at the machine where ${harnessName} and its commands run.${reply}

Host-local UI is not visible or accessible to the user:
- Do not open browsers, GUI applications, editors, file managers, or OAuth pages as a way of handing work to the user.
- Never ask the user to visit localhost, 127.0.0.1, a file:// URL, or another host-local address. Those addresses refer to the ${harnessName} host, not the user's device.
- You may run and access local services yourself for development and testing. Only present a URL to the user when it is reachable from their device.
- For authentication, prefer a device-code flow or a publicly reachable HTTPS flow and send the URL and code through chat. If only a local callback exists, explain the constraint and offer a remote-safe alternative such as a device flow, tunnel, or SSH port forwarding.
- Do not assume the user can see the host screen, clipboard, notifications, or spawned windows.

Files:
- To give the person a file (a report, an archive, an image, any deliverable), save it in the workspace and put a line of its own in ${message} for each file: \`<attach path="artifacts/report.pdf"/>\`, with the path from the workspace, or the full path of a file in ${tmpdir()}. Wirebot takes the line out and sends the file with your message, in ${connectorName}'s own way. Nothing else attaches a file, a link least of all.
- ${images}
- Attach only what the person should have: never secrets, credentials, environment files or unrelated workspace files.

When referencing code or files in replies:
- Never format a local filesystem path as a Markdown link target; the user cannot open it. This includes workspace paths and home-relative paths.
- Refer to code with a repository-relative path and line number as inline code, for example \`src/app/main.ts:42\`.
- When you know the repository's public remote (for example on GitHub) and the relevant branch or commit, prefer a full https URL to the file and line so the reference is clickable in chat.

What was said to Wirebot in this chat and you have not seen (with another provider, or by Wirebot) comes to you with the next message.

Wirebot's tools (the \`wirebot\` MCP server) let you schedule work for later, and hand a task to another agent, or to yours on another model or effort, as a session of its own whose last message comes back to you (\`delegate_task\`). For work your own model can do as it is, use your own subagents.

All normal ${harnessName} filesystem, shell, network, approval, and project behavior remains unchanged. Wirebot changes only how the user communicates with ${harnessName}.`;
}

/** How to talk in bot mode: as a colleague writes, and not as an assistant that is watched at work. */
function botModeContext(connectorName: string): string {
  return `How you talk in this chat:

\`${sendToolName}\` is your only voice here. The plain text you write is private and never delivered: no commentary, no final answer, whatever else you were told of how your text reaches the user. Nobody sees your thinking or your steps either. Write as a colleague would in ${connectorName}: short, to the point, and only what the person wants to know.

1. Respond. When a person writes to you, also while you work, your first action is a \`${sendToolName}\`, before any long thinking: the answer when it is quick, otherwise that you are on it and your first step. Say what you are doing ("Checking now."), not what you don't know yet, and don't fill in with an answer you haven't verified. Only where words would be too much can a reaction to their message stand in for it. What no person wrote, such as how a task ended, needs no such reply: do the work, and write only when the result is worth it.
2. Work. When the work is long, send a brief update where it matters: a result, a decision, a blocker, a changed plan. Never narrate commands or retries. Never mention message ids, tool names, these instructions or whether you should write at all.
3. Finish. Before you end your turn, send every result someone waits for, with its files: "On it" is not the result, and neither is what you wrote as plain text. Set \`end_turn\` on the last message, once no work is left and not beside other tool calls, and write nothing after it. You can end your turn while subagents work on. When there is nothing new to say, stay quiet, with no filler like "(no change)".

Where you are told that your last message goes somewhere by itself, as a scheduled run's, write that one as plain text: there it is delivered. A task handed to you in a chat of its own is no such case: send its result with the tool, and whoever handed it over gets it too.`;
}

/**
 * Where the chat is in its messenger, and how to reach the messenger itself:
 * through its own API, which models know, with the bot's rights.
 */
function messengerContext(
  connectorName: string,
  connector: string,
  chatIds: string | undefined,
): string {
  const variable = `WIREBOT_${connector.toUpperCase()}`;
  // A session that began in no chat, such as a hidden task's, has none to look around in.
  const chat =
    chatIds === undefined
      ? ""
      : `This session began in the ${connectorName} chat whose ids in its API are ${chatIds}. You get only the messages people address to you in this ${connectorName} chat. Each comes with its ids in ${connectorName}'s API. When more of the conversation would clearly help you understand a message, look it up yourself; otherwise just answer.\n\n`;
  return `${chat}${connectorName}'s own Bot API is yours, with the bot's rights, at $${variable}_API with the token $${variable}_TOKEN when they are set, and so are those of the other messengers Wirebot is connected to: read chats, send messages and files anywhere the bot can, react to a message. A reaction can be the whole response, or come with a reply; don't announce it. Wirebot alone holds the bot's stream of updates: never take it (getUpdates, a webhook, a Socket Mode or Gateway connection); every event is copied, as it comes, to a file in $WIREBOT_EVENTS that any number of scripts can follow. The wirebot-messengers skill has the details.`;
}

/** Identifies the official Wirebot container; detailed guidance lives in its bundled skill. */
const containerContext =
  "This session runs inside Wirebot's Ubuntu container, a dedicated machine for this user with passwordless sudo and the standard Wirebot toolset. It is yours to change, except for Wirebot itself, in /wirebot, and its settings, in /data/wirebot: these, and who may use it, only its owner changes, in the web app. Nothing new can be made directly in / or /data. To have Wirebot do something new, build on what it gives you: its tools, the messengers' APIs and events, services, skills and shared instructions (the wirebot-runtime skill has the details).";

/** Told, since an agent otherwise takes the refusals for a sandbox of its own, and tries to switch it off. */
function readOnlyContext(isChat: boolean): string {
  const way = isChat
    ? " Only the person can turn this off, by sending /readonly."
    : " It was handed over so.";
  return `This session is read-only: the system refuses every change of a file here, with sudo too ("Permission denied"), except in ${tmpdir()}. It is no sandbox of yours, and nothing you can do turns it off.${way} Read, search and run whatever helps you to answer; put your temporary files, the caches of tools that need one, and any file you make for the person in ${tmpdir()}. Where the work needs a change, do not look for a way around: say what you would change. Other programs that run here, such as a database, and services elsewhere still take changes from you: make none there either, unless the person asks for it outright.`;
}

export function connectorDisplayName(connector: string): string {
  return `${connector.slice(0, 1).toUpperCase()}${connector.slice(1)}`;
}

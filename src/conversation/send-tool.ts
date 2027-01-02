/**
 * The tool an agent writes to the person with in bot mode, where nothing else
 * it writes is delivered. Each connector has its own: whether a message can go
 * without a sound depends on the messenger.
 */
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { MessagingChannel } from "../core/channel.js";
import { LastResult, type WirebotTool, wirebotTool } from "../mcp/server.js";
import { KeyedSerialQueue } from "../shared/async.js";
import { BridgeError } from "../shared/errors.js";
import { takeAttachments } from "./attachments.js";
import { sendToolName } from "./context.js";
import { delivered, lostText, stageFiles } from "./output-files.js";

export interface SendToolOptions {
  /** The workspace, which paths of attached files start from. */
  readonly workspace: string;
  readonly outboundDirectory: string;
}

interface Input {
  readonly text: string;
  readonly end_turn?: boolean | undefined;
  readonly silent?: boolean | undefined;
}

const schema = z.strictObject({
  text: z
    .string()
    .trim()
    .min(1)
    .describe(
      `The message, in Markdown: short and to the point, as to a colleague. To send files with it, name each on a line of its own, <attach path="artifacts/report.pdf"/>, by its path from the workspace or its full path in ${tmpdir()}.`,
    ),
  end_turn: z
    .boolean()
    .optional()
    .describe(
      "True on the last message of your turn, once all else is done and sent: the turn ends with it.",
    ),
});
const silentSchema = schema.extend({
  silent: z
    .boolean()
    .optional()
    .describe("Deliver it without a sound: for what can wait until the person looks."),
});

export function sendTool(
  channel: MessagingChannel,
  { workspace, outboundDirectory }: SendToolOptions,
): WirebotTool {
  /** What is on its way to each chat, in the order the agent sent it. */
  const sending = new KeyedSerialQueue();
  return wirebotTool<z.ZodObject>({
    name: sendToolName,
    description:
      "Send the person a message in this chat. It is the only way your words reach them: the plain text you write, your last message too, is never delivered. For the session's main agent alone: a subagent reports to the agent that started it.",
    atHand: true,
    inputSchema: channel.sendsSilently === true ? silentSchema : schema,
    execute: async (input, session) => {
      const { text: written, silent, end_turn: isLast } = input as unknown as Input;
      const { text, paths } = takeAttachments(written);
      const chat = session.origin.conversationKey;
      return await sending.run(chat, async () => {
        const { invocation } = session;
        if (invocation.responder === undefined) {
          throw new BridgeError(
            "Nobody waits for a message from this turn. In a scheduled run, write what the person should get as your last message: Wirebot posts it.",
          );
        }
        const staging = join(outboundDirectory, crypto.randomUUID());
        try {
          const { files, unattached } = await stageFiles({ workspace, attached: paths }, staging);
          if (text.length === 0 && files.length === 0) {
            throw new BridgeError(unattached ?? "There is nothing in the message.");
          }
          const message = { text, attachments: files, silent: silent === true };
          const lost = await channel.publish(chat, message);
          session.sent({ text, files: delivered(files, lost) }, invocation);
          const missing = [unattached, lostText(lost)].filter(Boolean).join(" ");
          if (missing.length > 0) return `Sent, but not whole. ${missing}`;
          return isLast === true ? new LastResult("Sent. End your turn here.") : "Sent.";
        } finally {
          void rm(staging, { recursive: true, force: true }).catch(() => undefined);
        }
      });
    },
  });
}

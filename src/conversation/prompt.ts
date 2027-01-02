/** What the agent receives for a chat message: its words, its files, and context about it. */
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { InboundAttachment, MessageContext } from "../core/channel.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { VoiceTranscriber } from "../transcription/service.js";
import { connectorDisplayName } from "./context.js";

const imageTypes: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** The message's text, with the files it carries listed for the agent. */
export function messageText(
  text: string,
  connector: string,
  files: readonly InboundAttachment[],
): string {
  if (files.length === 0) return text;
  const list = files
    .map((file) => `- ${file.description}: ${JSON.stringify(file.path)}`)
    .join("\n");
  return `${text}\n\n${connectorDisplayName(connector)} files available in the local workspace:\n${list}`;
}

/** Whether an attachment can go to the agent as an image block. */
export function isInlineImage(attachment: InboundAttachment): boolean {
  return (
    attachment.kind === "image" && imageTypes[extname(attachment.path).toLowerCase()] !== undefined
  );
}

/**
 * Context first, as its own blocks, then the message and its images. Nobody
 * quoted in the context can end its block, or begin another in Wirebot's name.
 */
export async function promptBlocks(
  text: string,
  images: readonly InboundAttachment[],
  context: Readonly<Record<string, string>> = {},
): Promise<readonly ContentBlock[]> {
  const contextBlocks = Object.entries(context).map(
    ([name, value]): ContentBlock => ({
      type: "text",
      text: `<context name="${name}">\n${value.replaceAll(/<(?=\/?context[\s>])/giu, "<\\")}\n</context>`,
    }),
  );
  const imageBlocks = await Promise.all(
    images.map(
      async (image): Promise<ContentBlock> => ({
        type: "image",
        mimeType: imageTypes[extname(image.path).toLowerCase()] ?? "image/png",
        data: (await readFile(image.path)).toString("base64"),
      }),
    ),
  );
  return [...contextBlocks, { type: "text", text }, ...imageBlocks];
}

/** A message as the agent gets it: its words, its voice messages' transcripts among them, and its files. */
export interface Said {
  readonly text: string;
  readonly attachments: readonly InboundAttachment[];
}

/** A person's message as it came: its voice not turned into words yet. */
export interface Message extends Said {
  /** Who wrote it. */
  readonly sender: string;
  /** It is a command of the agent's own, which goes alone: agents read one only as a prompt's one block. */
  readonly isCommand: boolean;
  readonly syntheticText: boolean;
  readonly context?: MessageContext | undefined;
}

/**
 * Voice messages as text. Transcription is best-effort: a failure forwards the
 * recording as a file instead of failing the message.
 */
export async function withTranscripts(
  text: string,
  synthetic: boolean,
  attachments: readonly InboundAttachment[],
  transcriber: VoiceTranscriber | undefined,
  logger: Logger,
): Promise<Said> {
  const voice = attachments.filter((attachment) => attachment.kind === "voice");
  if (voice.length === 0 || transcriber === undefined) return { text, attachments };
  try {
    const transcripts = await Promise.all(
      voice.map(async (file) => await transcriber.transcribe(file.path)),
    );
    // The recording stays the agent's to use, marked so that it is not transcribed again.
    const listed = attachments.map((attachment) =>
      attachment.kind === "voice"
        ? { ...attachment, description: `${attachment.description}, already transcribed above` }
        : attachment,
    );
    // A message that is nothing but the sender's voice is their words.
    const [only] = transcripts;
    if (synthetic && transcripts.length === 1 && only !== undefined) {
      return { text: only, attachments: listed };
    }
    // Beside other words, each says whose it is: the sender's own, or a message it replies to.
    const blocks = transcripts.map(
      (transcript, index) =>
        `${voice[index]?.description ?? "Voice message"} transcript:\n${transcript}`,
    );
    const words = [synthetic ? "" : text.trim(), ...blocks].filter((part) => part.length > 0);
    return { text: words.join("\n\n"), attachments: listed };
  } catch (error) {
    logger.warn("Voice transcription failed; forwarding the voice message untranscribed", {
      error: errorMessage(error),
    });
    const notice =
      "Note: voice transcription is unavailable, so the voice message is forwarded untranscribed as an audio file.";
    const words = [text.trim(), notice].filter((part) => part.length > 0);
    return { text: words.join("\n\n"), attachments };
  }
}

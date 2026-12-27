/**
 * A scheduled run's answer: its last message, posted in the schedule's chat
 * once the run is done, and kept in the chat's record as posted, where its
 * agent reads it. The word for having nothing to say posts nothing.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { takeAttachments } from "../conversation/attachments.js";
import { delivered, stageFiles, unattachedText } from "../conversation/output-files.js";
import type { RunAnswer } from "../conversation/service.js";
import { modelOf } from "../conversation/sessions.js";
import type { Transcripts } from "../conversation/transcript.js";
import type { LostFile, OutboundMessage, ProviderReference } from "../core/channel.js";
import { nothingToSay } from "./prompt.js";
import type { AutomationDefinition, AutomationRun } from "./types.js";

export interface AnswerPosting {
  readonly transcripts: Transcripts;
  /** The workspace, which attached files live in. */
  readonly workspace: string;
  readonly outboundDirectory: string;
  publish(target: ProviderReference, message: OutboundMessage): Promise<readonly LostFile[]>;
}

export async function postAnswer(
  posting: AnswerPosting,
  automation: AutomationDefinition,
  run: AutomationRun,
  { reply, session }: RunAnswer,
): Promise<void> {
  const answer = reply.text.trim();
  if (answer.length === 0 || answer === nothingToSay) return;
  const { text, paths } = takeAttachments(answer);
  const staging = join(posting.outboundDirectory, crypto.randomUUID());
  try {
    const { workspace } = posting;
    const { files, unavailable } = await stageFiles({ workspace, attached: paths }, staging);
    const unattached = unattachedText(unavailable);
    const message: OutboundMessage = {
      text: [`⏱ ${automation.name}`, text, unattached && `⚠️ ${unattached}`]
        .filter(Boolean)
        .join("\n\n"),
      ...(files.length === 0 ? {} : { attachments: files }),
      actions: [{ label: "Continue this run", command: { name: "continue", args: run.id } }],
    };
    const lost = await posting.publish(automation.deliveryTarget, message);
    const sent = delivered(files, lost);
    await posting.transcripts.append(automation.conversation.id, {
      at: new Date().toISOString(),
      role: "agent",
      agent: session.agent.id,
      ...modelOf(session.configOptions),
      session: session.ref.sessionId,
      ...(sent.length === 0 ? {} : { files: sent }),
      text: message.text,
    });
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

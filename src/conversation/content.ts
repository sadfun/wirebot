/** ACP content as a chat shows it: its text, its images as files, a plan as steps. */
import type {
  ContentBlock,
  PlanUpdateContent,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { known } from "../acp/known.js";
import type { ProgressPlanStep } from "../core/channel.js";

export function textOf(content: readonly ContentBlock[]): string {
  return content
    .map((block) => (block.type === "text" && "text" in block ? block.text : ""))
    .join("");
}

export type ImageBlock = Extract<ContentBlock, { type: "image" }>;

/** The file extension for an image's MIME type. */
export function imageExtension(image: ImageBlock): string {
  return image.mimeType.split("/")[1]?.replace(/[^a-z0-9]/giu, "") || "png";
}

export function planSteps(content: PlanUpdateContent): readonly ProgressPlanStep[] {
  const plan = known(content, "type");
  if (plan.type === "markdown") {
    return plan.content
      .split("\n")
      .map((line) => line.replace(/^\s*(?:[-*]|\d+\.)\s*(?:\[[ x]\]\s*)?/iu, "").trim())
      .filter((line) => line.length > 0)
      .map((step) => ({ step, status: "pending" }));
  }
  if (plan.type !== "items") return [];
  return plan.entries.map((entry) => ({
    step: entry.content,
    status:
      entry.status === "completed"
        ? "completed"
        : entry.status === "in_progress"
          ? "inProgress"
          : "pending",
  }));
}

import type { ProgressSnapshot } from "../core/channel.js";
import { compactTruncate, truncate } from "../shared/text.js";

/**
 * The work so far, as a reply shows it while it works. `marked` starts it with a bar, for a
 * place that does not draw it as a quote itself.
 */
export function formatThinkingBlock(progress: ProgressSnapshot, marked = true): string {
  const text =
    progress.plan.length > 1
      ? formatPlanProgress(progress)
      : formatActionProgress(progress, marked);
  return truncate(text, 800);
}

function formatActionProgress(progress: ProgressSnapshot, marked: boolean): string {
  const heading = firstLine(progress.summary) || firstLine(progress.message) || "Thinking…";
  const maximumVisibleActions = 4;
  const hiddenActions = Math.max(0, progress.actions.length - maximumVisibleActions);
  const visibleActions = progress.actions.slice(-maximumVisibleActions);
  const rows = [
    ...(hiddenActions === 0 ? [] : [`<${hiddenActions} more actions>`]),
    ...visibleActions.map((action) => action.label),
  ];
  return [
    `${marked ? "▌ " : ""}${compactTruncate(heading, 180)}`,
    ...rows.map(
      (row, index) => `${index === rows.length - 1 ? "└" : "├"} ${compactTruncate(row, 180)}`,
    ),
  ].join("\n");
}

function formatPlanProgress(progress: ProgressSnapshot): string {
  const currentIndex = progress.plan.findIndex((step) => step.status === "inProgress");
  const fallbackIndex = progress.plan.findIndex((step) => step.status === "pending");
  const activeIndex = currentIndex === -1 ? fallbackIndex : currentIndex;
  const context = firstLine(progress.summary) || progress.actions.at(-1)?.label || "";
  const reasoningMessage = progress.message?.trim();
  const lines: string[] = [];

  progress.plan.forEach((step, index) => {
    const isCurrent = index === activeIndex;
    if (isCurrent && lines.length > 0) lines.push("");
    const marker = step.status === "completed" ? "✓" : isCurrent ? "→" : "○";
    const suffix = isCurrent && context.length > 0 ? ` (${compactTruncate(context, 140)})` : "";
    lines.push(`${marker} ${compactTruncate(step.step, 180)}${suffix}`);
    if (isCurrent && reasoningMessage !== undefined && reasoningMessage !== context) {
      lines.push(compactTruncate(reasoningMessage, 240));
    }
    if (isCurrent && index < progress.plan.length - 1) lines.push("");
  });

  return lines.join("\n");
}

function firstLine(text: string | undefined): string {
  return text?.trim().split("\n", 1)[0]?.trim() ?? "";
}

export function splitMessageText(text: string, limit: number): readonly string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    const candidate = remaining.slice(0, limit);
    const newline = candidate.lastIndexOf("\n");
    const preferredSplit = newline > limit / 2 ? newline : limit;
    const splitAt = safeUtf16Boundary(remaining, preferredSplit);
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n/, "");
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

function safeUtf16Boundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
    ? index - 1
    : index;
}

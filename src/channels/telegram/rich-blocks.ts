/** Telegram's rich messages as text: their blocks as the Markdown they would be written in. */
import type { RichBlock, RichBlockCaption, RichText } from "grammy/types";
import { capitalize } from "../../shared/text.js";
import type { TakeMedia } from "./carried-files.js";
import { cleanLines, indent, locationSummary } from "./summaries.js";

export function describeRichBlocks(blocks: readonly RichBlock[], take: TakeMedia): string[] {
  const lines: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "paragraph":
      case "footer":
      case "thinking":
        lines.push(flattenRichText(block.text));
        break;
      case "heading":
        lines.push(`${"#".repeat(block.size)} ${flattenRichText(block.text)}`);
        break;
      case "pre":
        lines.push(`\`\`\`${block.language ?? ""}\n${flattenRichText(block.text)}\n\`\`\``);
        break;
      case "buttons":
        lines.push(block.buttons.map((button) => `[${flattenRichText(button.text)}]`).join(" "));
        break;
      case "divider":
        lines.push("---");
        break;
      case "mathematical_expression":
        lines.push(`$${block.expression}$`);
        break;
      case "anchor":
        break;
      case "list":
        for (const item of block.items) {
          const mark = item.has_checkbox ? `[${item.is_checked ? "x" : " "}] ` : "";
          const body = describeRichBlocks(item.blocks, take).join(" ");
          lines.push(`- ${mark}${body}`);
        }
        break;
      case "blockquote":
      case "expandable_blockquote":
        lines.push(...describeRichBlocks(block.blocks, take).map((line) => `> ${line}`));
        if (block.credit !== undefined) lines.push(`> — ${flattenRichText(block.credit)}`);
        break;
      case "pullquote":
        lines.push(`> ${flattenRichText(block.text)}`);
        if (block.credit !== undefined) lines.push(`> — ${flattenRichText(block.credit)}`);
        break;
      case "collage":
      case "slideshow":
        lines.push(...describeRichBlocks(block.blocks, take));
        lines.push(richCaption(block.caption));
        break;
      case "table":
        for (const row of block.cells) {
          lines.push(row.map((cell) => (cell.text ? flattenRichText(cell.text) : "")).join(" | "));
        }
        if (block.caption !== undefined) lines.push(flattenRichText(block.caption));
        break;
      case "details":
        lines.push(`Details: ${flattenRichText(block.summary)}`);
        lines.push(...indent(describeRichBlocks(block.blocks, take)));
        break;
      case "map":
        lines.push(locationSummary(block.location));
        lines.push(richCaption(block.caption));
        break;
      case "animation":
      case "audio":
      case "document":
      case "photo":
      case "video":
      case "voice_note": {
        const carrier = block.type === "voice_note" ? { voice: block.voice_note } : block;
        const kinds = take(carrier, "rich-message").map(({ kind }) => capitalize(kind));
        lines.push(richCaption(block.caption) || `[${kinds.join(", ")}]`);
        break;
      }
    }
  }
  return cleanLines(lines);
}

function flattenRichText(text: RichText): string {
  if (typeof text === "string") return text;
  if (Array.isArray(text)) return text.map(flattenRichText).join("");
  if (text.type === "custom_emoji") return text.alternative_text;
  if (text.type === "mathematical_expression") return `$${text.expression}$`;
  if (text.type === "anchor") return "";
  if (text.type === "button") return `[${flattenRichText(text.button.text)}]`;
  const value = flattenRichText(text.text);
  return text.type === "url" && !value.includes(text.url) ? `${value} (${text.url})` : value;
}

function richCaption(caption: RichBlockCaption | undefined): string {
  if (caption === undefined) return "";
  const credit = caption.credit === undefined ? "" : ` — ${flattenRichText(caption.credit)}`;
  return `${flattenRichText(caption.text)}${credit}`;
}

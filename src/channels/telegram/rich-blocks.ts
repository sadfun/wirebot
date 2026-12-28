/** Telegram's rich messages as text: their blocks as the Markdown they would be written in. */
import type { RichBlock, RichBlockCaption, RichText } from "grammy/types";
import {
  addPhoto,
  addStandardFile,
  animationName,
  audioName,
  type CarriedFiles,
  type ContextKind,
} from "./carried-files.js";
import { cleanLines, indent, locationSummary } from "./summaries.js";

export function describeRichBlocks(
  blocks: readonly RichBlock[],
  state: CarriedFiles,
  context: ContextKind,
): string[] {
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
          const body = describeRichBlocks(item.blocks, state, context).join(" ");
          lines.push(`- ${mark}${body}`);
        }
        break;
      case "blockquote":
      case "expandable_blockquote":
        lines.push(...describeRichBlocks(block.blocks, state, context).map((line) => `> ${line}`));
        if (block.credit !== undefined) lines.push(`> — ${flattenRichText(block.credit)}`);
        break;
      case "pullquote":
        lines.push(`> ${flattenRichText(block.text)}`);
        if (block.credit !== undefined) lines.push(`> — ${flattenRichText(block.credit)}`);
        break;
      case "collage":
      case "slideshow":
        lines.push(...describeRichBlocks(block.blocks, state, context));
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
        lines.push(...indent(describeRichBlocks(block.blocks, state, context)));
        break;
      case "map":
        lines.push(locationSummary(block.location));
        lines.push(richCaption(block.caption));
        break;
      case "animation":
        addStandardFile(
          state,
          context,
          "rich-message animation",
          block.animation,
          animationName(block.animation),
        );
        lines.push(richCaption(block.caption) || "[Animation]");
        break;
      case "audio":
        addStandardFile(state, context, "rich-message audio", block.audio, audioName(block.audio));
        lines.push(richCaption(block.caption) || "[Audio]");
        break;
      case "document":
        addStandardFile(state, context, "rich-message document", block.document, "document.bin");
        lines.push(richCaption(block.caption) || "[Document]");
        break;
      case "photo":
        addPhoto(state, context, "rich-message photo", block.photo);
        lines.push(richCaption(block.caption) || "[Photo]");
        break;
      case "video":
        addStandardFile(state, context, "rich-message video", block.video, "rich-video.mp4");
        lines.push(richCaption(block.caption) || "[Video]");
        break;
      case "voice_note":
        addStandardFile(
          state,
          context,
          "rich-message voice note",
          block.voice_note,
          "rich-voice.ogg",
        );
        lines.push(richCaption(block.caption) || "[Voice message]");
        break;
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

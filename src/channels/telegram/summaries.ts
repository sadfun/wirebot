/** Telegram's structured messages as text: polls, checklists, contacts, places, stickers and games. */
import type { Message } from "grammy/types";
import { capitalize, truncate } from "../../shared/text.js";
import {
  addLivePhoto,
  addPhoto,
  addStandardFile,
  addSticker,
  animationName,
  audioName,
  type CarriedFiles,
  type ContextKind,
} from "./carried-files.js";
import { chatName, userName } from "./names.js";

export function pollSummary(
  poll: NonNullable<Message["poll"]>,
  state: CarriedFiles,
  context: ContextKind,
): string[] {
  const status = poll.is_closed ? "closed" : "open";
  const lines = [
    `Poll: ${poll.question} (${poll.type}, ${status}, ${poll.total_voter_count} votes)`,
  ];
  const correct = new Set(poll.correct_option_ids ?? []);
  for (const [index, option] of poll.options.entries()) {
    const mark = correct.has(index) ? " [correct]" : "";
    lines.push(`- ${option.text} — ${option.voter_count} votes${mark}`);
    if (option.media !== undefined) {
      lines.push(...indent(describePollMedia(option.media, state, context, `option ${index + 1}`)));
    }
  }
  if (poll.description) lines.push(`Description: ${poll.description}`);
  if (poll.media !== undefined) {
    lines.push(...describePollMedia(poll.media, state, context, "poll"));
  }
  if (poll.explanation) lines.push(`Explanation: ${poll.explanation}`);
  if (poll.explanation_media !== undefined) {
    lines.push(...describePollMedia(poll.explanation_media, state, context, "explanation"));
  }
  return lines;
}

function describePollMedia(
  media: NonNullable<NonNullable<Message["poll"]>["media"]>,
  state: CarriedFiles,
  context: ContextKind,
  label: string,
): string[] {
  if (media.animation !== undefined) {
    addStandardFile(
      state,
      context,
      `${label} animation`,
      media.animation,
      animationName(media.animation),
    );
    return [`${capitalize(label)} media: animation`];
  }
  if (media.audio !== undefined) {
    addStandardFile(state, context, `${label} audio`, media.audio, audioName(media.audio));
    return [`${capitalize(label)} media: audio`];
  }
  if (media.document !== undefined) {
    addStandardFile(state, context, `${label} document`, media.document, "poll-document.bin");
    return [`${capitalize(label)} media: document`];
  }
  if (media.live_photo !== undefined) {
    addLivePhoto(state, context, media.live_photo, `${label} live photo`);
    return [`${capitalize(label)} media: live photo`];
  }
  if (media.photo !== undefined) {
    addPhoto(state, context, `${label} photo`, media.photo);
    return [`${capitalize(label)} media: photo`];
  }
  if (media.sticker !== undefined) {
    addSticker(state, context, media.sticker, `${label} sticker`);
    return [`${capitalize(label)} media: ${stickerSummary(media.sticker)}`];
  }
  if (media.video !== undefined) {
    addStandardFile(state, context, `${label} video`, media.video, "poll-video.mp4");
    return [`${capitalize(label)} media: video`];
  }
  if (media.venue !== undefined)
    return [`${capitalize(label)} media: ${venueSummary(media.venue)}`];
  if (media.location !== undefined) {
    return [`${capitalize(label)} media: ${locationSummary(media.location)}`];
  }
  if (media.link !== undefined) return [`${capitalize(label)} link: ${media.link.url}`];
  return [];
}

export function checklistSummary(checklist: NonNullable<Message["checklist"]>): string[] {
  const lines = [`Checklist: ${checklist.title}`];
  for (const task of checklist.tasks) {
    const completed =
      task.completed_by_user !== undefined ||
      task.completed_by_chat !== undefined ||
      (task.completion_date !== undefined && task.completion_date !== 0);
    const actor = task.completed_by_user
      ? ` by ${userName(task.completed_by_user)}`
      : task.completed_by_chat
        ? ` by ${chatName(task.completed_by_chat)}`
        : "";
    lines.push(`- [${completed ? "x" : " "}] ${task.text}${actor}`);
  }
  return lines;
}

export function gameSummary(
  game: NonNullable<Message["game"]>,
  state: CarriedFiles,
  context: ContextKind,
): string[] {
  addPhoto(state, context, "game photo", game.photo);
  if (game.animation !== undefined) {
    addStandardFile(
      state,
      context,
      "game animation",
      game.animation,
      animationName(game.animation),
    );
  }
  return cleanLines([`Game: ${game.title} — ${game.description}`, game.text?.trim() || undefined]);
}

export function contactSummary(contact: NonNullable<Message["contact"]>): string {
  const name = [contact.first_name, contact.last_name].filter(Boolean).join(" ");
  const details = [`Contact: ${name} — ${contact.phone_number}`];
  if (contact.user_id !== undefined) details.push(`Telegram user #${contact.user_id}`);
  if (contact.vcard) details.push(`vCard: ${truncate(contact.vcard.replaceAll("\n", " "), 500)}`);
  return details.join("; ");
}

export function locationSummary(location: NonNullable<Message["location"]>): string {
  const details = [`Location: ${location.latitude}, ${location.longitude}`];
  if (location.horizontal_accuracy !== undefined) {
    details.push(`accuracy ${location.horizontal_accuracy} m`);
  }
  if (location.live_period !== undefined) details.push(`live ${location.live_period} s`);
  if (location.heading !== undefined) details.push(`heading ${location.heading}°`);
  if (location.proximity_alert_radius !== undefined) {
    details.push(`proximity ${location.proximity_alert_radius} m`);
  }
  return details.join("; ");
}

export function venueSummary(venue: NonNullable<Message["venue"]>): string {
  const placeIds = [
    venue.foursquare_id ? `Foursquare ${venue.foursquare_id}` : undefined,
    venue.google_place_id ? `Google ${venue.google_place_id}` : undefined,
  ].filter(Boolean);
  const suffix = placeIds.length === 0 ? "" : `; ${placeIds.join(", ")}`;
  return `Venue: ${venue.title} — ${venue.address}; ${venue.location.latitude}, ${venue.location.longitude}${suffix}`;
}

export function stickerSummary(sticker: NonNullable<Message["sticker"]>): string {
  const format = sticker.is_video ? "video" : sticker.is_animated ? "animated" : "static";
  const emoji = sticker.emoji ? ` ${sticker.emoji}` : "";
  const set = sticker.set_name ? `, set ${sticker.set_name}` : "";
  return `Sticker${emoji} (${format}${set})`;
}

export function cleanLines(lines: readonly (string | undefined)[]): string[] {
  return lines.filter((line): line is string => line !== undefined && line.trim().length > 0);
}

export function indent(lines: readonly string[]): string[] {
  return lines.map((line) => `  ${line}`);
}

/** Telegram's structured messages as text: polls, checklists, contacts, places and stickers. */
import type { Message } from "grammy/types";
import { capitalize, truncate } from "../../shared/text.js";
import type { TakeMedia } from "./carried-files.js";
import { chatName, userName } from "./names.js";

type Poll = NonNullable<Message["poll"]>;

export function pollSummary(poll: Poll, take: TakeMedia): string[] {
  const status = poll.is_closed ? "closed" : "open";
  const lines = [
    `Poll: ${poll.question} (${poll.type}, ${status}, ${poll.total_voter_count} votes)`,
  ];
  const correct = new Set(poll.correct_option_ids ?? []);
  for (const [index, option] of poll.options.entries()) {
    const mark = correct.has(index) ? " [correct]" : "";
    lines.push(`- ${option.text} — ${option.voter_count} votes${mark}`);
    lines.push(...indent(pollMedia(option.media, `option ${index + 1}`, take)));
  }
  if (poll.description) lines.push(`Description: ${poll.description}`);
  lines.push(...pollMedia(poll.media, "poll", take));
  if (poll.explanation) lines.push(`Explanation: ${poll.explanation}`);
  lines.push(...pollMedia(poll.explanation_media, "explanation", take));
  return lines;
}

/** A line on what comes with a part of a poll, where anything does. */
function pollMedia(media: Poll["media"], part: string, take: TakeMedia): string[] {
  if (media === undefined) return [];
  if (media.link !== undefined) return [`${capitalize(part)} link: ${media.link.url}`];
  const taken = take(media, part).map(({ kind }) => kind);
  if (media.sticker !== undefined) taken.push(stickerSummary(media.sticker));
  else if (media.venue !== undefined) taken.push(venueSummary(media.venue));
  else if (media.location !== undefined) taken.push(locationSummary(media.location));
  return taken.map((what) => `${capitalize(part)} media: ${what}`);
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

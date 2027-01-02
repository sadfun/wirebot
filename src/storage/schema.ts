/**
 * What Wirebot keeps, in wirebot/wirebot.db of its data folder: a folder of its
 * own, which the agents read and cannot change (docker/apart). Most tables hold
 * things whole, as JSON, beside what they are looked up by, which SQLite reads
 * out of it itself: a new optional field takes no step here.
 */
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../shared/logger.js";
import { Database, type Migration } from "./database.js";
import { takeOver } from "./old-files.js";

const tables = [
  "create table settings (id integer primary key check (id = 1), settings text not null) strict",
  // The agent each chat talks to, and where in its record the conversation starts: at the last /new.
  "create table conversations (chat text primary key, active text, start integer not null) strict",
  // A chat's session with each agent it has talked to, and how much of the record that was given.
  `create table chat_sessions (
    chat text not null references conversations on delete cascade,
    agent text not null,
    session text not null,
    seen integer not null,
    primary key (chat, agent)
  ) strict`,
  // The options each session last had, and a digest of the instructions it was given.
  "create table sessions (key text primary key, options text not null, instructions text) strict",
  // What was said in each chat, numbered from 0; the chat by a digest of its key.
  `create table entries (
    chat text not null,
    number integer not null,
    entry text not null,
    primary key (chat, number)
  ) strict`,
  `create table turns (
    -- Whoever goes on with a turn holds its number for a while: it never comes to name another.
    id integer primary key autoincrement,
    turn text not null,
    state text not null check (state in ('waiting', 'working')),
    key text not null as (turn ->> 'key'),
    chat text not null as (turn ->> 'chat')
  ) strict`,
  `create table tasks (
    number integer primary key,
    task text not null,
    id text not null unique as (task ->> 'id'),
    chat text not null as (coalesce(task ->> '$.opened.key', 'task:' || (task ->> 'id'))),
    giver text not null as (task ->> '$.from.chat'),
    state text not null as (task ->> 'state')
  ) strict`,
  "create index tasks_by_chat on tasks (chat)",
  "create index tasks_by_giver on tasks (giver, state)",
  // One-offs that ran are over, and off the list: a message of such a run still leads to its session.
  `create table schedules (
    id text primary key,
    schedule text not null,
    is_over integer not null default 0
  ) strict`,
  `create table runs (
    id text primary key,
    run text not null,
    schedule text not null as (run ->> 'automationId') references schedules on delete cascade,
    status text not null as (run ->> 'status')
  ) strict`,
  "create index runs_by_schedule on runs (schedule, status)",
  "create table chats (key text primary key, chat text not null) strict",
];

/** Whom the bots met, for the owner to let in: see `Access`. */
const met = `create table met (
  messenger text not null,
  kind text not null,
  id text not null,
  name text not null,
  detail text,
  at text not null,
  primary key (messenger, kind, id)
) strict`;

/** Open what Wirebot keeps in its data folder; the first time, with what it kept there up to 0.6. */
export function openStorage(folder: string, logger: Logger): Database {
  const migrations: readonly Migration[] = [
    (database) => {
      for (const table of tables) database.run(table);
      takeOver(folder, database, logger);
    },
    (database) => {
      database.run(met);
    },
    (database) => {
      // A session keeps the mode it began in: an agent reads its system prompt once.
      database.run("alter table sessions add column bot_mode integer not null default 0");
    },
  ];
  const own = join(folder, "wirebot");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  moveIn(join(folder, "wirebot.db"), join(own, "wirebot.db"), logger);
  return new Database(join(own, "wirebot.db"), migrations);
}

/** Up to 0.7.0-beta3 the database was in the data folder itself. Its log goes first: it is the latest of it. */
function moveIn(old: string, path: string, logger: Logger): void {
  if (!existsSync(old)) return;
  if (existsSync(path)) {
    logger.warn("An older Wirebot ran since, and what it kept is not taken over", { old });
    return;
  }
  if (existsSync(`${old}-wal`)) renameSync(`${old}-wal`, `${path}-wal`);
  renameSync(old, path);
}

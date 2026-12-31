/**
 * What Wirebot kept in files up to 0.6, put into the first schema of its
 * database. A part of that step, so it stays as it is while the stores change:
 * nothing here is theirs. The files are left where they are, for whoever goes
 * back to the older version.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Logger } from "../shared/logger.js";
import type { Database } from "./database.js";

type ById<T> = Readonly<Record<string, T>>;

interface OldSession {
  readonly sessionId: string;
  /** Null in some betas of 0.6. */
  readonly seen: number | null;
}

interface OldConversations {
  readonly version: number;
  readonly conversations: ById<{
    readonly active: string | null;
    readonly start: number;
    readonly sessions: ById<OldSession>;
    /** All that a chat had up to 0.5: a thread of Codex's, whose ACP adapter kept their ids. */
    readonly activeThreadId: string;
  }>;
}

interface OldSchedule {
  readonly id: string;
  readonly notificationPolicy?: unknown;
  readonly schedule: object;
}

/** Lines ended at these too for the reader of the records, whose count of them `seen` keeps. */
const lineEnd = /\r?\n|[\r\u2028\u2029]/u;

export function takeOver(folder: string, database: Database, logger: Logger): void {
  /** Put in what a file of one of these versions holds, whole or not at all. */
  const take = <Old>(name: string, versions: readonly number[], put: (old: Old) => void): void => {
    const path = join(folder, name);
    const text = contents(path);
    if (text === undefined) return;
    try {
      const old = JSON.parse(text) as Old & { readonly version: number };
      if (!versions.includes(old.version)) throw new Error("It is of no version known here.");
      database.transaction(() => put(old));
    } catch (error) {
      // Without its schedules Wirebot would look well and do nothing.
      if (name === "automations.json") throw new Error(`Could not read ${path}.`, { cause: error });
      logger.warn("Left out a file of an older Wirebot that could not be read", { path, error });
    }
  };

  take<{ readonly version: number }>("settings.json", [1, 2], ({ version: _, ...settings }) => {
    database.run("insert into settings values (1, $settings)", {
      settings: JSON.stringify(settings),
    });
  });

  take<OldConversations>("conversations.json", [2, 4], ({ version, conversations }) => {
    for (const [chat, old] of Object.entries(conversations)) {
      const thread = { codex: { sessionId: old.activeThreadId, seen: 0 } };
      const { active, start, sessions } =
        version === 2 ? { active: "codex", start: 0, sessions: thread } : old;
      database.run("insert into conversations values ($chat, $active, $start)", {
        chat,
        active,
        start,
      });
      for (const [agent, { sessionId, seen }] of Object.entries<OldSession>(sessions)) {
        database.run("insert into chat_sessions values ($chat, $agent, $sessionId, $seen)", {
          chat,
          agent,
          sessionId,
          seen: seen ?? 0,
        });
      }
    }
  });

  take<{ sessions: ById<{ options: unknown; instructions?: string }> }>(
    "sessions.json",
    [1],
    ({ sessions }) => {
      for (const [key, { options, instructions = null }] of Object.entries(sessions)) {
        database.run("insert into sessions values ($key, $options, $instructions)", {
          key,
          options: JSON.stringify(options),
          instructions,
        });
      }
    },
  );

  take<{ turns: readonly object[] }>("turns.json", [1], ({ turns }) => {
    for (const turn of turns) {
      database.run("insert into turns (turn, state) values ($turn, 'working')", {
        turn: JSON.stringify(turn),
      });
    }
  });

  take<{ tasks: readonly { id: string; opened?: { key: string } }[] }>(
    "tasks.json",
    [1],
    ({ tasks }) => {
      for (const task of tasks) {
        database.run("insert or ignore into tasks (task, chat) values ($task, $chat)", {
          task: JSON.stringify(task),
          chat: task.opened?.key ?? `task:${task.id}`,
        });
      }
    },
  );

  take<{
    automations: ById<OldSchedule>;
    finished?: ById<OldSchedule>;
    runs: ById<{ automationId: string }>;
  }>("automations.json", [1, 2], ({ automations, finished = {}, runs }) => {
    for (const [schedules, isOver] of [[automations, 0] as const, [finished, 1] as const]) {
      for (const { notificationPolicy: _, ...one } of Object.values(schedules)) {
        // While each had a rule, it did not say so.
        const schedule = { ...one, schedule: { type: "recurring", ...one.schedule } };
        database.run("insert or ignore into schedules values ($id, $schedule, $isOver)", {
          id: one.id,
          schedule: JSON.stringify(schedule),
          isOver,
        });
      }
    }
    for (const [id, run] of Object.entries(runs)) {
      database.run(
        `insert into runs (id, run)
         select $id, $run where exists (select 1 from schedules where id = $schedule)`,
        { id, run: JSON.stringify(run), schedule: run.automationId },
      );
    }
  });

  take<{ chats: ById<object> }>("chats.json", [1], ({ chats }) => {
    for (const [key, chat] of Object.entries(chats)) {
      database.run("insert into chats values ($key, $chat)", { key, chat: JSON.stringify(chat) });
    }
  });

  const records = join(folder, "transcripts");
  for (const name of unlessMissing(() => readdirSync(records)) ?? []) {
    if (!name.endsWith(".jsonl")) continue;
    const chat = basename(name, ".jsonl");
    const lines = (contents(join(records, name)) ?? "").split(lineEnd);
    for (const [number, entry] of lines.filter(isJson).entries()) {
      database.run("insert into entries values ($chat, $number, $entry)", { chat, number, entry });
    }
  }
}

function contents(path: string): string | undefined {
  return unlessMissing(() => readFileSync(path, "utf8"));
}

/** Any other failure to read is no reason to start without what is there. */
function unlessMissing<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A line that a crash cut short is none. */
function isJson(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

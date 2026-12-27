/**
 * The tasks sessions have handed over: whose each is, in which chat it runs
 * and how it stands. Its conversation is kept as any chat's is, in the record
 * of its chat, and only pointed at from here.
 */
import { z } from "zod";
import { providerReferenceSchema } from "../core/channel.js";
import { JsonStore } from "../shared/json-store.js";
import type { Logger } from "../shared/logger.js";

/** The scheduled run a task was handed over in: its session hears how the task ended, not its chat's. */
const runSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  agent: z.string().min(1),
  sessionId: z.string().min(1),
  /** Its session was its own, not the chat's: once it is the chat's, the person has continued the run. */
  apart: z.boolean(),
});

/** Not strict: beta15 kept more of a task, which nothing reads any more. */
const taskSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  agent: z.string().min(1),
  model: z.string().optional(),
  /** The chat opened for the person to follow it in; without one it works hidden. */
  opened: z
    .strictObject({ key: z.string().min(1), title: z.string(), target: providerReferenceSchema })
    .optional(),
  from: z.strictObject({
    /** The chat of the session that handed it over: a person's, or another task's. */
    chat: z.string().min(1),
    connector: z.string().min(1),
    /** The person's chat all of it is for, and where in it the bot writes. */
    personChat: z.string().min(1),
    target: providerReferenceSchema.optional(),
    owner: providerReferenceSchema,
    run: runSchema.optional(),
    /** Nobody can be asked there: a scheduled run, or a task of one. */
    unattended: z.boolean(),
  }),
  state: z.enum(["working", "done", "stopped", "failed"]),
  /** Why it failed. */
  reason: z.string().optional(),
  startedAt: z.string(),
  /** When its last reply ended, which finds the reply in the record of its chat. */
  endedAt: z.string().optional(),
  /** The session that handed it over has been told how it ended, or need not be. */
  reported: z.boolean(),
});

export type Task = Readonly<z.infer<typeof taskSchema>>;

const storedSchema = z.strictObject({ version: z.literal(1), tasks: z.array(taskSchema) });
type Stored = z.infer<typeof storedSchema>;

/** Why a task failed that was at work when Wirebot stopped. */
export const interruptedReason = "Wirebot restarted while it worked.";

/** How many ended tasks are kept, the latest: past that, one is only read in its chat's record. */
const keptEnded = 1_000;

/** The chat a task runs in: the one opened for it, or one nobody sees. */
export function chatOf(task: Pick<Task, "id" | "opened">): string {
  return task.opened?.key ?? `task:${task.id}`;
}

export class Tasks extends JsonStore<Stored> {
  public constructor(path: string, logger: Logger) {
    super(path, storedSchema, { version: 1, tasks: [] }, logger, "Ignoring invalid task list");
  }

  /**
   * A task at work when Wirebot stopped was cut short, however Wirebot
   * stopped. That is its end from here on, before anything can write to it:
   * whoever handed it over is told, and has it go on.
   */
  public override async load(): Promise<void> {
    await super.load();
    if (!this.state.tasks.some(({ state }) => state === "working")) return;
    const cutShort: Partial<Task> = {
      state: "failed",
      reason: interruptedReason,
      endedAt: new Date().toISOString(),
      reported: false,
    };
    await this.put(
      this.state.tasks.map((task) => (task.state === "working" ? { ...task, ...cutShort } : task)),
    );
  }

  public all(): readonly Task[] {
    return this.state.tasks;
  }

  public find(id: string): Task | undefined {
    return this.state.tasks.find((task) => task.id === id);
  }

  /** The task a chat is. */
  public at(chat: string): Task | undefined {
    return this.state.tasks.find((task) => chatOf(task) === chat);
  }

  /** The tasks handed over in a chat that are still working. */
  public workingFrom(chat: string): readonly Task[] {
    return this.state.tasks.filter((task) => task.state === "working" && task.from.chat === chat);
  }

  /** Keep a task, and return those no longer kept, to make room. */
  public async add(task: Task): Promise<readonly Task[]> {
    const ended = this.state.tasks.filter((kept) => kept.state !== "working");
    const dropped = ended.slice(0, Math.max(0, ended.length - keptEnded));
    await this.put([...this.state.tasks.filter((kept) => !dropped.includes(kept)), task]);
    return dropped;
  }

  /** Change a task, and return it as it then is; undefined when it is no longer kept. */
  public async change(id: string, change: Partial<Task>): Promise<Task | undefined> {
    const known = this.find(id);
    if (known === undefined) return undefined;
    const task = { ...known, ...change };
    await this.put(this.state.tasks.map((kept) => (kept.id === id ? task : kept)));
    return task;
  }

  public async remove(id: string): Promise<void> {
    await this.put(this.state.tasks.filter((task) => task.id !== id));
  }

  private async put(tasks: Stored["tasks"]): Promise<void> {
    await this.persist({ version: 1, tasks });
  }
}

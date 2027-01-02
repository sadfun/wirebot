/**
 * What the web app asks of Wirebot: every call by its name, with what it takes
 * and what it answers. The server serves them at /api/<name> to the owner
 * alone, and the app makes them by these types (api.ts): a new one is written
 * here and nowhere else.
 */
import { z } from "zod";
import { webCreateSchema, webUpdateSchema } from "../automations/operations.js";
import type { Schedules } from "../automations/schedules.js";
import { ruleKinds } from "../core/access.js";
import { settingsSchema } from "../core/settings-store.js";
import type { Logger } from "../shared/logger.js";
import type { AccessController } from "./access.js";
import type { AppPrincipal } from "./browser-auth.js";
import type { MiniAppController } from "./controller.js";

export interface WebCallsOptions {
  readonly controller: MiniAppController;
  readonly access: AccessController;
  readonly schedules: Pick<Schedules, "list" | "create" | "update" | "delete">;
  readonly logger: Logger;
}

export type WebCalls = ReturnType<typeof webCalls>;

/** Whom the owner lets in or shuts out, and in which messenger. */
const ruleSchema = z.strictObject({
  messenger: z.string(),
  kind: z.enum(ruleKinds),
  id: z.string().min(1).max(64),
  name: z.string().max(500),
});

export function webCalls({ controller, access, schedules, logger }: WebCallsOptions) {
  return {
    /** The messenger the person came by, whose commands the app names. */
    session: (person: AppPrincipal) => ({ provider: person.owner.provider }),

    settings: () => controller.view(),
    /** The parts of Wirebot's own settings the app edits; one that is left out stays as it is. */
    updateSettings: taking(
      settingsSchema
        .pick({ communicationMode: true, remoteClientContext: true, mcpServers: true })
        .partial(),
      (update) => controller.updateWirebot(update),
    ),
    /** One of the agents' settings; null goes back to the agent's default. */
    setField: taking(
      z.strictObject({
        key: z.string().min(1).max(200),
        value: z.string().min(1).max(200).nullable(),
      }),
      (field) => controller.setField(field),
    ),
    /** Answered at once: an agent restarts when its running turns are done, which outlasts a request. */
    restartAgents: () => {
      void controller.restartAgents().catch((error: unknown) => {
        logger.error("Restarting the providers failed", error);
      });
    },
    usage: () => controller.usage(),
    skills: () => controller.skills(),
    skillResource: taking(
      z.strictObject({ skill: z.string().min(1), path: z.string() }),
      ({ skill, path }) => controller.skillResource(skill, path),
    ),

    access: () => access.view(),
    letIn: taking(ruleSchema, (rule) => {
      access.letIn(rule);
      return access.view();
    }),
    shutOut: taking(ruleSchema, (rule) => {
      access.shutOut(rule);
      return access.view();
    }),
    findToLetIn: taking(
      z.strictObject({ messenger: z.string(), words: z.string() }),
      ({ messenger, words }) => access.search(messenger, words.slice(0, 200)),
    ),
    /** What opens the messenger's own window to choose in. */
    askToLetIn: taking(
      z.strictObject({ messenger: z.string(), kind: z.enum(ruleKinds) }),
      (place) => access.ask(place),
    ),

    /** The schedules of every chat; one made here speaks in the person's own chat with the bot. */
    schedules: () => schedules.list(),
    createSchedule: taking(webCreateSchema, ({ idempotency_key: attempt, ...input }, person) =>
      schedules.create(input, person, attempt),
    ),
    updateSchedule: taking(webUpdateSchema, ({ id, expected_revision: revision, ...changes }) =>
      schedules.update(id, changes, revision),
    ),
    deleteSchedule: taking(z.strictObject({ id: z.string() }), ({ id }) => schedules.delete(id)),
  };
}

/** A call whose input is checked first: the app sends what the schema takes, the work gets what it gives. */
function taking<Schema extends z.ZodType, Answer>(
  schema: Schema,
  answer: (input: z.output<Schema>, person: AppPrincipal) => Answer,
) {
  return (person: AppPrincipal, input: z.input<Schema>) => answer(schema.parse(input), person);
}

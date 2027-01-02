/**
 * Typed client for the Mini App HTTP API. Every request authenticates with
 * signed Telegram init data or a browser session. A refusal surfaces as
 * ApiError with the server's words and, for a rejected body, its issues.
 */
import type { SharedSkill } from "../agents/shared.js";
import type { SkillResource } from "../agents/skill-browser.js";
import type { WebCreate, WebUpdate } from "../automations/operations.js";
import type { ManagedSchedule } from "../automations/schedules.js";
import type { Known, RuleKind } from "../core/access.js";
import type { McpServerSetting } from "../core/settings-store.js";
import type { AccessView } from "./access.js";
import type { AgentUsage, SettingsView } from "./controller.js";
import type { ValidationIssue } from "./server.js";
import { telegramReady, webApp } from "./telegram.js";

export class ApiError extends Error {
  public readonly status: number;
  public readonly issues: readonly ValidationIssue[] | undefined;

  public constructor(message: string, issues: readonly ValidationIssue[] | undefined, status = 0) {
    super(message);
    this.name = "ApiError";
    this.issues = issues;
    this.status = status;
  }
}

async function requestJson(path: string, init: RequestInit): Promise<unknown> {
  const hasBody = init.body !== undefined;
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(telegramReady
        ? { Authorization: `tma ${webApp?.initData}` }
        : { "X-Wirebot-Request": "1" }),
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
    },
  });
  const value: unknown = await response.json();
  if (!response.ok) {
    const failure = value as {
      readonly error?: string;
      readonly code?: string;
      readonly issues?: readonly ValidationIssue[];
    };
    if (
      !telegramReady &&
      (response.status === 401 || failure.code === "MINIAPP_FORBIDDEN") &&
      !path.startsWith("/api/auth/")
    ) {
      window.dispatchEvent(new Event("wirebot:session-expired"));
    }
    throw new ApiError(
      failure.error ?? `Request failed (${response.status}).`,
      failure.issues,
      response.status,
    );
  }
  return value;
}

function jsonBody(value: unknown): Pick<RequestInit, "body"> {
  return { body: JSON.stringify(value) };
}

export async function requestSettings(): Promise<SettingsView> {
  return (await requestJson("/api/settings", { method: "GET" })) as SettingsView;
}

/** Wirebot's own settings; an omitted part stays as it is. */
export interface WirebotSettingsUpdate {
  readonly remoteClientContext?: boolean;
  readonly mcpServers?: readonly McpServerSetting[];
}

export async function requestSettingsUpdate(update: WirebotSettingsUpdate): Promise<SettingsView> {
  return (await requestJson("/api/settings", {
    method: "PUT",
    ...jsonBody(update),
  })) as SettingsView;
}

/** Sets one field of the settings; `null` goes back to the agent's default. */
export async function requestFieldUpdate(key: string, value: string | null): Promise<SettingsView> {
  return (await requestJson("/api/settings/field", {
    method: "PUT",
    ...jsonBody({ key, value }),
  })) as SettingsView;
}

/** Each agent restarts once its running turns finish; the answer does not wait for that. */
export async function requestRestartAgents(): Promise<void> {
  await requestJson("/api/agents/restart", { method: "POST" });
}

export async function requestUsage(): Promise<readonly AgentUsage[]> {
  const value = await requestJson("/api/usage", { method: "GET" });
  return (value as { readonly agents: readonly AgentUsage[] }).agents;
}

export async function requestAccess(): Promise<AccessView> {
  return (await requestJson("/api/access", { method: "GET" })) as AccessView;
}

export async function changeAccess(
  method: "POST" | "DELETE",
  messenger: string,
  { kind, id, name }: Known,
): Promise<AccessView> {
  const init = { method, ...jsonBody({ messenger, kind, id, name }) };
  return (await requestJson("/api/access", init)) as AccessView;
}

/** What opens the messenger's own window to choose in. */
export async function requestAccessAsk(messenger: string, kind: RuleKind): Promise<string> {
  const init = { method: "POST", ...jsonBody({ messenger, kind }) };
  return ((await requestJson("/api/access/ask", init)) as { readonly request: string }).request;
}

export async function requestAccessSearch(
  messenger: string,
  words: string,
): Promise<readonly Known[]> {
  const query = new URLSearchParams({ messenger, words });
  const value = await requestJson(`/api/access/search?${query.toString()}`, { method: "GET" });
  return (value as { readonly found: readonly Known[] }).found;
}

export async function requestSkills(): Promise<readonly SharedSkill[]> {
  const value = await requestJson("/api/skills", { method: "GET" });
  return (value as { readonly skills: readonly SharedSkill[] }).skills;
}

export async function requestSkillResource(skill: string, path: string): Promise<SkillResource> {
  const query = new URLSearchParams({ skill, path });
  const value = await requestJson(`/api/skills/resource?${query.toString()}`, { method: "GET" });
  return value as SkillResource;
}

export async function requestSchedules(): Promise<readonly ManagedSchedule[]> {
  const value = await requestJson("/api/schedules", { method: "GET" });
  return (value as { readonly schedules: readonly ManagedSchedule[] }).schedules;
}

export async function requestCreateSchedule(input: WebCreate): Promise<ManagedSchedule> {
  const value = await requestJson("/api/schedules", { method: "POST", ...jsonBody(input) });
  return (value as { readonly schedule: ManagedSchedule }).schedule;
}

export async function requestUpdateSchedule(
  id: string,
  input: WebUpdate,
): Promise<ManagedSchedule> {
  const value = await requestJson(`/api/schedules/${encodeURIComponent(id)}`, {
    method: "PATCH",
    ...jsonBody(input),
  });
  return (value as { readonly schedule: ManagedSchedule }).schedule;
}

export async function requestDeleteSchedule(id: string): Promise<void> {
  await requestJson(`/api/schedules/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function requestSession(): Promise<{ readonly provider: string }> {
  return (await requestJson("/api/auth/session", { method: "GET" })) as {
    readonly provider: string;
  };
}

export async function exchangeLogin(token: string): Promise<void> {
  await requestJson("/api/auth/exchange", { method: "POST", ...jsonBody({ token }) });
}

export async function logoutBrowser(): Promise<void> {
  await requestJson("/api/auth/logout", { method: "POST" });
}

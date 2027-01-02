/**
 * App-wide data: the settings view, the skill and schedule lists, and usage.
 * Loaded once when the app opens so that tabs, the desktop rail, and the
 * Settings pages share one copy. Schedules, which change in the chats too, and
 * usage are asked for again while their tab is open.
 */
import { createContext, type ReactElement, type ReactNode, useContext, useEffect } from "react";
import type { SharedSkill } from "../agents/shared.js";
import type { ManagedSchedule } from "../automations/schedules.js";
import { call } from "./api.js";
import type { AgentUsage, SettingsView } from "./controller.js";
import { type Action, type Resource, useAction, useResource } from "./shared.js";

export interface AppData {
  readonly provider: string;
  /** Every settings change answers with the whole view. */
  readonly settings: Resource<SettingsView>;
  readonly skills: Resource<readonly SharedSkill[]>;
  readonly schedules: Resource<readonly ManagedSchedule[]>;
  readonly usage: Resource<readonly AgentUsage[]>;
  readonly signOut: Action<void>;
}

const AppDataContext = createContext<AppData | undefined>(undefined);

interface AppDataProviderProps {
  readonly provider: string;
  readonly onSignOut: () => Promise<void>;
  readonly children: ReactNode;
}

export function AppDataProvider(props: AppDataProviderProps): ReactElement {
  const settings = useResource(() => call("settings"));
  const skills = useResource(() => call("skills"));
  const schedules = useResource(() => call("schedules"));
  const usage = useResource(() => call("usage"));
  useEffect(() => {
    for (const load of [settings.load, skills.load, schedules.load]) void load();
  }, [settings.load, skills.load, schedules.load]);
  const signOut = useAction(props.onSignOut);
  return (
    <AppDataContext.Provider
      value={{ provider: props.provider, settings, skills, schedules, usage, signOut }}
    >
      {props.children}
    </AppDataContext.Provider>
  );
}

export function useAppData(): AppData {
  const data = useContext(AppDataContext);
  if (data === undefined) throw new Error("useAppData requires an AppDataProvider");
  return data;
}

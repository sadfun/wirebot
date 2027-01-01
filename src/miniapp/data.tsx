/**
 * App-wide data: the settings view, whom the owner lets in, the skill and
 * schedule lists, and usage.
 * Loaded once when the app opens so that tabs, the desktop rail, and the
 * Settings pages share one copy; usage is asked for while the Usage tab is
 * open, and who is let in each time the Access page is opened, and both are
 * kept between visits.
 */
import {
  createContext,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { SharedSkill } from "../agents/shared.js";
import type { ManagedSchedule } from "../automations/schedules.js";
import type { AccessView } from "./access.js";
import {
  requestAccess,
  requestSchedules,
  requestSettings,
  requestSkills,
  requestUsage,
} from "./api.js";
import type { AgentUsage, SettingsView } from "./controller.js";
import { type AsyncState, messageOf, useAsync } from "./shared.js";

export interface UsageState {
  readonly value: readonly AgentUsage[] | undefined;
  readonly error: string | undefined;
  readonly refreshing: boolean;
  /** When the last answer came. */
  readonly checkedAt: Date | undefined;
  readonly refresh: (showRefreshing?: boolean) => Promise<void>;
}

export interface AppData {
  readonly provider: string;
  readonly settings: SettingsView | undefined;
  readonly settingsError: string | undefined;
  /** Every settings change answers with the whole view; this keeps it. */
  readonly setSettings: (settings: SettingsView) => void;
  readonly reloadSettings: () => void;
  readonly access: AccessView | undefined;
  readonly accessError: string | undefined;
  /** Every change of whom is let in answers with the whole view; this keeps it. */
  readonly setAccess: (access: AccessView) => void;
  readonly reloadAccess: () => void;
  readonly skills: readonly SharedSkill[] | undefined;
  readonly skillsError: string | undefined;
  readonly reloadSkills: () => void;
  readonly schedules: readonly ManagedSchedule[] | undefined;
  readonly schedulesError: string | undefined;
  readonly updateSchedules: (
    updater: (current: readonly ManagedSchedule[]) => readonly ManagedSchedule[],
  ) => void;
  readonly reloadSchedules: () => void;
  readonly usage: UsageState;
  readonly signOut: () => void;
  readonly signOutBusy: boolean;
  readonly signOutError: string | undefined;
}

const AppDataContext = createContext<AppData | undefined>(undefined);

interface Override<Value> {
  readonly base: Value | undefined;
  readonly value: Value;
}

interface AppDataProviderProps {
  readonly provider: string;
  readonly onSignOut: () => Promise<void>;
  readonly children: ReactNode;
}

export function AppDataProvider(props: AppDataProviderProps): ReactElement {
  const [settingsAttempt, setSettingsAttempt] = useState(0);
  const [accessAttempt, setAccessAttempt] = useState(0);
  const [skillsAttempt, setSkillsAttempt] = useState(0);
  const [schedulesAttempt, setSchedulesAttempt] = useState(0);
  const settingsLoad = useAsync(requestSettings, [settingsAttempt]);
  const accessLoad = useAsync(requestAccess, [accessAttempt]);
  const skillsLoad = useAsync(requestSkills, [skillsAttempt]);
  const schedulesLoad = useAsync(requestSchedules, [schedulesAttempt]);
  // Local edits win over the load they were based on; a reload replaces them.
  const [settingsOverride, setSettingsOverride] = useState<Override<SettingsView>>();
  const [accessOverride, setAccessOverride] = useState<Override<AccessView>>();
  const [schedulesOverride, setSchedulesOverride] =
    useState<Override<readonly ManagedSchedule[]>>();
  const usage = useUsage();
  const signOutState = useSignOut(props.onSignOut);

  const settings = current(settingsOverride, settingsLoad.value);
  const access = current(accessOverride, accessLoad.value);
  const schedules = current(schedulesOverride, schedulesLoad.value);
  const setSettings = useCallback(
    (value: SettingsView): void => setSettingsOverride({ base: settingsLoad.value, value }),
    [settingsLoad.value],
  );
  const setAccess = useCallback(
    (value: AccessView): void => setAccessOverride({ base: accessLoad.value, value }),
    [accessLoad.value],
  );
  const updateSchedules = useCallback(
    (updater: (current: readonly ManagedSchedule[]) => readonly ManagedSchedule[]): void => {
      const base = schedulesLoad.value;
      setSchedulesOverride((previous) => ({
        base,
        value: updater(
          previous !== undefined && previous.base === base ? previous.value : (base ?? []),
        ),
      }));
    },
    [schedulesLoad.value],
  );

  const value = useMemo<AppData>(
    () => ({
      provider: props.provider,
      settings,
      settingsError: settingsLoad.error,
      setSettings,
      reloadSettings: () => setSettingsAttempt((attempt) => attempt + 1),
      access,
      accessError: accessLoad.error,
      setAccess,
      reloadAccess: () => setAccessAttempt((attempt) => attempt + 1),
      skills: skillsLoad.value,
      skillsError: skillsLoad.error,
      reloadSkills: () => setSkillsAttempt((attempt) => attempt + 1),
      schedules,
      schedulesError: schedulesLoad.error,
      updateSchedules,
      reloadSchedules: () => setSchedulesAttempt((attempt) => attempt + 1),
      usage,
      ...signOutState,
    }),
    [
      props.provider,
      settings,
      settingsLoad.error,
      setSettings,
      access,
      accessLoad.error,
      setAccess,
      skillsLoad,
      schedules,
      schedulesLoad.error,
      updateSchedules,
      usage,
      signOutState,
    ],
  );
  return <AppDataContext.Provider value={value}>{props.children}</AppDataContext.Provider>;
}

export function useAppData(): AppData {
  const data = useContext(AppDataContext);
  if (data === undefined) throw new Error("useAppData requires an AppDataProvider");
  return data;
}

function current<Value>(
  override: Override<Value> | undefined,
  loaded: Value | undefined,
): Value | undefined {
  return override !== undefined && override.base === loaded ? override.value : loaded;
}

function useSignOut(
  onSignOut: () => Promise<void>,
): Pick<AppData, "signOut" | "signOutBusy" | "signOutError"> {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const signOut = useCallback((): void => {
    setBusy(true);
    setError(undefined);
    void onSignOut()
      .catch((reason: unknown) => setError(messageOf(reason)))
      .finally(() => setBusy(false));
  }, [onSignOut]);
  return useMemo(
    () => ({ signOut, signOutBusy: busy, signOutError: error }),
    [signOut, busy, error],
  );
}

interface UsageLoad extends AsyncState<readonly AgentUsage[]> {
  readonly checkedAt?: Date;
}

function useUsage(): UsageState {
  const [state, setState] = useState<UsageLoad>({});
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async (showRefreshing = true): Promise<void> => {
    if (showRefreshing) setRefreshing(true);
    try {
      const value = await requestUsage();
      setState({ value, checkedAt: new Date() });
    } catch (error) {
      setState((previous) => ({ ...previous, error: messageOf(error) }));
    } finally {
      if (showRefreshing) setRefreshing(false);
    }
  }, []);
  return useMemo(
    () => ({
      value: state.value,
      error: state.error,
      checkedAt: state.checkedAt,
      refreshing,
      refresh,
    }),
    [state, refreshing, refresh],
  );
}

/** Asks for usage at once and every minute while the caller is mounted. */
export function usePolledUsage(): UsageState {
  const { usage } = useAppData();
  const { refresh } = usage;
  useEffect(() => {
    void refresh(false);
    const timer = window.setInterval(() => void refresh(false), 60_000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  return usage;
}

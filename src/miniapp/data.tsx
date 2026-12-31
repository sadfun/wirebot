/**
 * App-wide data: which workspaces there are, and the opened one's settings
 * view, skill and schedule lists, and usage. Loaded once when the app opens,
 * or another workspace does, so that tabs, the desktop rail, and the Settings
 * pages share one copy; usage is asked for while the Usage tab is open, and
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
  useRef,
  useState,
} from "react";
import type { SharedSkill } from "../agents/shared.js";
import type { ManagedSchedule } from "../automations/schedules.js";
import type { WorkspaceView } from "../workspaces/workspaces.js";
import {
  openWorkspace,
  requestSchedules,
  requestSettings,
  requestSkills,
  requestUsage,
  requestWorkspaces,
} from "./api.js";
import type { AgentUsage, SettingsView } from "./controller.js";
import type { WorkspacesView } from "./server.js";
import { type AsyncState, messageOf, useAsync, usePolling } from "./shared.js";

export interface WorkspacesData {
  /** Undefined until it has loaded. */
  readonly view: WorkspacesView | undefined;
  readonly error: string | undefined;
  /** Every change to a workspace answers with all of them; this keeps it. */
  readonly setView: (view: WorkspacesView) => void;
  readonly reload: () => Promise<void>;
  /** The workspace whose settings, skills, schedules and usage the app shows. */
  readonly opened: WorkspaceView | undefined;
  /** It is the one whose bot the person came by. */
  readonly isOwn: boolean;
  /** Another each time a workspace is opened: what the app has loaded is of the one before. */
  readonly openedKey: string;
  readonly open: (id: string) => void;
}

const WorkspacesContext = createContext<WorkspacesData | undefined>(undefined);

export const workspacesRefreshMs = 5_000;

export function WorkspacesProvider({ children }: { readonly children: ReactNode }): ReactElement {
  const [{ value: view, error }, setState] = useState<AsyncState<WorkspacesView>>({});
  const [opened, setOpened] = useState<{ readonly id?: string; readonly key: string }>(() => {
    // Until it is known which workspace is the person's own, requests name none.
    openWorkspace(undefined);
    return { key: "" };
  });
  const open = useCallback((id: string): void => {
    openWorkspace(id);
    setOpened({ id, key: id });
  }, []);
  // Requests name even the person's own from here on: a sign-in by another bot in another
  // tab changes whose own it is, and what is on this page is still of this one.
  if (view !== undefined && opened.id === undefined) {
    openWorkspace(view.own);
    setOpened({ id: view.own, key: opened.key });
  } else if (view !== undefined && opened.id !== view.own) {
    const isThere = view.workspaces.some(({ id }) => id === opened.id);
    if (!isThere) open(view.own);
  }
  const changes = useRef(0);
  const setView = useCallback((value: WorkspacesView): void => {
    changes.current += 1;
    setState({ value });
  }, []);
  const reload = useCallback(async (): Promise<void> => {
    const before = changes.current;
    const loaded = await requestWorkspaces().then(
      (value) => ({ value }),
      (reason: unknown) => ({ error: messageOf(reason) }),
    );
    // What a change has answered since is newer.
    if (changes.current === before) setState((previous) => ({ ...previous, ...loaded }));
  }, []);
  const shown = view?.workspaces.find(({ id }) => id === opened.id);
  // One that starts will have more to show, whichever page is open.
  usePolling(reload, shown?.state === "starting" ? workspacesRefreshMs : undefined);
  const value = useMemo<WorkspacesData>(
    () => ({
      view,
      error,
      setView,
      reload,
      opened: shown,
      isOwn: opened.id === view?.own,
      openedKey: opened.key,
      open,
    }),
    [view, error, setView, reload, shown, opened, open],
  );
  return <WorkspacesContext.Provider value={value}>{children}</WorkspacesContext.Provider>;
}

export function useWorkspaces(): WorkspacesData {
  const data = useContext(WorkspacesContext);
  if (data === undefined) throw new Error("useWorkspaces requires a WorkspacesProvider");
  return data;
}

/** Where to write to the opened workspace: its bot has a name here if it is not the one the person came by. */
export interface OpenedBot {
  readonly channel: string;
  readonly name?: string | undefined;
}

/** Undefined while the workspace has no bot. */
export function useOpenedBot(): OpenedBot | undefined {
  const { provider } = useAppData();
  const { opened, isOwn } = useWorkspaces();
  if (isOwn) return { channel: provider };
  const bot = opened?.bots[0];
  return bot && { channel: bot.messenger, name: bot.name };
}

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
  const [skillsAttempt, setSkillsAttempt] = useState(0);
  const [schedulesAttempt, setSchedulesAttempt] = useState(0);
  const settingsLoad = useAsync(requestSettings, [settingsAttempt]);
  const skillsLoad = useAsync(() => requestSkills(), [skillsAttempt]);
  const schedulesLoad = useAsync(requestSchedules, [schedulesAttempt]);
  const isRunning = useWorkspaces().opened?.state === "running";
  // Before the workspace was up it had none of this, so what failed then is asked for again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, as it begins to run.
  useEffect(() => {
    if (!isRunning) return;
    if (settingsLoad.error !== undefined) setSettingsAttempt((attempt) => attempt + 1);
    if (skillsLoad.error !== undefined) setSkillsAttempt((attempt) => attempt + 1);
    if (schedulesLoad.error !== undefined) setSchedulesAttempt((attempt) => attempt + 1);
  }, [isRunning]);
  // Local edits win over the load they were based on; a reload replaces them.
  const [settingsOverride, setSettingsOverride] = useState<Override<SettingsView>>();
  const [schedulesOverride, setSchedulesOverride] =
    useState<Override<readonly ManagedSchedule[]>>();
  const usage = useUsage();
  const signOutState = useSignOut(props.onSignOut);

  const settings = current(settingsOverride, settingsLoad.value);
  const schedules = current(schedulesOverride, schedulesLoad.value);
  const setSettings = useCallback(
    (value: SettingsView): void => setSettingsOverride({ base: settingsLoad.value, value }),
    [settingsLoad.value],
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
  const load = useCallback(() => refresh(false), [refresh]);
  usePolling(load, 60_000);
  return usage;
}

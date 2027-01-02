/** Small helpers shared by the Mini App screens. */
import { useEffect, useState } from "react";
import { notifyHaptic } from "./telegram.js";

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}

export function isDefined<Value>(value: Value | undefined): value is Value {
  return value !== undefined;
}

export interface AsyncState<Value> {
  readonly value?: Value | undefined;
  readonly error?: unknown;
}

/**
 * Shared fetch effect: clears its state and reloads when the dependencies
 * change, dropping results from superseded attempts. A missing loader keeps
 * the state empty.
 */
export function useAsync<Value>(
  load: (() => Promise<Value>) | undefined,
  deps: readonly unknown[],
): AsyncState<Value> {
  const [state, setState] = useState<AsyncState<Value>>({});
  useEffect(() => {
    setState({});
    if (load === undefined) return;
    let active = true;
    load()
      .then((value) => {
        if (active) setState({ value });
      })
      .catch((error: unknown) => {
        if (active) setState({ error });
      });
    return () => {
      active = false;
    };
    // biome-ignore lint/correctness/useExhaustiveDependencies: the caller owns the dependency list.
  }, deps);
  return state;
}

/** What Wirebot keeps and the pages show: it stays in sight while it is asked for again, and when that fails. */
export interface Resource<Value> extends AsyncState<Value> {
  /** When the value came. */
  readonly at?: Date;
  /** Asks for it again; the answer, unless it failed or was old once it arrived. */
  readonly load: () => Promise<Value | undefined>;
  /** Changes the value by what a change of it answered with. */
  readonly update: (change: (value: Value | undefined) => Value) => void;
}

/** A resource asked for by `ask`, which never changes. Whoever needs it loads it. */
export function useResource<Value>(ask: () => Promise<Value>): Resource<Value> {
  const [state, setState] = useState<Pick<Resource<Value>, "value" | "error" | "at">>({});
  const [actions] = useState((): Pick<Resource<Value>, "load" | "update"> => {
    // What was asked for before the last load or change is old once it arrives.
    let newest = 0;
    const update: Resource<Value>["update"] = (change) => {
      newest += 1;
      setState(({ value }) => ({ value: change(value), at: new Date() }));
    };
    const load = async (): Promise<Value | undefined> => {
      newest += 1;
      const own = newest;
      setState((current) => (current.value === undefined ? {} : current));
      try {
        const value = await ask();
        if (newest !== own) return undefined;
        update(() => value);
        return value;
      } catch (error) {
        if (newest === own) setState((current) => ({ ...current, error }));
        return undefined;
      }
    };
    return { load, update };
  });
  return { ...state, ...actions };
}

/** Loads a resource at once, and every minute while the caller is on the page. */
export function usePolled({ load }: Pick<Resource<unknown>, "load">): void {
  useEffect(() => {
    let isAsking = false;
    const poll = async (): Promise<void> => {
      // An answer that takes over a minute would be old each time.
      if (isAsking) return;
      isAsking = true;
      await load();
      isAsking = false;
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);
}

export interface Action<Input> {
  readonly busy: boolean;
  /** What is being done, such as the choice that is saved. */
  readonly doing?: Input;
  /** Why the last one failed, until the next begins. */
  readonly error?: unknown;
  readonly run: (input: Input) => Promise<void>;
  readonly clear: () => void;
}

/** What a button or a switch has Wirebot do, one at a time. The phone buzzes at its end; a quiet one's only if it failed. */
export function useAction<Input = void>(
  act: (input: Input) => Promise<void>,
  { quiet = false }: { readonly quiet?: boolean } = {},
): Action<Input> {
  const [state, setState] = useState<Pick<Action<Input>, "busy" | "doing" | "error">>({
    busy: false,
  });
  const run = async (input: Input): Promise<void> => {
    if (state.busy) return;
    setState({ busy: true, doing: input });
    try {
      await act(input);
      setState({ busy: false });
      if (!quiet) notifyHaptic("success");
    } catch (error) {
      setState({ busy: false, error });
      notifyHaptic("error");
    }
  };
  return { ...state, run, clear: () => setState(({ error: _, ...current }) => current) };
}

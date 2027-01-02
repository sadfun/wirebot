/** Small helpers shared by the Mini App screens. */
import { useEffect, useState } from "react";

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}

export function isDefined<Value>(value: Value | undefined): value is Value {
  return value !== undefined;
}

export interface AsyncState<Value> {
  readonly value?: Value | undefined;
  readonly error?: string | undefined;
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
        if (active) setState({ error: messageOf(error) });
      });
    return () => {
      active = false;
    };
  }, deps);
  return state;
}

/** What Wirebot keeps and the pages show: it stays in sight while it is asked for again, and when that fails. */
export interface Resource<Value> extends AsyncState<Value> {
  /** When the value came. */
  readonly at?: Date;
  /** Asks for it again; the answer, unless it failed. */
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
        if (newest === own) update(() => value);
        return value;
      } catch (error) {
        if (newest === own) setState((current) => ({ ...current, error: messageOf(error) }));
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
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);
}

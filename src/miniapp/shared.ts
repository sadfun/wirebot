/** Small helpers shared by the Mini App screens. */
import { useEffect, useState } from "react";

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}

export function isDefined<Value>(value: Value | undefined): value is Value {
  return value !== undefined;
}

/**
 * Sends requests whose every answer is the whole of what `keep` keeps. An
 * answer that comes after that of a later request is old by then: whoever asked
 * for it gets it, and it is not kept.
 */
export function keepNewest<Value>(
  keep: (value: Value) => void,
): (request: () => Promise<Value>) => Promise<Value> {
  let sent = 0;
  let kept = 0;
  return async (request) => {
    sent += 1;
    const number = sent;
    const value = await request();
    if (number > kept) {
      kept = number;
      keep(value);
    }
    return value;
  };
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
    // biome-ignore lint/correctness/useExhaustiveDependencies: the caller owns the dependency list.
  }, deps);
  return state;
}

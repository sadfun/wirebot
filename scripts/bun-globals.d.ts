/**
 * Minimal declaration of the Bun runtime surface the project uses.
 * The full @types/bun package conflicts with @types/node under
 * skipLibCheck: false, so only what is needed is declared here.
 */
declare const Bun: {
  serve(options: {
    hostname: string;
    port: number;
    maxRequestBodySize: number;
    /** Seconds a connection may stay silent; 0 never times it out. */
    idleTimeout?: number;
    fetch(request: Request): Response | Promise<Response>;
  }): {
    readonly port: number;
    stop(closeActiveConnections?: boolean): Promise<void>;
  };
  build(config: {
    entrypoints: readonly string[];
    outdir: string;
    naming?: string;
    target?: "browser" | "bun" | "node";
    format?: "esm" | "cjs" | "iife";
    minify?: boolean;
    sourcemap?: "none" | "linked" | "inline" | "external";
    define?: Readonly<Record<string, string>>;
  }): Promise<{
    success: boolean;
    logs: readonly { message: string }[];
  }>;
  /** An executable's path, found on the PATH that Bun started with; null when there is none. */
  which(command: string): string | null;
  markdown: {
    render(
      input: string,
      callbacks: Readonly<{
        link?: (
          children: string,
          meta: Readonly<{ href: string; title?: string }>,
        ) => string | null | undefined;
        image?: (
          children: string,
          meta: Readonly<{ src: string; title?: string }>,
        ) => string | null | undefined;
      }>,
    ): string;
  };
  Archive: {
    new (
      data: Blob | ArrayBufferLike | Uint8Array<ArrayBufferLike>,
    ): {
      extract(
        path: string,
        options?: Readonly<{ glob?: string | readonly string[] }>,
      ): Promise<number>;
    };
  };
};

declare module "bun:ffi" {
  /** A C library's functions, called with numbers, pointers among them, and with bytes in memory. */
  export function dlopen<Name extends string>(
    library: string,
    functions: Readonly<
      Record<Name, { readonly args: readonly string[]; readonly returns: string }>
    >,
  ): {
    readonly symbols: Readonly<
      Record<Name, (...args: readonly (number | Uint8Array)[]) => number | null>
    >;
  };
}

declare module "bun:sqlite" {
  type Values = Readonly<Record<string, string | number | null>>;
  export class Database {
    /** Opened with `readwrite` alone, a file that is not there is not made. */
    public constructor(
      path: string,
      options: Readonly<{ create?: true; readwrite?: true; strict: true }>,
    );
    /** A statement, kept for the next time it is asked for. */
    public query<Row>(statement: string): {
      all(values: Values): Row[];
      get(values: Values): Row | null;
      run(values: Values): { readonly changes: number };
    };
    /** `immediate` runs the work in a transaction, or in a part of the one under way. */
    public transaction<T>(work: () => T): { immediate(): T };
    public close(): void;
  }
}

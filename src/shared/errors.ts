export class BridgeError extends Error {
  public readonly code: string | undefined;

  public constructor(message: string, code?: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = "BridgeError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Uppercase the first character. */
export function capitalize(value: string): string {
  return value.length === 0 ? value : `${value[0]?.toUpperCase()}${value.slice(1)}`;
}

/** The words of a name in Latin letters and digits alone, for an address or an id. */
export function latinWords(name: string): readonly string[] {
  const plain = name.normalize("NFKD").replaceAll(/\p{M}/gu, "").toLowerCase();
  return plain.match(/[a-z0-9]+/gu) ?? [];
}

/** Cap `text` at `limit` characters, ending with an ellipsis when cut. */
export function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

/** Collapse whitespace runs into single spaces, then truncate. */
export function compactTruncate(text: string, limit: number): string {
  return truncate(text.replaceAll(/\s+/g, " ").trim(), limit);
}

export function decodeBase64UrlJson(value: string): unknown {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
}

export function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/**
 * JSON text as one line of a JSON-lines file. JSON leaves U+0085, U+2028 and
 * U+2029 as they are, and readers of lines end one at them: Python's
 * splitlines at all three, Node's readline at the last two. Escaped, they
 * read back the same.
 */
export function jsonLine(json: string): string {
  return json
    .replaceAll("\u0085", "\\u0085")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/** Human-readable size for attachment descriptions. */
export function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${Math.round(bytes / 1_024)} KB`;
  return `${Math.round((bytes / (1_024 * 1_024)) * 10) / 10} MB`;
}

/** Decoded (unverified) JWT payload claims, or undefined for malformed tokens. */
export function jwtPayload(token: string): unknown {
  try {
    const payload = token.split(".")[1];
    return payload === undefined ? undefined : decodeBase64UrlJson(payload);
  } catch {
    return undefined;
  }
}

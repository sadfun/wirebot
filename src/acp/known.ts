/**
 * ACP's unions stay open to variants newer than this SDK: each has a member
 * whose tag is any string. Wirebot acts on the variants it knows, in `switch`
 * cases on their tags, and passes over the rest. Dropping the open member
 * from the type lets those cases narrow.
 */
export type Known<T, Tag extends keyof T> = T extends unknown
  ? string extends T[Tag]
    ? never
    : T
  : never;

/** View a received value as one of the variants this SDK knows, to switch on `tag`. */
export function known<T, Tag extends keyof T>(value: T, _tag: Tag): Known<T, Tag> {
  return value as Known<T, Tag>;
}

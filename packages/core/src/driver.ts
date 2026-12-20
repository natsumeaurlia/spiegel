import type { SqlDriver, SqlFragment, SqlValue, Statement } from "./types.ts";
export type Visibility = "visible" | "review" | "system" | "write";
export const registry = new Map<
  string,
  { name: string; visibility: Visibility }
>();
export function stmt(
  name: string,
  s: SqlFragment,
  visibility: Visibility = "system",
): Statement {
  if (s.binds.length > 100) throw Error("SQL variable limit");
  if (registry.size < 1024) registry.set(s.sql, { name, visibility });
  return { name, ...s };
}
export function raw(sql: string, ...binds: SqlValue[]): SqlFragment {
  return { sql, binds };
}
export function sql(
  parts: TemplateStringsArray,
  ...args: (SqlFragment | SqlValue)[]
): SqlFragment {
  const binds: SqlValue[] = [];
  let text = parts[0];
  args.forEach((x, i) => {
    if (x && typeof x === "object" && "sql" in x && "binds" in x) {
      text += x.sql;
      binds.push(...x.binds);
    } else {
      text += "?";
      binds.push(x as SqlValue);
    }
    text += parts[i + 1];
  });
  return { sql: text, binds };
}
function combine(op: string, parts: SqlFragment[]): SqlFragment {
  if (!parts.length) return raw(op === "AND" ? "1" : "0");
  if (parts.length === 1) return parts[0];
  const i = Math.ceil(parts.length / 2);
  return sql`(${combine(op, parts.slice(0, i))} ${raw(op)} ${combine(op, parts.slice(i))})`;
}
export const and = (...parts: SqlFragment[]) => combine("AND", parts);
export const or = (...parts: SqlFragment[]) => combine("OR", parts);
export const ids = (a: readonly unknown[]) =>
  sql`(SELECT value FROM json_each(${JSON.stringify(a)}))`;
export function read<T>(db: SqlDriver, s: Statement) {
  return db.all<T>(s.sql, s.binds);
}
export function write(db: SqlDriver, s: Statement) {
  return db.run(s.sql, s.binds);
}
export const day = (now: number) => new Date(now).toISOString().slice(0, 10);
export async function hash(value: string) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");
}
export function check(ok: unknown, reason = "INVALID_INPUT"): asserts ok {
  if (!ok) throw Error(reason);
}
export function ms(x?: string | number | null) {
  if (x == null) return null;
  const t =
    typeof x === "number"
      ? x
      : Date.parse(
          /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(x) ? x + "Z" : x,
        );
  check(Number.isFinite(t));
  return t;
}
export const bounded = (n: number | undefined, d: number, max: number) => {
  check(n === undefined || (Number.isInteger(n) && n > 0 && n <= max));
  return n ?? d;
};

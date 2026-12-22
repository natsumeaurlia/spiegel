import type { SqlNamedParams, SqlParam } from "../types.ts";

/**
 * Replaces `:name` placeholders strictly outside single-quoted SQL literals
 * and `--` line comments with positional `?` binds for D1 / SQLite drivers.
 */
export function bindNamedToPositional(
  sql: string,
  params: SqlNamedParams = {},
): { sql: string; binds: SqlParam[] } {
  const binds: SqlParam[] = [];
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      i++;
      while (i < sql.length) {
        const c = sql[i];
        out += c;
        i++;
        if (c === "'") {
          if (sql[i] === "'") {
            out += sql[i];
            i++;
          } else break;
        }
      }
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") {
        out += sql[i];
        i++;
      }
      continue;
    }
    if (ch === ":" && /[A-Za-z_]/.test(sql[i + 1] ?? "")) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j++;
      const name = sql.slice(i + 1, j);
      const val = params[name];
      binds.push(val === undefined ? null : val);
      out += "?";
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return { sql: out, binds };
}

export function extractNamedParams(
  sql: string,
  params: SqlNamedParams = {},
): Record<string, SqlParam> {
  const out: Record<string, SqlParam> = {};
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") i += 2;
          else {
            i++;
            break;
          }
        } else i++;
      }
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === ":" && /[A-Za-z_]/.test(sql[i + 1] ?? "")) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j++;
      const name = sql.slice(i + 1, j);
      const val = params[name];
      out[name] = val === undefined ? null : val;
      i = j;
      continue;
    }
    i++;
  }
  return out;
}

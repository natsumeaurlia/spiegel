import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const EXPECTED_SCHEMA_SHA256 =
  "ac3e08fc8db676232f54adc75a2ba48e6790224e239ac35b9a6a5e8d9777c7d7";

const schemaSql = readFileSync("packages/cell/src/schema.sql");
const actualSha = createHash("sha256").update(schemaSql).digest("hex");
if (actualSha !== EXPECTED_SCHEMA_SHA256) {
  throw new Error(
    `packages/cell/src/schema.sql SHA-256 mismatch: expected ${EXPECTED_SCHEMA_SHA256}, got ${actualSha}`,
  );
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

// Explicit allowlist for internal sg_true lookups that are bounded by claim ID, slot, or commit window.
const SG_TRUE_ALLOWLIST = new Map<string, string[]>([
  [
    "packages/cell/src/engine.ts",
    [
      "EXISTS (SELECT 1 FROM sg_true v WHERE v.id = c.id)",
      "CROSS JOIN sg_true v ON v.id = j.value AND v.scope = :scope",
      "CROSS JOIN sg_true u ON u.id = d.id AND u.vf <= :t AND :t < u.vt",
      "CROSS JOIN sg_true v ON v.id = j.id WHERE ${MAY} AND ${NOW}",
      "CROSS JOIN sg_true v ON v.id = j.id WHERE v.scope = :scope AND v.kind IN ('rule', 'pref') AND ${MAY} AND ${NOW}",
      "CROSS JOIN sg_true u ON u.id = k.over WHERE k.claim = v.id",
      "CROSS JOIN sg_true u ON u.id = d.id AND u.vf < v.vt AND v.vf < u.vt",
      "CROSS JOIN sg_true v ON v.id BETWEEN k.seq * 4096 AND k.seq * 4096 + 4095",
      "JOIN sg_true v ON v.id = c.id WHERE l.key = :key AND l.scope = :scope AND ${NOW}",
      "CROSS JOIN sg_true v ON v.id = j.value AND v.scope = :scope WHERE ${NOW}",
      "JOIN sg_true u ON u.id = y.id AND u.vf < s.vt AND s.vf < u.vt",
    ],
  ],
  [
    "packages/cell/src/bridge.ts",
    [
      "SELECT st.v FROM sg_true v LEFT JOIN sg_slot l ON l.id = v.slot CROSS JOIN sg_state st ON st.k = 'sgm:' || v.id WHERE v.scope IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM sg_grant g JOIN sg_principal pr ON pr.id = g.principal AND pr.open = 1 WHERE g.principal = ? AND g.scope = v.scope AND g.can & 1) AND v.vf <= ? AND ? < v.vt AND v.kind <> 'void' AND NOT EXISTS (SELECT 1 FROM sg_over x WHERE x.under = v.id AND x.vf <= ? AND ? < x.vt) AND (l.id IS NULL OR l.many = 1 OR v.id = (SELECT d.id FROM sg_claim d CROSS JOIN sg_true u ON u.id = d.id AND u.vf <= ? AND ? < u.vt WHERE d.slot = v.slot ORDER BY d.id DESC LIMIT 1))",
    ],
  ],
]);

const files = [
  ...listTsFiles("packages/cell/src"),
  ...listTsFiles("packages/core/src"),
];
let sgTrueChecked = 0;

for (const file of files) {
  const src = readFileSync(file, "utf8");
  const norm = file.replaceAll("\\", "/");
  if (norm.startsWith("packages/cell/src/")) {
    if (/\bINSERT\s+OR\s+REPLACE\b/i.test(src)) {
      throw new Error(`Forbidden INSERT OR REPLACE found in ${norm}`);
    }
  } else if (/\bINSERT\s+OR\s+REPLACE\s+INTO\s+sg_/i.test(src)) {
    throw new Error(`Forbidden INSERT OR REPLACE INTO sg_* found in ${norm}`);
  }
  if (/\bUPDATE\b[\s\S]{0,120}\bSET\b[\s\S]{0,120}\browid\s*=/i.test(src)) {
    throw new Error(`Forbidden UPDATE ... SET rowid found in ${norm}`);
  }
  if (
    norm === "packages/cell/src/schema.ts" ||
    norm === "packages/core/src/migration.ts"
  ) {
    continue;
  }
  const allowed = SG_TRUE_ALLOWLIST.get(norm) ?? [];
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/\bsg_true\b/.test(line)) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    sgTrueChecked++;
    if (!allowed.some((pat) => line.includes(pat))) {
      throw new Error(
        `Unguarded sg_true reference at ${norm}:${i + 1}: ${trimmed}`,
      );
    }
  }
}

console.log(
  `cell-guards passed: schema sha256 verified, ${files.length} files scanned, ${sgTrueChecked} sg_true refs allowed`,
);

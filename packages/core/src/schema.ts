import type { SqlDriver } from "./types.ts";
import { stmt, raw } from "./driver.ts";
import {
  initialSchema,
  hardeningSchema,
  indexSchema,
  profileSchema,
  v3Schema,
  sessionsSchema,
  efficiencySchema,
  sessionsHardeningSchema,
  sessionsReviewSchema,
  sessionWindowSchema,
  sessionBoundariesSchema,
  sessionReviewBoundariesSchema,
  containmentSchema,
  zeroApprovalSchema,
  cellSchema,
  exchangesSchema,
  thoughtsSchema,
  standingSchema,
} from "./migration.ts";
export const vocabSQL =
  "CREATE VIRTUAL TABLE IF NOT EXISTS sp_memory_fts_vocab USING fts5vocab(sp_memory_fts, 'row')";
const MIGRATIONS = [
  ["0002_hardening", hardeningSchema],
  ["0003_indexes", indexSchema],
  ["0004_profile", profileSchema],
  ["0005_v3", v3Schema],
  ["0006_sessions", sessionsSchema],
  ["0007_efficiency", efficiencySchema],
  ["0008_sessions_hardening", sessionsHardeningSchema],
  ["0009_sessions_review", sessionsReviewSchema],
  ["0010_session_window", sessionWindowSchema],
  ["0011_session_boundaries", sessionBoundariesSchema],
  ["0012_session_review_boundaries", sessionReviewBoundariesSchema],
  ["0013_containment", containmentSchema],
  ["0014_zero_approval", zeroApprovalSchema],
  ["0015_cell", cellSchema],
  ["0016_exchanges", exchangesSchema],
  ["0018_thoughts", thoughtsSchema],
  ["0019_standing", standingSchema],
] as const;
export async function ensureSchema(db: SqlDriver) {
  let names: Set<string>;
  try {
    names = new Set(
      (
        await db.all<{ name: string }>(
          "SELECT name FROM sp_migrations LIMIT 64",
        )
      ).map((x) => x.name),
    );
  } catch {
    await db.run(initialSchema[0]);
    names = new Set();
  }
  if (names.has("0001_init") && MIGRATIONS.every(([name]) => names.has(name)))
    return;
  if (!names.has("0001_init")) {
    await db.run(initialSchema[0]);
    await initial(db);
  }
  for (const [name, list] of MIGRATIONS)
    if (!names.has(name))
      await db.batch([
        ...list.map((s, i) => stmt(`schema.${name.slice(0, 4)}.${i}`, raw(s))),
        stmt(
          "schema.commit",
          raw("INSERT OR IGNORE INTO sp_migrations(name) VALUES(?)", name),
        ),
      ]);
}
async function initial(db: SqlDriver) {
  for (let i = 1; i < initialSchema.length; i += 32)
    await db.batch(
      initialSchema
        .slice(i, i + 32)
        .map((s, j) => stmt("schema." + (i + j), raw(s))),
    );
  let ok = true;
  try {
    await db.run(vocabSQL);
    await db.all("SELECT term FROM sp_memory_fts_vocab LIMIT 1");
  } catch {
    ok = false;
  }
  await db.batch([
    stmt(
      "schema.vocab",
      raw(
        "UPDATE sp_settings SET config_json=json_set(config_json,'$.fts5vocab',json(?)) WHERE id=1",
        JSON.stringify(ok),
      ),
    ),
    stmt(
      "schema.commit",
      raw("INSERT OR IGNORE INTO sp_migrations(name) VALUES('0001_init')"),
    ),
  ]);
}

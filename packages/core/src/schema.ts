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
} from "./migration.ts";
export const vocabSQL =
  "CREATE VIRTUAL TABLE IF NOT EXISTS sp_memory_fts_vocab USING fts5vocab(sp_memory_fts, 'row')";
const applied = async (db: SqlDriver, name: string) =>
  (await db.all("SELECT 1 FROM sp_migrations WHERE name=? LIMIT 1", [name]))
    .length > 0;
export async function ensureSchema(db: SqlDriver) {
  await db.run(initialSchema[0]);
  if (!(await applied(db, "0001_init"))) await initial(db);
  for (const [name, list] of [
    ["0002_hardening", hardeningSchema],
    ["0003_indexes", indexSchema],
    ["0004_profile", profileSchema],
    ["0005_v3", v3Schema],
    ["0006_sessions", sessionsSchema],
    ["0007_efficiency", efficiencySchema],
    ["0008_sessions_hardening", sessionsHardeningSchema],
  ] as const)
    if (!(await applied(db, name)))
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

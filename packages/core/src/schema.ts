import type { SqlDriver } from "./types.ts";
import { stmt, raw } from "./driver.ts";
import { initialSchema } from "./migration.ts";
export const vocabSQL =
  "CREATE VIRTUAL TABLE IF NOT EXISTS sp_memory_fts_vocab USING fts5vocab(sp_memory_fts, 'row')";
export async function ensureSchema(db: SqlDriver) {
  await db.run(initialSchema[0]);
  if (
    (await db.all("SELECT 1 FROM sp_migrations WHERE name='0001_init' LIMIT 1"))
      .length
  )
    return;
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

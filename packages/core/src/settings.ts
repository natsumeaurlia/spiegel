import type {
  SpiegelConfig,
  RuntimeConfig,
  RetrievalConfig,
  LearningConfig,
  CellMode,
  Settings,
  SqlDriver,
  SpiegelDeps,
  SqlFragment,
  Statement,
} from "./types";
import { sql, stmt, read, write, day, raw } from "./driver";
export const defaults: SpiegelConfig = {
  rrf: {
    k: 10,
    w: {
      ident: 1.2,
      body_strict: 1,
      body_loose: 1.5,
      tag: 1.2,
      temporal: 1,
      dense: 1,
      imprint: 0.9,
      agent_memory: 0.7,
      graph: 0.25,
    },
  },
  fusion: {
    beta: 0.5,
    a: {
      ident: 0.2,
      body_strict: 0.2,
      body_loose: 0.3,
      tag: 0.15,
      temporal: 0.1,
      dense: 0.25,
      imprint: 0.15,
      agent_memory: 0,
      graph: 0.05,
    },
    normalization: "minmax",
  },
  gate: {
    listK: 50,
    bodyShare: 0.5,
    zStrong: 3.5,
    zModerate: 2,
    alphaStrong: 0.05,
    J: 10,
    moderateRank: 15,
    rareIdf: Math.log(4),
    rareDfMax: null,
    logitAccept: null,
    logitFloor: null,
    logitMargin: null,
    logitWeak: null,
    logitBand: null,
    logitNear: null,
  },
  fuzzy: { minWord: 4, maxEdits: 1, prefix: 2 },
  identity: { w: { canonical: 1, alias: 0.85, fuzzy: 0.6 } },
  graph: {
    d: 0.5,
    T: 4,
    qe: 0.5,
    idfMin: 0.7,
    dfExpandMax: 200,
    // Only dense hits that stand out seed the graph walk; fixed seeds pulled noise in at scale (benchmarks/TUNING.md).
    denseSeeds: 0,
    rescue: { z: 2.5, dfMax: 20, idfMin: Math.log(8) },
  },
  select: { pool: 60, perSource: 8, partitions: 4 },
  night: { scopes: 4 },
  mmr: { lambda: 0.7 },
  rerank: {
    max: 40,
    tokens: 27000,
    excerptChars: 1800,
    closeGap: 0.15,
    weight: 0.7,
    breaker: 3,
    drilldown: {
      enabled: true,
      topSources: 3,
      perSource: 16,
      maxExtra: 24,
      within: 80,
      passages: 80,
      leftOver: true,
      tokensByScript: true,
      words: true,
      wordScore: "bm25",
    },
    final: {
      top: 24,
      extra: 16,
      beside: true,
      again: 0.3,
      weight: 0.7,
      openingChars: 400,
      budgetShare: 0.5,
    },
  },
  interleave: { enabled: true, perLeg: 2 },
  knn: { enabled: false, topK: 6, minScore: 0.78 },
  extract: { enabled: false, maxFacts: 12 },
  profiles: { enabled: true, maxMembers: 20 },
  standing: { enabled: true, tokens: 400, model: false },
  values: { enabled: false, tokens: 200 },
  topics: { enabled: false, tokens: 600 },
  passages: { near: 2, whole: true, clear: { lead: 7, tokens: 7000 } },
  decay: { rule: 1, denial: 1, observation: 0.8, handoff: 0.7 },
  time: {
    soft: { weekDays: 3, monthDays: 15, yearDays: 183, recentDays: 14 },
    timeZone: "UTC",
    weekStart: 1,
  },
  brief: {
    tokens: 1500,
    shares: {
      rule: 0.25,
      denial: 0.13,
      decision: 0.18,
      preference: 0.07,
      append: 0.1,
      auto: 0.09,
      exception: 0.04,
      open: 0.02,
      index: 0.01,
      recent: 0.04,
      card: 0.02,
      topic: 0.02,
      skills: 0.01,
      changes: 0.02,
    },
  },
  calibration: {
    "bge-reranker-base": {
      accept: 1.791015625,
      floor: -10.1953125,
      margin: 6,
      band: 2,
      near: -6,
      shift: 0.223,
      temp: 3.472,
    },
  },
  languages: {
    // Measured in round 7 (benchmarks/TUNING.md) with embeddinggemma-2 vectors.
    ja: {
      dense: 2,
      rerankWeight: { "bge-reranker-base": 0.55 },
      // Raw v2-m3 logits, fitted on Japanese development queries (round 12).
      passageRanker: {
        embedding: "bge-m3",
        model: "bge-reranker-v2-m3",
        calibration: {
          accept: 1,
          near: -2.5,
          floor: -6.5,
          shift: 3.9,
          temp: 1.61,
        },
      },
      judge: { "clef-flash": { admit: 0.8, refuse: 0.04 } },
    },
  },
  fts5vocab: true,
  runtime: {
    preset: "paid",
    queueLimit: 15,
    extractLimit: 5,
    sweepLimit: 200,
    nightlyScopes: 4,
    nightlyInCron: false,
    d1Budget: 400,
    legacyReads: false,
    cellMode: "off",
  },
  vector: {
    skipExtractedParent: false,
    purgeInactive: false,
    lazyDense: false,
    partitionMode: "scope",
    openingWords: 0,
  },
  retrieval: {
    vnextDecide: true,
    facetPrune: true,
    anchorSwap: true,
    sourceSplit: false,
    nameRescue: false,
    nearBest: false,
    highlights: false,
    gear2Reflect: true,
    passages: 5,
    passageTokens: 4096,
    vectorPlaces: 3,
  },
  learning: {
    slowPathEnabled: false,
    minCuesFast: 20,
    minHoursFast: 6,
    minCuesSlow: 1,
    minHoursSlow: 24,
    maxEditsCap: 10,
    maxEditRatio: 0.05,
    maxCharDropRatio: 0.05,
    cooldownDays: 30,
    consecutiveRollbackLimit: 2,
  },
  thoughts: {
    perSession: 5,
    sessionCalls: 12,
    sessionChecks: 200,
    dailyCalls: 50,
    budgetShare: 0.5,
    minConfidence: 0.7,
    gapMs: 20_000,
    askAgainTurns: 20,
  },
};
/** Fits the Workers Free plan: small cron batches, one Vectorize namespace per visibility and fewer vectors. */
export const freePreset = (): Partial<SpiegelConfig> => ({
  runtime: {
    preset: "free",
    queueLimit: 4,
    extractLimit: 2,
    sweepLimit: 100,
    nightlyScopes: 1,
    nightlyInCron: true,
    d1Budget: 44,
    legacyReads: false,
    cellMode: "off",
  },
  vector: {
    skipExtractedParent: false,
    purgeInactive: true,
    lazyDense: true,
    partitionMode: "coarse",
  },
});
/** The host config over the preset of the tier. */
export const withPreset = (
  tier: string | undefined,
  config?: Partial<SpiegelConfig>,
) => (tier === "free" ? { ...freePreset(), ...config } : config);
/** One reranker goes by `@cf/baai/bge-reranker-base`, `BAAI/bge-reranker-base` or its bare name; calibrations use the last part. */
export const calibrationKey = (model: string) => model.split("/").at(-1)!;
/**
 * The settings for a question in `language`. They replace defaults only, so whatever the owner chose stands, and what is
 * tied to a model applies to that model only.
 */
export function inLanguage(
  c: SpiegelConfig,
  language: string,
  reranker?: string,
): SpiegelConfig {
  const own = c.languages?.[language];
  if (!own) return c;
  const weight = reranker && own.rerankWeight?.[calibrationKey(reranker)];
  return {
    ...c,
    fusion:
      own.dense !== undefined && c.fusion.a.dense === defaults.fusion.a.dense
        ? { ...c.fusion, a: { ...c.fusion.a, dense: own.dense } }
        : c.fusion,
    rerank:
      weight && c.rerank.weight === defaults.rerank.weight
        ? { ...c.rerank, weight }
        : c.rerank,
  };
}
/** Use the dense shortlist and rerank whole passages only for a measured
 * model pair. Keep the owner's limits and any explicit calibration. */
export function passageSettings(
  c: SpiegelConfig,
  language: string,
  d: SpiegelDeps,
): SpiegelConfig | undefined {
  const pair = c.languages?.[language]?.passageRanker;
  if (
    !pair ||
    d.judge ||
    !d.embedder ||
    !d.reranker?.scale ||
    calibrationKey(d.embedder.model) !== pair.embedding ||
    calibrationKey(d.reranker.model) !== pair.model
  )
    return;
  const { rerank, select } = c;
  return {
    ...c,
    select: {
      ...select,
      perSource:
        select.perSource === defaults.select.perSource ? 16 : select.perSource,
    },
    rerank: {
      ...rerank,
      max: rerank.max === defaults.rerank.max ? 60 : rerank.max,
      tokens: rerank.tokens === defaults.rerank.tokens ? 52000 : rerank.tokens,
      weight: rerank.weight === defaults.rerank.weight ? 0.99 : rerank.weight,
    },
    calibration: { [pair.model]: pair.calibration, ...c.calibration },
  };
}

/** Logit of a probability, clamped so 0 and 1 stay finite. */
export const logit = (p: number) => {
  const x = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(x / (1 - x));
};
export type SettingsRow = Omit<
  Settings,
  "config" | "auto_approve_agent_writes"
> & {
  config_json: string;
  brief_epoch: number;
  brief_epoch_at: number;
  rerank_paused_until: number | null;
  rerank_failures: number;
};
/** A stored `{tokens}` keeps the default shares, so a share added in a new version reaches old installations. */
function nested(...layers: unknown[]) {
  const all = layers.filter(
    (x): x is Partial<SpiegelConfig["brief"]> => !!x && typeof x === "object",
  );
  return {
    ...Object.assign({}, ...all),
    shares: Object.assign({}, ...all.map((x) => x.shares)),
  } as SpiegelConfig["brief"];
}
const CELL_MODES: readonly CellMode[] = [
  "off",
  "shadow_write",
  "shadow_read",
  "read",
  "write",
];
export const isCellMode = (v: unknown): v is CellMode =>
  typeof v === "string" && (CELL_MODES as readonly string[]).includes(v);
export function unpack(r: SettingsRow, d: SpiegelDeps) {
  const { config_json, ...x } = r;
  const stored = JSON.parse(config_json) as Record<string, unknown>;
  const storedRuntime =
    stored.runtime && typeof stored.runtime === "object"
      ? (stored.runtime as Partial<RuntimeConfig>)
      : undefined;
  const legacyReads =
    typeof storedRuntime?.legacyReads === "boolean"
      ? storedRuntime.legacyReads
      : (d.config?.runtime?.legacyReads ?? defaults.runtime!.legacyReads);
  const cellMode: CellMode = isCellMode(storedRuntime?.cellMode)
    ? storedRuntime.cellMode
    : isCellMode(d.config?.runtime?.cellMode)
      ? d.config.runtime.cellMode
      : (defaults.runtime!.cellMode ?? "off");
  const runtime: RuntimeConfig = {
    ...defaults.runtime!,
    ...storedRuntime,
    ...d.config?.runtime,
    legacyReads,
    cellMode,
  };
  const retrieval: RetrievalConfig = {
    ...defaults.retrieval!,
    ...(stored.retrieval && typeof stored.retrieval === "object"
      ? (stored.retrieval as Partial<RetrievalConfig>)
      : undefined),
    ...d.config?.retrieval,
  };
  const learning: LearningConfig = {
    ...defaults.learning!,
    ...(stored.learning && typeof stored.learning === "object"
      ? (stored.learning as Partial<LearningConfig>)
      : undefined),
    ...d.config?.learning,
  };
  // Without a language its values are off. A part of a language's values leaves the others at their defaults.
  const chosen =
    d.config?.languages ??
    (stored.languages as SpiegelConfig["languages"]) ??
    defaults.languages!;
  const languages = Object.fromEntries(
    Object.entries(chosen).map(([k, v]) => [
      k,
      { ...defaults.languages![k], ...v },
    ]),
  );
  const auto_approve_agent_writes =
    typeof stored.autoApproveAgentWrites === "boolean"
      ? stored.autoApproveAgentWrites
      : (d.config?.autoApproveAgentWrites ?? true);
  return {
    ...x,
    enabled: !!r.enabled,
    ai_enabled: !!r.ai_enabled,
    vector_enabled: !!r.vector_enabled,
    blob_enabled: !!r.blob_enabled,
    agent_memory_enabled: !!r.agent_memory_enabled,
    auto_approve_agent_writes,
    config: {
      ...defaults,
      ...stored,
      ...d.config,
      runtime,
      retrieval,
      learning,
      languages,
      brief: nested(defaults.brief, stored.brief, d.config?.brief),
      autoApproveAgentWrites: auto_approve_agent_writes,
    } as SpiegelConfig,
  };
}
export const settingsStatement = () =>
  stmt("settings", sql`SELECT * FROM sp_settings WHERE id=1 LIMIT 1`);
export async function settings(d: SpiegelDeps) {
  return unpack((await read<SettingsRow>(d.db, settingsStatement()))[0], d);
}
/**
 * The search budget a new deployment starts with is sized in reranker tokens. A language model's token costs about 30
 * times as much (9,091 against 283 neurons per million, Workers AI pricing on 2026-12-23), so it counts for 20 there and
 * leaves the 500,000 a day such calls always had. A larger budget keeps that weight, or raising it for more reranked
 * recalls would let language model calls spend far more neurons than it says. A smaller one counts every token once.
 */
export const languageTokens = (s: Settings, tokens: number) =>
  s.search_daily_tokens >= 10_000_000 ? tokens * 20 : tokens;
export function reserveStatements(
  s: Settings,
  time: number,
  search: boolean,
  tokens: number,
  calls = 1,
  extraWhere?: SqlFragment,
  // Callers that can only read get a part of the day, so they cannot use up what learning needs. The judge gets a part of
  // the search budget, so it cannot use up what the reranker needs.
  share = 1,
): Statement[] {
  const k = day(time);
  const x = search
    ? sql`UPDATE sp_budget SET search_calls=search_calls+${calls},search_tokens=search_tokens+${tokens} WHERE day=${k} AND search_calls+${calls}<=${Math.floor(s.search_daily_calls * share)} AND search_tokens+${tokens}<=${Math.floor(s.search_daily_tokens * share)}`
    : sql`UPDATE sp_budget SET calls=calls+${calls},tokens=tokens+${tokens} WHERE day=${k} AND calls+${calls}<=${Math.floor(s.daily_calls * share)} AND tokens+${tokens}<=${Math.floor(s.daily_tokens * share)}`;
  const guard = extraWhere ? sql` AND (${extraWhere})` : raw("");
  return [
    stmt("budget.open", sql`INSERT OR IGNORE INTO sp_budget(day) VALUES(${k})`),
    stmt(
      "budget.reserve",
      sql`${x} AND EXISTS(SELECT 1 FROM sp_settings WHERE enabled=1 AND consent_generation=${s.consent_generation} AND consent_at IS NOT NULL AND ai_enabled=1)${guard}`,
    ),
  ];
}
export async function reserve(
  db: SqlDriver,
  s: Settings,
  time: number,
  search: boolean,
  tokens: number,
  calls = 1,
  share = 1,
) {
  if (!s.enabled || !s.consent_at || !s.ai_enabled) return false;
  const res = await db.batch(
    reserveStatements(s, time, search, tokens, calls, undefined, share),
  );
  return res[1].changes === 1;
}
export async function breaker(db: SqlDriver, time: number, ok: boolean) {
  await write(
    db,
    stmt(
      "rerank.breaker",
      ok
        ? sql`UPDATE sp_settings SET rerank_failures=0,rerank_paused_until=NULL WHERE id=1`
        : sql`UPDATE sp_settings SET rerank_failures=rerank_failures+1,rerank_paused_until=CASE WHEN rerank_failures>=2 THEN ${time + 900000} END WHERE id=1`,
    ),
  );
}
export async function timed<T>(p: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("TIMEOUT")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

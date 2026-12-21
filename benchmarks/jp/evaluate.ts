import { Database } from "bun:sqlite";
import {
  createSpiegel,
  defaultPrivacy,
  keysetPolicy,
  ensureSchema,
  defaults,
  type Principal,
  type SpiegelConfig,
} from "../../packages/core/src";
import { sqlite } from "../../packages/core/src/drivers/sqlite";
// Independent synthetic topics. Each row names a subject and two ways of referring to it.
const topics = [
  [
    "ShelfClock",
    "棚時計",
    "inventory refresh",
    "在庫照合",
    "Refresh quantities after closing.",
  ],
  [
    "ParcelBell",
    "荷物通知",
    "arrival alert",
    "到着連絡",
    "Notify the receiving desk when a parcel arrives.",
  ],
  [
    "InkBridge",
    "印刷連携",
    "printer connection",
    "印刷機接続",
    "Connect printers over the office network.",
  ],
  [
    "LinenStock",
    "布地管理",
    "fabric reserve",
    "織物備蓄",
    "Keep fabric in a dry cabinet.",
  ],
  [
    "FjordGate",
    "水門監視",
    "water level",
    "水位調整",
    "Close the gate before storms.",
  ],
  [
    "FrostMeter",
    "冷却監視",
    "freezer temperature",
    "冷凍庫温度",
    "Check the sensor twice each day.",
  ],
  [
    "HollowBoard",
    "掲示板",
    "notice archive",
    "掲示保存",
    "Keep notices for two terms.",
  ],
  [
    "CliffRunner",
    "経路計算",
    "route planner",
    "配送経路",
    "Avoid steep paths during winter.",
  ],
  [
    "SeedGuide",
    "種子手帳",
    "garden planting",
    "播種記録",
    "Record the sowing date on every tray.",
  ],
  [
    "PaperDrift",
    "紙面調整",
    "page margins",
    "余白設定",
    "Leave room for annotations.",
  ],
  [
    "LightDock",
    "照明制御",
    "lamp brightness",
    "明度制限",
    "Dim the lamps at dusk.",
  ],
  [
    "DuneWatch",
    "砂丘観測",
    "wind direction",
    "風向測定",
    "Point the vane north before sampling.",
  ],
  [
    "CopperStack",
    "銅板倉庫",
    "plate storage",
    "金属保管",
    "Use separate racks for heavy plates.",
  ],
  [
    "TwinLens",
    "双眼鏡",
    "optical alignment",
    "光軸調整",
    "Align both lenses once a week.",
  ],
  [
    "WeaveQueue",
    "織機管理",
    "loom schedule",
    "機織予定",
    "Reserve morning slots for repairs.",
  ],
  [
    "OakIndex",
    "書棚目録",
    "book catalogue",
    "図書分類",
    "Sort books by subject.",
  ],
  [
    "TideLedger",
    "潮位記録",
    "harbor tide",
    "港湾観測",
    "Use the lower pier as the reference.",
  ],
  [
    "MistArchive",
    "霧記録",
    "visibility report",
    "視界報告",
    "Log observations before sunrise.",
  ],
  [
    "CrateLift",
    "昇降機",
    "lift maintenance",
    "設備点検",
    "Disconnect the motor during service.",
  ],
  [
    "FinchMap",
    "野鳥地図",
    "bird migration",
    "渡鳥経路",
    "Publish only coarse locations.",
  ],
  [
    "SnowMarker",
    "積雪標識",
    "snow depth",
    "積雪測定",
    "Read the marker before clearing snow.",
  ],
  [
    "ClayWheel",
    "陶芸設備",
    "pottery rotation",
    "回転速度",
    "Start the wheel at low speed.",
  ],
  [
    "ReefGuide",
    "海底案内",
    "coral protection",
    "珊瑚保護",
    "Keep vessels outside the marked boundary.",
  ],
  [
    "MossRecorder",
    "植生調査",
    "plant diversity",
    "植物分布",
    "Count distinct specimens in each grid.",
  ],
];
export async function measure(config: SpiegelConfig = defaults) {
  const h = new Database(":memory:"),
    db = sqlite(h);
  await ensureSchema(db);
  const api = createSpiegel({
    db,
    privacy: defaultPrivacy(db),
    scope: keysetPolicy(),
    config,
  });
  const p: Principal = {
    kind: "owner",
    scopeKeys: ["library", "vault:internal"],
    ref: "curator",
  };
  const reader: Principal = {
    kind: "member",
    scopeKeys: ["library"],
    ref: "visitor",
    grants: ["read"],
  };
  const core: { query: string; id?: number; companion?: number }[] = [];
  for (const [i, [name, alias, english, japanese, note]] of topics.entries()) {
    const {
      memories: [{ id }],
    } = await api.retain(p, {
      scope: "library",
      title: english,
      body: japanese + "。 " + note,
      canonicalName: name,
      aliases: [alias],
      kind: "rule",
    });
    let companion: number | undefined;
    if (i % 4 === 0) {
      const kind = i % 8 === 0 ? "denial" : "exception";
      companion = (
        await api.retain(p, {
          scope: "library",
          kind,
          body:
            kind === "denial"
              ? "Never apply this during repair work."
              : "Emergency access is exempt.",
        })
      ).memories[0].id;
      await db.run(
        "INSERT INTO sp_edges(src_id,dst_id,relation) VALUES(?,?,?)",
        [id, companion, kind === "denial" ? "contradicts" : "extends"],
      );
    }
    await api.retain(p, {
      scope: "vault:internal",
      canonicalName: name,
      body: english + " " + japanese,
    });
    core.push(
      { id, companion, query: "Explain the rule for " + name },
      { id, companion, query: alias + "の方針を教えて" },
      {
        id,
        companion,
        query: i % 2 ? english + " instructions" : japanese + "の手順",
      },
    );
  }
  for (const query of [
    "山岳救助",
    "燃料電池",
    "quasar redshift",
    "ancient manuscripts",
    "流星群予測",
    "acoustic impedance",
    "砂糖菓子",
    "在庫照合の外部監査",
    "印刷機の電力料金",
    "冷凍庫の購入予算",
    "harbor tide insurance",
    "printer warranty claim",
    "garden planting tax",
  ])
    core.push({ query });
  let leaks = 0,
    total = 0,
    together = 0;
  const rows: Partial<Record<"r20" | "mrr" | "ndcg5" | "empty", number>>[] = [];
  for (const { query, id, companion } of core) {
    const result = await api.recall(reader, { query, limit: 20 });
    const all = [...result.memories, ...result.open_questions];
    leaks += all.filter((m) => m.scope !== "library").length;
    const rank = all.findIndex((m) => m.id === id) + 1;
    if (process.env.TRACE && id && !rank)
      console.error(query, result.abstained);
    if (companion) {
      total++;
      together += Number(rank > 0 && all.some((m) => m.id === companion));
    }
    rows.push(
      id
        ? {
            r20: Number(rank > 0),
            mrr: rank ? 1 / rank : 0,
            ndcg5: rank > 0 && rank <= 5 ? 1 / Math.log2(rank + 1) : 0,
          }
        : { empty: Number(all.length === 0) },
    );
  }
  // These generated probes have no relevance judgments. Only shape and isolation are checked.
  const probes = Array.from({ length: 21 }, (_, i) => ({
    scope: ["vault:internal"],
    query:
      (i % 2 ? "Restricted record " : "非公開記録 ") +
      String.fromCharCode(65 + i),
    limit: 20,
  }));
  for (const req of probes) {
    if (!req.query || !req.scope.length) throw Error("Invalid probe");
    const r = await api.recall(reader, { ...req, explain: true });
    leaks +=
      r.memories.length +
      r.open_questions.length +
      (r.explain?.graph.mass.length ?? 0) +
      (r.explain?.tags.resolved.length ?? 0);
  }
  const avg = (k: "r20" | "mrr" | "ndcg5" | "empty") => {
    const a = rows.flatMap((r) => (typeof r[k] === "number" ? [r[k]!] : []));
    return a.reduce((x, y) => x + y, 0) / a.length;
  };
  h.close();
  return {
    core: core.length,
    structural: probes.length,
    leaks,
    companion: together / total,
    total,
    r20: avg("r20"),
    mrr: avg("mrr"),
    ndcg5: avg("ndcg5"),
    noAnswer: avg("empty"),
    rows,
  };
}
if (import.meta.main) {
  const config = structuredClone(defaults);
  for (const [path, v] of Object.entries(
    JSON.parse(process.env.CONFIG ?? "{}"),
  )) {
    const parts = path.split("."),
      last = parts.pop()!;
    let current = config as unknown as Record<string, unknown>;
    for (const p of parts) current = current[p] as Record<string, unknown>;
    current[last] = v;
  }
  console.log(JSON.stringify(await measure(config)));
}

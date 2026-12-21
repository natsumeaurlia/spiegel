import { network } from "./network";
import type {
  GraphView,
  MemoryView,
  ReviewQueue,
  SkillView,
  RecallResult,
  Settings,
  Health,
  RevisionView,
  AdminApi,
} from "@natsumeaurlia/spiegel-core";
const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.querySelector<T>(id)!;
const main = el("main"),
  nav = el("nav"),
  account = el("#account"),
  message = el("#message");
const esc = (v: unknown) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const json = (v: unknown) =>
  "<pre>" + esc(JSON.stringify(v, null, 2)) + "</pre>";
const info = (title: string, v: unknown) =>
  "<details><summary>" + esc(title) + "</summary>" + json(v) + "</details>";
const fmt = (n?: number | null) =>
  n == null ? "Open" : new Date(n).toLocaleString();
const option = (v: string, label = v, selected = false) =>
  `<option value="${esc(v)}" ${selected ? "selected" : ""}>${esc(label)}</option>`;
const empty = (s: string) =>
  `<div class="empty"><img alt="" width="64" src="/spiegel-mirror.svg"/><h3>${esc(s)}</h3></div>`;
const pages = [
  "Mirror",
  "Recall",
  "Review",
  "Dreaming",
  "Skills",
  "Health",
  "Settings",
];
let page = "Mirror",
  scope = "",
  scopes: GraphView["scopes"] = [],
  canvas: ReturnType<typeof network> | undefined,
  epoch = 0,
  serial = 0;
const suffix = () => (scope ? "?scope=" + encodeURIComponent(scope) : "");
const current = () => (scope ? [scope] : undefined);
const errors = (e: unknown) => {
  message.textContent = e instanceof Error ? e.message : String(e);
  message.hidden = false;
  setTimeout(() => (message.hidden = true), 5000);
};
const run = (fn: () => Promise<unknown>) => {
  void fn().catch(errors);
};
async function api<T>(
  path: string,
  body?: unknown,
  method = body ? "POST" : "GET",
): Promise<T> {
  const r = await fetch("/api/" + path, {
    method,
    headers: { "Content-Type": "application/json", "X-Spiegel": "1" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    const err = (await r.json()) as { error?: { code: string } };
    throw Error(err.error?.code ?? "Request failed");
  }
  return r.json() as Promise<T>;
}
function form(id: string, fn: (v: Record<string, string>) => Promise<unknown>) {
  const f = el<HTMLFormElement>(id);
  f.onsubmit = (e) => {
    e.preventDefault();
    const b = f.querySelector("button[type=submit]") as HTMLButtonElement;
    b.disabled = true;
    run(async () => {
      try {
        await fn(Object.fromEntries(new FormData(f)) as Record<string, string>);
      } finally {
        b.disabled = false;
      }
    });
  };
}
function login(mode: "setup" | "login" | "recover", token?: string) {
  nav.innerHTML = account.innerHTML = "";
  const ready = mode === "login";
  main.innerHTML = `<section class="welcome"><img width="62" src="/spiegel-mirror.svg" alt=""><small>Private workspace</small><h2>${ready ? "Open Spiegel" : mode === "setup" ? "Set up Spiegel" : "Recover access"}</h2>${token ? "<p>Save this owner token now. It is shown once.</p><pre>" + esc(token) + "</pre>" : ""}
 <form id="login"><label>${ready ? "Access token" : "Setup token"}<input name="access" type="password" required autocomplete="off"></label><button class="primary" type="submit">${ready ? "Sign in" : "Create owner token"}</button></form>
 ${mode === "setup" ? "" : '<button id="switch">' + (ready ? "Recover access" : "Back to sign in") + "</button>"}</section>`;
  if (mode !== "setup")
    el("#switch").onclick = () => login(ready ? "recover" : "login");
  form("#login", async (v) => {
    if (ready) {
      await api("session", { token: v.access });
      await open();
    } else
      login(
        "login",
        (
          await api<{ token: string }>(
            mode === "setup" ? "setup" : "setup/recover",
            { setup_token: v.access },
          )
        ).token,
      );
  });
}
async function open() {
  const status = await api<{ setup: boolean }>("status");
  if (!status.setup) return login("setup");
  try {
    scopes = (await api<GraphView>("graph?limit=1")).scopes;
  } catch (e) {
    if (
      e instanceof Error &&
      ["UNAUTHORIZED", "RATE_LIMIT"].includes(e.message)
    )
      return login("login");
    throw e;
  }
  account.innerHTML = '<button title="End this session">Sign out</button>';
  el("#account button").onclick = () =>
    run(async () => {
      await api("session", undefined, "DELETE");
      canvas?.destroy();
      scope = "";
      page = "Mirror";
      login("login");
    });
  await render();
}
function record(m: MemoryView) {
  return `<small>${esc(m.kind)} · v${m.version} · ${esc(m.status)}${m.status === "approved" && m.privacy_state === "held" ? " · held, not searchable" : ""}</small><h3>${esc(m.title || m.canonical_name || m.scope)}</h3><p class="body">${esc(m.body)}</p><div class="tags">${m.tags.map((t) => "<span>" + esc(t) + "</span>").join("")}</div>`;
}
const details = (m: MemoryView) =>
  `${record(m)}<dl>${Object.entries({
    Lifecycle: m.lifecycle,
    Scope: m.scope,
    Occurred: fmt(m.occurred_start),
    Mentioned: fmt(m.mentioned_at),
    Validity: fmt(m.valid_from) + " to " + fmt(m.valid_until),
    "Replaced by": m.superseded_by ?? "None",
  })
    .map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`)
    .join("")}</dl>${info("Sources and versions", m.sources)}`;
async function render() {
  const ticket = ++epoch;
  serial++;
  canvas?.destroy();
  nav.innerHTML = pages
    .map(
      (p) =>
        `<button aria-current="${p === page ? "page" : "false"}">${p}</button>`,
    )
    .join("");
  nav.querySelectorAll("button").forEach(
    (b, i) =>
      (b.onclick = () => {
        page = pages[i];
        run(render);
      }),
  );
  const heads: Record<string, string> = {
    Mirror: "Knowledge network",
    Recall: "Live recall",
    Review: "Review queue",
    Dreaming: "Nightly dreaming",
    Skills: "Skills library",
    Health: "Health & activity",
    Settings: "Connections & privacy",
  };
  main.innerHTML = `<div class="bar"><div><small>${page === "Mirror" ? "Memory explorer" : page}</small><h2>${heads[page]}</h2></div>${["Settings", "Health"].includes(page) ? "" : `<label class="scope">Scope <select id="scope">${option("", "All scopes") + scopes.map((s) => option(s.key, s.label, scope === s.key)).join("")}</select></label>`}</div><section id="content"><img class="loading" src="/spiegel-mirror.svg" alt="Loading"></section>`;
  const root = el("#content"),
    args = suffix();
  if (el("#scope"))
    el<HTMLSelectElement>("#scope").onchange = (e) => {
      scope = (e.target as HTMLSelectElement).value;
      run(render);
    };
  switch (page) {
    case "Mirror": {
      const graph = await api<GraphView>(
        "graph" + args + (scope ? "&" : "?") + "limit=400",
      );
      if (ticket !== epoch) return;
      root.innerHTML = `<div class="workspace"><article class="map"><div class="row controls"><select aria-label="Layout" id="layout">${["Constellation", "Clusters", "Timeline"].map((x) => option(x)).join("")}</select><select hidden id="axis" aria-label="Date axis">${option("mentioned_at", "Mentioned") + option("occurred_start", "Occurred")}</select><div class="spacer"></div><button id="out" aria-label="Zoom out">−</button><button id="in" aria-label="Zoom in">+</button><button id="reset">Reset</button></div>
 ${graph.nodes.length ? '<canvas tabindex="0" aria-label="Knowledge network" aria-describedby="guide"></canvas>' : empty("No memories yet") + "<p>Use the CLI or the API to retain your first memory.</p>"}
 <div class="footer"><strong>${graph.nodes.length} nodes · ${graph.edges.length} edges${graph.truncated ? " · Limited view" : ""}</strong><div class="row filters">${[...new Set(graph.edges.map((e) => e.relation))].map((r) => `<button aria-pressed="true">${esc(r)}</button>`).join("")}</div></div></article>
 <aside><small>Inspector</small><div id="inspect" aria-live="polite"></div></aside></div>
 <p id="guide">Drag or use arrows to rotate. Shift-drag to pan. Zoom with the wheel, pinch or + / −. Select with [ and ]. Reset with 0 and clear with Esc.</p>`;
      const panel = el("#inspect");
      const list = () => {
        panel.innerHTML = `<h3>Explore memories</h3><p>Select a node to trace its sources, changes and connections.</p><div class="legend">${[...new Set(graph.nodes.map((n) => n.type))].map((t) => `<span class="${esc(t)}">${esc(t)} · ${graph.nodes.filter((n) => n.type === t).length}</span>`).join("")}</div><div class="list">${graph.nodes.map((n, i) => `<button data-index="${i}">${esc(n.label)}</button>`).join("")}</div>`;
      };
      list();
      if (!graph.nodes.length) return;
      panel.onclick = (e) => {
        const i = (e.target as HTMLElement).dataset.index;
        if (i) canvas?.select(Number(i));
      };
      canvas = network(el<HTMLCanvasElement>("canvas"), graph, (v) => {
        const tick = ++serial;
        if (!v) return list();
        const links = graph.edges
          .filter((e) => e.source === v.id || e.target === v.id)
          .map((e) => {
            const i = graph.nodes.findIndex(
              (n) => n.id === (e.source === v.id ? e.target : e.source),
            );
            return `<button data-index="${i}">${esc(e.relation)} · ${esc(graph.nodes[i]?.label)}</button>`;
          })
          .join("");
        panel.innerHTML = `<div id="selected"><h3>${esc(v.label)}</h3><p>${esc(v.type)} · ${v.uses} uses</p></div><div class="list">${links}</div>`;
        if (v.type === "memory")
          run(async () => {
            const id = v.id.slice(1),
              [m, history] = await Promise.all([
                api<MemoryView>("memories/" + id),
                api<RevisionView[]>("memories/" + id + "/revisions"),
              ]);
            if (serial === tick)
              el("#selected").innerHTML =
                details(m) + info("Revision history", history);
          });
      });
      for (const b of root.querySelectorAll<HTMLButtonElement>(
        ".filters button",
      ))
        b.onclick = () =>
          b.setAttribute(
            "aria-pressed",
            String(canvas?.toggle(b.textContent!)),
          );
      el<HTMLSelectElement>("#layout").onchange = (e) => {
        const v = (e.target as HTMLSelectElement).value;
        canvas?.layout(v);
        el("#axis").hidden = v !== "Timeline";
      };
      el<HTMLSelectElement>("#axis").onchange = (e) =>
        canvas?.axis((e.target as HTMLSelectElement).value);
      el("#in").onclick = () => canvas?.zoom(1.2);
      el("#out").onclick = () => canvas?.zoom(1 / 1.2);
      el("#reset").onclick = () => canvas?.reset();
      break;
    }
    case "Recall": {
      root.innerHTML = `<article><form id="query"><label>Question<input name="query" required maxlength="1024" autofocus></label><div class="row"><label>Reference time<input type="datetime-local" name="ref"></label><label>Time zone<input name="tz" value="${esc(Intl.DateTimeFormat().resolvedOptions().timeZone)}"></label><label>Focus<select name="focus"><option>open</option><option>named</option></select></label><label>Rerank<select name="rerank"><option value="">saved setting</option><option>auto</option><option>off</option><option>on</option></select></label></div>
 <details><summary>Tag filters</summary><div class="row">${["all", "any", "none", "narrow_any"].map((k) => `<label>${k}<input name="${k}" placeholder="key:value, …"></label>`).join("")}</div></details>
 <button class="primary" type="submit">Run recall</button></form></article><div id="response" aria-live="polite"></div>`;
      form("#query", async (v) => {
        const tags = (k: string) =>
          v[k]
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        const filter = {
          all: tags("all"),
          none: tags("none"),
          any: v.any ? [tags("any")] : [],
          narrow_any: v.narrow_any
            ? [{ tags: tags("narrow_any"), resolve: "fuzzy" }]
            : [],
        };
        const r = await api<RecallResult>("recall", {
          query: v.query,
          referenceTime: v.ref ? new Date(v.ref).getTime() : undefined,
          timeZone: v.tz,
          scope: current(),
          filter,
          focus: v.focus,
          rerank: v.rerank || undefined,
          explain: true,
        });
        if (ticket !== epoch) return;
        const x = r.explain!;
        el("#response").innerHTML =
          `<article><small>${esc(r.strategy)} · ${x.d1_round_trips} D1 round trips</small><h3>${r.abstained ? "Abstained · " + esc(r.abstained) : r.memories.length + " matches · " + esc(r.match_confidence)}</h3>${info("Gate evidence", x.gate) + info("Terms, tags and time", { ...x.query, ...x.tags }) + info("Graph paths", x.graph) + info("Timing and fallbacks", { timings: x.timings, degraded: r.degraded }) + info("Candidate scores", x.results)}</article>` +
          [...r.memories, ...r.open_questions]
            .map((m) => {
              const y = x.results.find((z) => z.id === m.id);
              return `<article>${record(m)}<strong>${esc(y?.rule)} · ${esc(m.evidence)} · ${m.score.toFixed(4)}</strong><div class="row">${y?.legs.map((l) => `<span>${esc(l.leg)} #${l.rank} · ${l.norm.toFixed(3)}</span>`).join("") ?? ""}</div>${info("Fusion, reranking and excerpts", y)}</article>`;
            })
            .join("");
      });
      break;
    }
    case "Review": {
      const queue = await api<ReviewQueue>("review" + args);
      const checks: Record<string, string> = {
        privacy_hold: "I checked the personal data in this memory",
        injection: "I checked the instructions in this memory",
      };
      root.innerHTML =
        queue.items
          .map(
            (r, i) =>
              `<article><small>${esc(r.type)}</small>${r.type === "memory" ? "<h3>" + esc(r.reasons.join(" · ")) + "</h3>" + record(r.memory) + r.reasons.map((k) => (checks[k] ? `<label><input type="checkbox" data-for="${i}" data-confirm="${k}"> ${checks[k]}</label>` : "")).join("") : r.type === "proposal" ? json(r.proposal) : record(r.from) + "<strong>" + esc(r.relation) + "</strong>" + record(r.to)}<div class="row">${(r.type === "memory" ? ["approve", "reject", "revoke"] : r.type === "edge" ? ["accept", "reject"] : ["accept", "dismiss"]).map((a) => `<button data-item="${i}">${a}</button>`).join("")}</div></article>`,
          )
          .join("") || empty("No pending reviews");
      for (const b of root.querySelectorAll<HTMLButtonElement>("[data-item]"))
        b.onclick = () =>
          run(async () => {
            const x = queue.items[Number(b.dataset.item)],
              action = b.textContent;
            if (x.type === "memory") {
              // Each warning is confirmed on its own; approval sends only the ticked boxes.
              const ticked = (k: string) =>
                action === "approve" &&
                !!root.querySelector<HTMLInputElement>(
                  `[data-for="${b.dataset.item}"][data-confirm="${k}"]`,
                )?.checked;
              await api(
                "memories/" + x.memory.id,
                {
                  action,
                  expectedVersion: x.memory.version,
                  confirmInjection: ticked("injection"),
                  confirmPrivacy: ticked("privacy_hold"),
                },
                "PATCH",
              );
            } else
              await api(
                x.type === "edge"
                  ? "edges/" + x.id + "/decision"
                  : "proposals/" + x.proposal.id + "/decision",
                { action },
              );
            await render();
          });
      break;
    }
    case "Dreaming": {
      const data = await api<{ state: object; cards: MemoryView[] }>(
        "dreaming" + args,
      );
      root.innerHTML =
        '<article><button id="night">Run now</button>' +
        info("Last run and progress", data.state) +
        "</article><h3>Project cards</h3>" +
        (data.cards
          .map((m) => "<article>" + details(m) + "</article>")
          .join("") || empty("No project cards"));
      root.querySelector<HTMLButtonElement>("#night")!.onclick = () =>
        run(async () => {
          await api("dream", {});
          await render();
        });
      break;
    }
    case "Skills": {
      const skills = await api<SkillView[]>("skills" + args);
      root.innerHTML =
        skills
          .map(
            (s, i) =>
              `<article><small>${esc(s.status)} · v${esc(s.version?.version)}</small><h3>${esc(s.title)}</h3><p>${esc(s.version?.description)}</p>${info("Instructions and sources", s.version)}<div class="row">${(s.version?.state === "proposed" ? ["approve", "reject"] : ["success", "failure", "partial"]).map((a) => `<button data-skill="${i}">${a}</button>`).join("")}</div></article>`,
          )
          .join("") || empty("No skills available");
      for (const b of root.querySelectorAll<HTMLButtonElement>("[data-skill]"))
        b.onclick = () =>
          run(async () => {
            const s = skills[Number(b.dataset.skill)],
              decide = s.version?.state === "proposed";
            await api("skills/" + s.id + (decide ? "/decision" : "/report"), {
              version: s.version?.version,
              [decide ? "action" : "outcome"]: b.textContent,
            });
            b.textContent = "Recorded";
            b.disabled = true;
            if (decide) await render();
          });
      break;
    }
    case "Health": {
      const [health, stats] = await Promise.all([
        api<Health>("health"),
        api<Awaited<ReturnType<AdminApi["stats"]>>>("stats"),
      ]);
      root.innerHTML =
        '<small>Last seven days</small><div class="metrics">' +
        Object.entries(health)
          .filter(([k]) => k.endsWith("_rate") || k.endsWith("_seconds"))
          .map(
            ([k, n]) =>
              `<article>${esc(k.replaceAll("_", " "))}<h2>${n == null ? "No data" : k.endsWith("_rate") ? (n * 100).toFixed(1) + "%" : n.toFixed(1) + "s"}</h2></article>`,
          )
          .join("") +
        "</div><article><h3>Anonymous activity</h3><p>Counts only. Questions and identities are excluded.</p>" +
        info("Daily totals", stats.days) +
        info("Found and retained by leg", stats.legs) +
        info("Most used", stats.top) +
        "</article>";
      break;
    }
    case "Settings": {
      const data = await api<{
        settings: Settings;
        bindings: Record<string, string>;
        last_cron: object;
      }>("settings");
      const terms =
        await api<{ term: string; kind: string }[]>("settings/terms");
      const words = (kind: string) =>
        esc(
          terms
            .filter((t) => t.kind === kind)
            .map((t) => t.term)
            .join("\n"),
        );
      const s = data.settings,
        flags = [
          "enabled",
          "ai_enabled",
          "vector_enabled",
          "agent_memory_enabled",
          "blob_enabled",
          "consent_at",
        ] as const;
      const limits = [
        "daily_calls",
        "daily_tokens",
        "search_daily_calls",
        "search_daily_tokens",
      ] as const;
      root.innerHTML = `<article><h3>Bindings</h3><div class="row">${Object.entries(
        data.bindings,
      )
        .map(([k, v]) => `<span>${esc(k)} · ${esc(v)}</span>`)
        .join(
          "",
        )}</div>${info("Last scheduled runs", data.last_cron)}<p>Enable optional bindings using spiegel deploy --with vectorize,r2,agent-memory.</p></article><article><h3>Data processing</h3><form id="prefs"><div class="row">${flags.map((k) => `<label><input type="checkbox" name="${k}" ${s[k] ? "checked" : ""}> ${k === "consent_at" ? "Allow external processing and copies" : k.replaceAll("_", " ")}</label>`).join("")}</div><p>Removing consent queues deletion of existing copies.</p><div class="row">${limits.map((k) => `<label>${k.replaceAll("_", " ")}<input type="number" min="0" name="${k}" value="${s[k]}"></label>`).join("")}<label>Rerank<select name="rerank_mode">${["auto", "on", "off"].map((k) => option(k, k, s.rerank_mode === k)).join("")}</select></label></div><button class="primary" type="submit">Save settings</button></form></article>
 <article><h3>Private terms</h3><form id="terms"><p>One per line, up to 64 characters. New writes replace them with a placeholder.</p><div class="row"><label>Member names<textarea name="names" rows="6">${words("name")}</textarea></label><label>Other private words<textarea name="private" rows="6">${words("private")}</textarea></label></div><button class="primary" type="submit">Save terms</button></form></article>
 <article><h3>Connect</h3><pre>MCP   ${esc(location.origin)}/mcp
Authorization: Bearer $SPIEGEL_TOKEN
CLI   SPIEGEL_URL=${esc(location.origin)} spiegel health
Tasklog SDK   createTasklogSdk({ db, host })
Tasklog RPC   createTasklogRemote({ binding, host })</pre></article>`;
      form("#prefs", async (v) => {
        const patch: Record<string, unknown> = { rerank_mode: v.rerank_mode };
        for (const k of flags)
          patch[k] = k === "consent_at" ? (v[k] ? Date.now() : null) : !!v[k];
        for (const k of limits) patch[k] = Number(v[k]);
        await api("settings", patch, "PATCH");
        await render();
      });
      form("#terms", async (v) => {
        const lines = (k: string) =>
          v[k]
            .split("\n")
            .map((t) => t.trim())
            .filter(Boolean);
        await api(
          "settings/terms",
          { names: lines("names"), private: lines("private") },
          "PUT",
        );
        await render();
      });
    }
  }
}
run(open);

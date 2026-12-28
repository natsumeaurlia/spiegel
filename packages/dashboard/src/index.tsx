import { render, type ComponentChildren, type FunctionComponent } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { network } from "./network";
import { Wiki, discard } from "./wiki";
import type {
  GraphView,
  MemoryView,
  ReviewQueue,
  SkillView,
  RecallResult,
  ReflectResult,
  MediaAssetView,
  Settings,
  Health,
  RevisionView,
  AdminApi,
  CommitView,
  ScopeModeView,
  UndoResult,
  UndoTarget,
  SessionView,
  SessionGetResult,
  SessionSearchResult,
  SessionTurnView,
} from "@natsumeaurlia/spiegel-core";
type Vertex = GraphView["nodes"][number];
type Auth = { mode: "setup" | "login" | "recover"; token?: string };
type Props = {
  scope: string;
  reload: () => void;
  markDirty?: (value: boolean) => void;
};
const logo = "/spiegel-mirror.svg";
const fmt = (n?: number | null) =>
  n == null ? "Open" : new Date(n).toLocaleString();
const suffix = (scope: string) =>
  scope ? "?scope=" + encodeURIComponent(scope) : "";
const list = (s: string, sep: string) =>
  s
    .split(sep)
    .map((t) => t.trim())
    .filter(Boolean);
let report: (s: string) => void = console.error;
const run = (fn: () => Promise<unknown>) => {
  void fn().catch((e) => report(e instanceof Error ? e.message : String(e)));
};
async function api<T>(
  path: string,
  body?: unknown,
  method = body ? "POST" : "GET",
): Promise<T> {
  // A form sets its own multipart boundary.
  const form = body instanceof FormData;
  const r = await fetch("/api/" + path, {
    method,
    headers: form
      ? { "X-Spiegel": "1" }
      : { "Content-Type": "application/json", "X-Spiegel": "1" },
    body: form ? body : body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    let message = "HTTP " + r.status;
    try {
      const err = (await r.json()) as { error?: { code?: string } };
      if (err.error?.code) message = err.error.code;
    } catch {
      // Non-JSON error body (e.g. proxy/edge HTML or empty response).
    }
    throw Error(message);
  }
  return r.json() as Promise<T>;
}
function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T>();
  useEffect(() => {
    let live = true;
    run(async () => {
      const v = await load();
      if (live) setData(v);
    });
    return () => (live = false);
  }, []);
  return data;
}
const Json = ({ v }: { v: unknown }) => <pre>{JSON.stringify(v, null, 2)}</pre>;
const Info = ({ title, v }: { title: string; v: unknown }) => (
  <details>
    <summary>{title}</summary>
    <Json v={v} />
  </details>
);
const Loading = () => <img class="loading" src={logo} alt="Loading" />;
const Empty = ({ title }: { title: string }) => (
  <div class="empty">
    <img alt="" width={64} src={logo} />
    <h3>{title}</h3>
  </div>
);
const Memory = ({ m }: { m: MemoryView }) => (
  <>
    <small>
      {m.kind} · v{m.version} · {m.status}
      {m.status === "approved" && m.privacy_state === "held"
        ? " · held, not searchable"
        : ""}
      {m.status === "approved" && m.authority === "observed"
        ? " · learned automatically"
        : ""}
    </small>
    <h3>{m.title || m.canonical_name || m.scope}</h3>
    <p class="body">{m.body}</p>
    <div class="tags">
      {m.tags.map((t) => (
        <span>{t}</span>
      ))}
    </div>
  </>
);
/** A locked memory stays in force whatever agents write; they only leave a note that disagrees. */
function Lock({ m }: { m: MemoryView }) {
  const [on, setOn] = useState(m.pinned);
  return (
    <button
      aria-pressed={on}
      onClick={() =>
        run(async () => {
          await api("memories/" + m.id, { pinned: !on }, "PATCH");
          setOn(!on);
        })
      }
    >
      {on ? "Unlock" : "Lock"}
    </button>
  );
}
const Details = ({ m }: { m: MemoryView }) => (
  <>
    <Memory m={m} />
    {m.status === "approved" && <Lock m={m} />}
    <dl>
      {Object.entries({
        Lifecycle: m.lifecycle,
        Scope: m.scope,
        Occurred: fmt(m.occurred_start),
        Mentioned: fmt(m.mentioned_at),
        Validity: fmt(m.valid_from) + " to " + fmt(m.valid_until),
        "Replaced by": m.superseded_by ?? "None",
      }).map(([k, v]) => (
        <>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </>
      ))}
    </dl>
    <Info title="Sources and versions" v={m.sources} />
  </>
);
/** Attached images. Caption and OCR text render as plain text; only stored bytes get a thumbnail. */
const Media = ({ list }: { list: MediaAssetView[] }) =>
  list.length ? (
    <div class="row">
      {list.map((a) => (
        <figure>
          {a.status === "synced" ? (
            <img
              src={"/api/media/" + a.id}
              alt={a.caption || "Attached image"}
              width={160}
              loading="lazy"
            />
          ) : (
            <small>Image not stored · {a.status}</small>
          )}
          {a.caption && <figcaption>{a.caption}</figcaption>}
          {a.ocr_text && <p class="body">{a.ocr_text}</p>}
        </figure>
      ))}
    </div>
  ) : null;
function Form(props: {
  label: string;
  submit: (v: Record<string, string>) => Promise<unknown>;
  children: ComponentChildren;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const v = Object.fromEntries(new FormData(e.currentTarget));
        setBusy(true);
        run(() =>
          props
            .submit(v as Record<string, string>)
            .finally(() => setBusy(false)),
        );
      }}
    >
      {props.children}
      <button class="primary" type="submit" disabled={busy}>
        {props.label}
      </button>
    </form>
  );
}
const Shell = (props: {
  nav?: ComponentChildren;
  account?: ComponentChildren;
  children: ComponentChildren;
}) => (
  <>
    <header>
      <h1>
        <img src={logo} alt="" width={38} height={38} />
        Spiegel
      </h1>
      <nav aria-label="Workspace">{props.nav}</nav>
      <div id="account">{props.account}</div>
    </header>
    <main>{props.children}</main>
  </>
);
function App() {
  const [view, setView] = useState<Auth | { scopes: GraphView["scopes"] }>();
  const [message, setMessage] = useState("");
  report = (s) => {
    setMessage(s);
    setTimeout(() => setMessage(""), 5000);
  };
  async function open() {
    if (!(await api<{ setup: boolean }>("status")).setup)
      return setView({ mode: "setup" });
    try {
      setView({ scopes: (await api<GraphView>("graph?limit=1")).scopes });
    } catch (e) {
      const signIn = ["UNAUTHORIZED", "RATE_LIMIT"];
      if (!(e instanceof Error && signIn.includes(e.message))) throw e;
      setView({ mode: "login" });
    }
  }
  useEffect(() => run(open), []);
  return (
    <>
      {!view ? (
        <Shell>
          <img class="loading" src={logo} alt="Opening workspace" />
        </Shell>
      ) : "scopes" in view ? (
        <Workspace
          scopes={view.scopes}
          signOut={() => setView({ mode: "login" })}
        />
      ) : (
        // A new key clears the typed token whenever the form changes purpose.
        <Login
          key={view.mode + (view.token ?? "")}
          {...view}
          go={setView}
          open={open}
        />
      )}
      <div id="message" role="alert" hidden={!message}>
        {message}
      </div>
    </>
  );
}
function Login(
  props: Auth & { go: (a: Auth) => void; open: () => Promise<void> },
) {
  const { mode, token, go } = props,
    ready = mode === "login";
  return (
    <Shell>
      <section class="welcome">
        <img width={62} src={logo} alt="" />
        <small>Private workspace</small>
        <h2>
          {ready
            ? "Open Spiegel"
            : mode === "setup"
              ? "Set up Spiegel"
              : "Recover access"}
        </h2>
        {token && (
          <>
            <p>Save this owner token now. It is shown once.</p>
            <pre>{token}</pre>
          </>
        )}
        <Form
          label={ready ? "Sign in" : "Create owner token"}
          submit={async (v) => {
            if (ready) {
              await api("session", { token: v.access });
              return props.open();
            }
            const path = mode === "setup" ? "setup" : "setup/recover";
            const r = await api<{ token: string }>(path, {
              setup_token: v.access,
            });
            go({ mode: "login", token: r.token });
          }}
        >
          <label>
            {ready ? "Access token" : "Setup token"}
            <input name="access" type="password" required autocomplete="off" />
          </label>
        </Form>
        {mode !== "setup" && (
          <button onClick={() => go({ mode: ready ? "recover" : "login" })}>
            {ready ? "Recover access" : "Back to sign in"}
          </button>
        )}
      </section>
    </Shell>
  );
}
const pages: Record<string, [string, FunctionComponent<Props>]> = {
  Mirror: ["Knowledge network", Mirror],
  Wiki: [
    navigator.language.startsWith("ja") ? "ノートと出典" : "Notes & sources",
    (props) => (
      <Wiki scope={props.scope} markDirty={props.markDirty} api={api} />
    ),
  ],
  Recall: ["Live recall", Recall],
  Sessions: ["Agent sessions", Sessions],
  Learned: ["Learned automatically", Learned],
  Review: ["Waiting for a person", Review],
  Dreaming: ["Nightly dreaming", Dreaming],
  Skills: ["Skills library", Skills],
  Health: ["Health & activity", Activity],
  Settings: ["Connections & privacy", Preferences],
};
function Workspace(props: {
  scopes: GraphView["scopes"];
  signOut: () => void;
}) {
  const [page, setPage] = useState("Mirror"),
    [scope, setScope] = useState(""),
    [ticket, setTicket] = useState(0);
  // Every visit or change loads the page afresh, as a new component.
  const reload = () => setTicket((t) => t + 1);
  const [head, View] = pages[page];
  const dirty = useRef(false);
  const leave = () => !dirty.current || discard();
  const active =
    page === "Wiki" && !scope
      ? (props.scopes.find((s) => s.key === "space")?.key ??
        props.scopes[0]?.key ??
        "space")
      : scope;
  return (
    <Shell
      nav={Object.keys(pages).map((p) => (
        <button
          aria-current={p === page ? "page" : "false"}
          onClick={() => {
            if (!leave()) return;
            setPage(p);
            reload();
          }}
        >
          {p}
        </button>
      ))}
      account={
        <button
          title="End this session"
          onClick={() =>
            run(async () => {
              if (!leave()) return;
              await api("session", undefined, "DELETE");
              props.signOut();
            })
          }
        >
          Sign out
        </button>
      }
    >
      <div class="bar">
        <div>
          <small>{page === "Mirror" ? "Memory explorer" : page}</small>
          <h2>{head}</h2>
        </div>
        {page !== "Settings" && page !== "Health" && (
          <label class="scope">
            Scope{" "}
            <select
              value={active}
              onChange={(e) => {
                if (!leave()) {
                  e.currentTarget.value = active;
                  return;
                }
                setScope(e.currentTarget.value);
                reload();
              }}
            >
              {page !== "Wiki" && <option value="">All scopes</option>}
              {props.scopes.map((s) => (
                <option value={s.key}>{s.label}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      <section id="content">
        <View
          key={ticket}
          scope={active}
          reload={reload}
          markDirty={(value) => {
            dirty.current = value;
          }}
        />
      </section>
    </Shell>
  );
}
const rasters = ["image/png", "image/jpeg", "image/webp", "image/gif"];
/** Scales an image down to 1024 px on its long edge as WebP, or JPEG where the browser cannot encode WebP. GIFs keep their frames, and any failure keeps the original. */
async function shrink(f: File): Promise<Blob> {
  if (f.type === "image/gif") return f;
  let img: ImageBitmap | undefined;
  try {
    img = await createImageBitmap(f);
    const k = 1024 / Math.max(img.width, img.height);
    if (k >= 1 && f.size <= 5242880) return f;
    const scale = Math.min(1, k);
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.width * scale));
    c.height = Math.max(1, Math.round(img.height * scale));
    const g = c.getContext("2d");
    if (!g) return f;
    g.drawImage(img, 0, 0, c.width, c.height);
    img.close();
    img = undefined;
    const encode = (type: string) =>
      new Promise<Blob | null>((r) => c.toBlob(r, type, 0.85));
    let out = await encode("image/webp");
    // A browser that cannot encode WebP returns PNG. JPEG has no transparency, so it gets a white backdrop.
    if (out?.type !== "image/webp") {
      g.globalCompositeOperation = "destination-over";
      g.fillStyle = "#fff";
      g.fillRect(0, 0, c.width, c.height);
      out = await encode("image/jpeg");
    }
    return out && rasters.includes(out.type) && out.size < f.size ? out : f;
  } catch {
    return f;
  } finally {
    img?.close();
  }
}
function Retain({ scope, reload }: Props) {
  const files = useRef<HTMLInputElement>(null);
  return (
    <article>
      <h3>Retain a memory</h3>
      <Form
        label="Retain"
        submit={async (v) => {
          const list = [...(files.current?.files ?? [])];
          if (list.length > 4 || list.some((f) => !rasters.includes(f.type)))
            throw Error("Attach up to four PNG, JPEG, WebP or GIF images");
          const images = await Promise.all(list.map(shrink));
          if (images.some((b) => b.size > 5242880))
            throw Error("Each image must be at most 5 MB after resizing");
          const input = {
            scope: v.scope,
            title: v.title || undefined,
            body: v.body,
          };
          if (!images.length) await api("retain", input);
          else {
            const form = new FormData();
            form.set("payload", JSON.stringify(input));
            // A fixed part name keeps local file names on this device.
            for (const b of images) form.append("image", b, "image");
            await api("retain/media", form);
          }
          reload();
        }}
      >
        <div class="row">
          <label>
            Scope
            <input name="scope" required defaultValue={scope || "space"} />
          </label>
          <label>
            Title
            <input name="title" maxLength={1024} />
          </label>
        </div>
        <label>
          Body
          <textarea name="body" rows={3} maxLength={20000} />
        </label>
        <label>
          Images
          <input ref={files} type="file" accept={rasters.join(",")} multiple />
        </label>
      </Form>
    </article>
  );
}
function Mirror({ scope, reload }: Props) {
  const graph = useLoad(() =>
    api<GraphView>("graph" + suffix(scope) + (scope ? "&" : "?") + "limit=400"),
  );
  const ref = useRef<HTMLCanvasElement>(null),
    [view, setView] = useState<ReturnType<typeof network>>(),
    [chosen, choose] = useState<Vertex>(),
    [shown, setShown] = useState<Record<string, boolean>>({}),
    [timeline, setTimeline] = useState(false);
  useEffect(() => {
    if (!graph?.nodes.length) return;
    const v = network(ref.current!, graph, choose);
    setView(v);
    return () => v.destroy();
  }, [graph]);
  if (!graph) return <Loading />;
  const { nodes, edges } = graph,
    select = (i: number) => view?.select(i);
  return (
    <>
      <div class="workspace">
        <article class="map">
          <div class="row controls">
            <select
              aria-label="Layout"
              onChange={(e) => {
                view?.layout(e.currentTarget.value);
                setTimeline(e.currentTarget.value === "Timeline");
              }}
            >
              <option>Constellation</option>
              <option>Clusters</option>
              <option>Timeline</option>
            </select>
            <select
              hidden={!timeline}
              aria-label="Date axis"
              onChange={(e) => view?.axis(e.currentTarget.value)}
            >
              <option value="mentioned_at">Mentioned</option>
              <option value="occurred_start">Occurred</option>
            </select>
            <div class="spacer" />
            <button aria-label="Zoom out" onClick={() => view?.zoom(1 / 1.2)}>
              −
            </button>
            <button aria-label="Zoom in" onClick={() => view?.zoom(1.2)}>
              +
            </button>
            <button onClick={() => view?.reset()}>Reset</button>
          </div>
          {nodes.length ? (
            <canvas
              ref={ref}
              tabIndex={0}
              aria-label="Knowledge network"
              aria-describedby="guide"
            />
          ) : (
            <>
              <Empty title="No memories yet" />
              <p>
                Use the form below, the CLI or the API to retain your first
                memory.
              </p>
            </>
          )}
          <div class="footer">
            <strong>
              {nodes.length} nodes · {edges.length} edges
              {graph.truncated ? " · Limited view" : ""}
            </strong>
            <div class="row filters">
              {[...new Set(edges.map((e) => e.relation))].map((r) => (
                <button
                  aria-pressed={shown[r] ?? true}
                  onClick={() => {
                    const on = view?.toggle(r);
                    if (on !== undefined) setShown((s) => ({ ...s, [r]: on }));
                  }}
                >
                  {r}
                </button>
              ))}
            </div>
          </div>
        </article>
        <aside>
          <small>Inspector</small>
          <div id="inspect" aria-live="polite">
            {chosen ? (
              <Picked
                key={chosen.id}
                v={chosen}
                graph={graph}
                select={select}
              />
            ) : (
              <>
                <h3>Explore memories</h3>
                <p>
                  Select a node to trace its sources, changes and connections.
                </p>
                <div class="legend">
                  {[...new Set(nodes.map((n) => n.type))].map((t) => (
                    <span class={t}>
                      {t} · {nodes.filter((n) => n.type === t).length}
                    </span>
                  ))}
                </div>
                <div class="list">
                  {nodes.map((n, i) => (
                    <button onClick={() => select(i)}>{n.label}</button>
                  ))}
                </div>
              </>
            )}
          </div>
        </aside>
      </div>
      <p id="guide">
        Drag or use arrows to rotate. Shift-drag to pan. Zoom with the wheel,
        pinch or + / −. Select with [ and ]. Reset with 0 and clear with Esc.
      </p>
      <Retain scope={scope} reload={reload} />
    </>
  );
}
function Picked(props: {
  v: Vertex;
  graph: GraphView;
  select: (i: number) => void;
}) {
  const { v, graph } = props,
    path = "memories/" + v.id.slice(1);
  const memory = useLoad(async () =>
    v.type === "memory"
      ? Promise.all([
          api<MemoryView>(path),
          api<RevisionView[]>(path + "/revisions"),
          api<MediaAssetView[]>(path + "/media"),
        ])
      : undefined,
  );
  return (
    <>
      <div id="selected">
        {memory ? (
          <>
            <Details m={memory[0]} />
            <Media list={memory[2]} />
            <Info title="Revision history" v={memory[1]} />
          </>
        ) : (
          <>
            <h3>{v.label}</h3>
            <p>
              {v.type} · {v.uses} uses
            </p>
          </>
        )}
      </div>
      <div class="list">
        {graph.edges
          .filter((e) => e.source === v.id || e.target === v.id)
          .map((e) => {
            const other = e.source === v.id ? e.target : e.source,
              i = graph.nodes.findIndex((n) => n.id === other);
            return (
              <button onClick={() => props.select(i)}>
                {e.relation} · {graph.nodes[i]?.label}
              </button>
            );
          })}
      </div>
    </>
  );
}
function Recall({ scope }: Props) {
  const [result, setResult] = useState<RecallResult | ReflectResult>();
  return (
    <>
      <article>
        <Form
          label="Run recall"
          submit={async (v) => {
            const tags = (k: string) => list(v[k], ",");
            const request = {
              query: v.query,
              referenceTime: v.ref ? new Date(v.ref).getTime() : undefined,
              timeZone: v.tz,
              scope: scope ? [scope] : undefined,
              filter: {
                all: tags("all"),
                none: tags("none"),
                any: v.any ? [tags("any")] : [],
                narrow_any: v.narrow_any
                  ? [{ tags: tags("narrow_any"), resolve: "fuzzy" }]
                  : [],
              },
              includeProfile: !!v.profile || undefined,
            };
            setResult(
              v.reflect
                ? await api<ReflectResult>("reflect", request)
                : await api<RecallResult>("recall", {
                    ...request,
                    focus: v.focus,
                    rerank: v.rerank || undefined,
                    fill: !!v.fill || undefined,
                    frame: v.exchange ? "exchange" : !!v.frame || undefined,
                    explain: true,
                  }),
            );
          }}
        >
          <label>
            Question
            <input name="query" required maxLength={1024} autofocus />
          </label>
          <div class="row">
            <label>
              Reference time
              <input type="datetime-local" name="ref" />
            </label>
            <label>
              Time zone
              <input
                name="tz"
                defaultValue={Intl.DateTimeFormat().resolvedOptions().timeZone}
              />
            </label>
            <label>
              Focus
              <select name="focus">
                <option>open</option>
                <option>named</option>
              </select>
            </label>
            <label>
              Rerank
              <select name="rerank">
                <option value="">saved setting</option>
                <option>auto</option>
                <option>off</option>
                <option>on</option>
              </select>
            </label>
            <label>
              <input type="checkbox" name="fill" /> Fill context
            </label>
            <label>
              <input type="checkbox" name="frame" /> Adjacent frames
            </label>
            <label>
              <input type="checkbox" name="exchange" /> Whole exchange
            </label>
            <label>
              <input type="checkbox" name="reflect" /> Reflect (2-step)
            </label>
            <label>
              <input type="checkbox" name="profile" /> Include profile
            </label>
          </div>
          <details>
            <summary>Tag filters</summary>
            <div class="row">
              {["all", "any", "none", "narrow_any"].map((k) => (
                <label>
                  {k}
                  <input name={k} placeholder="key:value, …" />
                </label>
              ))}
            </div>
          </details>
        </Form>
      </article>
      <div id="response" aria-live="polite">
        {result &&
          ("subqueries" in result ? (
            <Reflection r={result} />
          ) : (
            <Answer r={result} />
          ))}
      </div>
    </>
  );
}
function Reflection({ r }: { r: ReflectResult }) {
  return (
    <>
      <article>
        <small>
          reflect · {r.match_confidence}
          {r.degraded.reflect ? " · degraded" : ""}
        </small>
        <h3>
          {r.abstained
            ? "Abstained · " + r.abstained
            : r.memories.length + " matches"}
        </h3>
        {r.synthesis && <p class="body">{r.synthesis}</p>}
        <dl>
          <dt>Subqueries</dt>
          <dd>{r.subqueries.join(" · ") || "None"}</dd>
          <dt>Missing aspects</dt>
          <dd>{r.missing_aspects.join(" · ") || "None"}</dd>
        </dl>
        <Info title="Fallbacks" v={r.degraded} />
      </article>
      {r.memories.map((m) => (
        <article>
          <Memory m={m} />
          <strong>
            {m.evidence} · {m.score.toFixed(4)}
          </strong>
        </article>
      ))}
      {!!r.context?.length && (
        <>
          <h3>Context (ungrounded)</h3>
          {r.context.map((m) => (
            <article>
              <Memory m={m} />
            </article>
          ))}
        </>
      )}
    </>
  );
}
function Answer({ r }: { r: RecallResult }) {
  const x = r.explain!;
  return (
    <>
      <article>
        <small>
          {r.strategy} · {x.d1_round_trips} D1 round trips
        </small>
        <h3>
          {r.abstained
            ? "Abstained · " + r.abstained
            : r.memories.length + " matches · " + r.match_confidence}
        </h3>
        <Info title="Gate evidence" v={x.gate} />
        <Info title="Terms, tags and time" v={{ ...x.query, ...x.tags }} />
        <Info title="Graph paths" v={x.graph} />
        <Info
          title="Timing and fallbacks"
          v={{ timings: x.timings, degraded: r.degraded }}
        />
        <Info title="Candidate scores" v={x.results} />
      </article>
      {[...r.memories, ...r.open_questions].map((m) => {
        const y = x.results.find((z) => z.id === m.id);
        return (
          <article>
            <Memory m={m} />
            <strong>
              {y?.rule} · {m.evidence} · {m.score.toFixed(4)}
            </strong>
            <div class="row">
              {y?.legs.map((l) => (
                <span>
                  {l.leg} #{l.rank} · {l.norm.toFixed(3)}
                </span>
              ))}
            </div>
            {(m.frame?.before || m.frame?.after) && (
              <Info title="Adjacent frame" v={m.frame} />
            )}
            {m.exchange && <Info title="Exchange" v={m.exchange} />}
            <Info title="Fusion, reranking and excerpts" v={y} />
          </article>
        );
      })}
      {!!r.context?.length && (
        <>
          <h3>Context (ungrounded)</h3>
          {r.context.map((m) => (
            <article>
              <Memory m={m} />
              <strong>
                {m.evidence} · {m.score.toFixed(4)}
              </strong>
              {(m.frame?.before || m.frame?.after) && (
                <Info title="Adjacent frame" v={m.frame} />
              )}
              {m.exchange && <Info title="Exchange" v={m.exchange} />}
            </article>
          ))}
        </>
      )}
    </>
  );
}
type Ref = { sessionId: string; scope: string };
type Turnish = Pick<
  SessionTurnView,
  "seq" | "role" | "content" | "toolCalls" | "toolName" | "createdAt"
> & { toolOutput?: string };
const sessionPath = (s: Ref) => "sessions/" + encodeURIComponent(s.sessionId);
/** One turn as plain text. A tool turn's content is its output, which stays folded unless it is the match. */
function Turn({ t, hit }: { t: Turnish; hit?: boolean }) {
  const output = [t.role === "tool" ? t.content : "", t.toolOutput ?? ""]
    .filter(Boolean)
    .join("\n");
  return (
    <div>
      <small>
        #{t.seq} · {t.role}
        {t.toolName ? " · " + t.toolName : ""} · {fmt(t.createdAt)}
        {hit ? " · match" : ""}
      </small>
      {t.role !== "tool" && t.content && <p class="body">{t.content}</p>}
      {t.toolCalls.map((c) => (
        <pre>
          {c.name +
            " " +
            (typeof c.arguments === "string"
              ? c.arguments
              : JSON.stringify(c.arguments ?? {}))}
        </pre>
      ))}
      {output && (
        <details open={hit}>
          <summary>Tool output</summary>
          <pre>{output}</pre>
        </details>
      )}
    </div>
  );
}
function Sessions({ scope, reload }: Props) {
  const [items, setItems] = useState<SessionView[]>(),
    [next, setNext] = useState<string | null>(null),
    [chosen, choose] = useState<Ref>(),
    [busy, setBusy] = useState(false);
  const loading = useRef(false);
  const more = (cursor?: string) => {
    if (loading.current) return;
    loading.current = true;
    setBusy(true);
    run(() =>
      (async () => {
        const q = new URLSearchParams({ limit: "50" });
        if (scope) q.set("scope", scope);
        if (cursor) q.set("cursor", cursor);
        const r = await api<{
          items: SessionView[];
          nextCursor: string | null;
        }>("sessions?" + q);
        setItems((old) => {
          const base = cursor ? (old ?? []) : [];
          const seen = new Set(base.map((x) => x.id));
          return [
            ...base,
            ...r.items.filter((x) => {
              if (seen.has(x.id)) return false;
              seen.add(x.id);
              return true;
            }),
          ];
        });
        setNext(r.nextCursor);
      })().finally(() => {
        loading.current = false;
        setBusy(false);
      }),
    );
  };
  useEffect(() => more(), []);
  if (!items) return <Loading />;
  return (
    <>
      <SessionSearch scope={scope} open={choose} />
      {chosen && (
        <Trace
          key={chosen.scope + " " + chosen.sessionId}
          s={chosen}
          close={() => choose(undefined)}
        />
      )}
      {items.length ? (
        items.map((s) => (
          <article key={s.id}>
            <small>{s.scope}</small>
            <h3>
              <button onClick={() => choose(s)}>{s.sessionId}</button>
            </h3>
            {s.title && <p>{s.title}</p>}
            <div class="tags">
              <span>{s.documentEnabled ? "Learning" : "Search-only"}</span>
              <span>{s.chunking}</span>
              <span>
                seq {s.lastSeq} · flushed {s.flushedSeq}
              </span>
            </div>
            <div class="row">
              <small>Last active {fmt(s.lastActivityAt)}</small>
              <button
                disabled={!s.documentEnabled || s.flushedSeq >= s.lastSeq}
                onClick={() =>
                  run(async () => {
                    await api(sessionPath(s) + "/flush", { scope: [s.scope] });
                    reload();
                  })
                }
              >
                Flush
              </button>
            </div>
          </article>
        ))
      ) : (
        <Empty title="No sessions yet" />
      )}
      {next && (
        <button disabled={busy} onClick={() => more(next)}>
          More sessions
        </button>
      )}
    </>
  );
}
function Trace({ s, close }: { s: Ref; close: () => void }) {
  const [turns, setTurns] = useState<SessionTurnView[]>([]),
    [after, setAfter] = useState<number | null>(null),
    [busy, setBusy] = useState(false);
  const loading = useRef(false);
  // The row's own scope goes with every request, so an ID shared by two scopes opens the one chosen.
  const load = (from: number) => {
    if (loading.current) return;
    loading.current = true;
    setBusy(true);
    run(() =>
      (async () => {
        const q = new URLSearchParams({
          scope: s.scope,
          afterSeq: String(from),
          limit: "200",
        });
        const r = await api<SessionGetResult>(sessionPath(s) + "?" + q);
        setTurns((t) => {
          const seen = new Set(t.map((x) => x.seq));
          return [
            ...t,
            ...r.turns.filter((x) => {
              if (seen.has(x.seq)) return false;
              seen.add(x.seq);
              return true;
            }),
          ];
        });
        setAfter(r.nextAfterSeq);
      })().finally(() => {
        loading.current = false;
        setBusy(false);
      }),
    );
  };
  useEffect(() => load(0), []);
  return (
    <article>
      <div class="row">
        <small>{s.scope} · turn trace</small>
        <div class="spacer" />
        <button onClick={close}>Close</button>
      </div>
      <h3>{s.sessionId}</h3>
      {turns.map((t) => (
        <Turn key={t.seq} t={t} />
      ))}
      {after !== null && (
        <button disabled={busy} onClick={() => load(after)}>
          More turns
        </button>
      )}
    </article>
  );
}
function SessionSearch(props: { scope: string; open: (s: Ref) => void }) {
  const [query, setQuery] = useState(""),
    [role, setRole] = useState(""),
    [hits, setHits] = useState<SessionSearchResult["hits"] | null>(null);
  // Searches after a pause in typing and drops an answer that arrives after the next keystroke.
  useEffect(() => {
    setHits(null);
    if (!query.trim()) return;
    let live = true;
    const wait = setTimeout(() => {
      void (async () => {
        try {
          const r = await api<SessionSearchResult>("sessions/search", {
            query,
            role: role || undefined,
            scope: props.scope ? [props.scope] : undefined,
            contextTurns: 1,
          });
          if (live) setHits(r.hits);
        } catch (e) {
          if (live) {
            setHits(null);
            report(e instanceof Error ? e.message : String(e));
          }
        }
      })();
    }, 300);
    return () => {
      live = false;
      clearTimeout(wait);
    };
  }, [query, role, props.scope]);
  return (
    <article>
      <form role="search" onSubmit={(e) => e.preventDefault()}>
        <div class="row">
          <label>
            Search turns
            <input
              type="search"
              value={query}
              maxLength={1024}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
          </label>
          <label>
            Role
            <select
              value={role}
              onChange={(e) => setRole(e.currentTarget.value)}
            >
              <option value="">any</option>
              {["user", "assistant", "tool", "system", "developer"].map((r) => (
                <option>{r}</option>
              ))}
            </select>
          </label>
        </div>
      </form>
      {hits?.length === 0 && <p>No matching turns</p>}
      {hits?.map((h) => (
        <details key={`${h.scope}:${h.sessionId}:${h.seq}`} open>
          <summary>
            {h.sessionId} · {h.scope} · score {h.score.toFixed(2)}
          </summary>
          {[...h.context, h]
            .sort((a, b) => a.seq - b.seq)
            .map((t) => (
              <Turn key={t.seq} t={t} hit={t === h} />
            ))}
          <button onClick={() => props.open(h)}>Open session</button>
        </details>
      ))}
    </article>
  );
}
type Commits = { items: CommitView[]; next_cursor: string | null };
/** What applied without a person, the newest first. One click takes an entry, or everything from its run, back. */
function Learned({ scope, reload }: Props) {
  const [list, setList] = useState<Commits>();
  const load = (cursor = "") =>
    run(async () => {
      const query = new URLSearchParams({
        limit: "30",
        ...(scope && { scope }),
        ...(cursor && { cursor }),
      });
      const r = await api<Commits>("commits?" + query);
      setList((old) => ({
        ...r,
        items: [...((cursor && old?.items) || []), ...r.items],
      }));
    });
  useEffect(() => load(), []);
  if (!list) return <Loading />;
  const undo = (target: UndoTarget) =>
    run(async () => {
      while ((await api<UndoResult>("undo", target)).more);
      reload();
    });
  const names = (ids: number[]) => ids.map((id) => "m" + id).join(", ");
  return (
    <>
      {!list.items.length && <Empty title="Nothing learned yet" />}
      {list.items.map((x) => (
        <article key={x.id}>
          <small>
            c{x.id} · {x.kind ?? x.type} · {x.scope} · {x.actor} ·{" "}
            {fmt(x.created_at)}
          </small>
          <h3>{x.title}</h3>
          <p class="body">{x.excerpt}</p>
          {x.replaced.length > 0 && (
            <p>Hides {names(x.replaced)}. Undo puts it back in force.</p>
          )}
          {x.conflicts.length > 0 && (
            <p>
              Disagrees with {names(x.conflicts)}, which is locked and stays in
              force.
            </p>
          )}
          <div class="row">
            {x.open ? (
              <button onClick={() => undo({ commit: x.id })}>Undo</button>
            ) : (
              <span>
                {x.undone_at
                  ? "Undone by " + x.undone_by
                  : "Confirmed, changed or replaced since"}
              </span>
            )}
            {x.open && x.run && (
              <button onClick={() => undo({ run: x.run! })}>
                Undo everything from this run
              </button>
            )}
          </div>
        </article>
      ))}
      {list.next_cursor && (
        <button onClick={() => load(list.next_cursor!)}>Older</button>
      )}
    </>
  );
}
function Review({ scope, reload }: Props) {
  const queue = useLoad(() => api<ReviewQueue>("review" + suffix(scope)));
  if (!queue) return <Loading />;
  if (!queue.items.length) return <Empty title="Nothing is waiting" />;
  return (
    <>
      <p>
        These look private or like instructions, were saved as proposals, or
        belong to a scope that waits for a person. Everything else is already in
        force and listed under Learned.
      </p>
      {queue.items.map((r) => (
        <Item r={r} reload={reload} />
      ))}
    </>
  );
}
const checks: Record<string, string> = {
  privacy_hold: "I checked the personal data in this memory",
  injection: "I checked the instructions in this memory",
};
function Item({
  r,
  reload,
}: {
  r: ReviewQueue["items"][number];
  reload: () => void;
}) {
  // Read at click time, so a tick just before approving is never lost.
  const ticked = useRef<Record<string, boolean>>({}).current;
  const chosen = useRef<Record<number, boolean>>({}).current;
  const act = (action: string) =>
    run(async () => {
      if (r.type === "memory") {
        // Each warning is confirmed on its own; approval sends only the ticked boxes.
        const ok = (k: string) => action === "approve" && !!ticked[k];
        const chosenItems =
          action === "approve" && r.supersedes?.length
            ? r.supersedes.filter((s) => chosen[s.id])
            : undefined;
        const supersedes = chosenItems?.map((s) => s.id);
        const supersedesVersions = chosenItems?.length
          ? Object.fromEntries(
              chosenItems.map((s) => [String(s.id), s.version]),
            )
          : undefined;
        await api(
          "memories/" + r.memory.id,
          {
            action,
            expectedVersion: r.memory.version,
            confirmInjection: ok("injection"),
            confirmPrivacy: ok("privacy_hold"),
            ...(supersedes !== undefined ? { supersedes } : {}),
            ...(supersedesVersions !== undefined ? { supersedesVersions } : {}),
          },
          "PATCH",
        );
      } else
        await api(
          r.type === "edge"
            ? "edges/" + r.id + "/decision"
            : "proposals/" + r.proposal.id + "/decision",
          { action },
        );
      reload();
    });
  const actions =
    r.type === "memory"
      ? ["approve", "reject", "revoke"]
      : r.type === "edge"
        ? ["accept", "reject"]
        : ["accept", "dismiss"];
  return (
    <article>
      <small>{r.type}</small>
      {r.type === "memory" ? (
        <>
          <h3>{r.reasons.join(" · ")}</h3>
          <Memory m={r.memory} />
          {r.reasons.map(
            (k) =>
              checks[k] && (
                <label>
                  <input
                    type="checkbox"
                    onChange={(e) => (ticked[k] = e.currentTarget.checked)}
                  />{" "}
                  {checks[k]}
                </label>
              ),
          )}
          {r.supersedes && r.supersedes.length > 0 && (
            <fieldset>
              <legend>Memories this approval may close (none selected)</legend>
              {r.supersedes.map((s) => (
                <label key={s.id}>
                  <input
                    type="checkbox"
                    onChange={(e) => (chosen[s.id] = e.currentTarget.checked)}
                  />{" "}
                  #{s.id} · {s.kind} · {s.authority}
                  {s.pinned ? " · pinned" : ""} · {s.title || s.excerpt}
                  {(s.authority !== "observed" || s.pinned) && (
                    <strong>
                      {" "}
                      (Warning: replaces a confirmed or pinned memory)
                    </strong>
                  )}
                </label>
              ))}
            </fieldset>
          )}
        </>
      ) : r.type === "proposal" ? (
        <Json v={r.proposal} />
      ) : (
        <>
          <Memory m={r.from} />
          <strong>{r.relation}</strong>
          <Memory m={r.to} />
        </>
      )}
      <div class="row">
        {actions.map((a) => (
          <button onClick={() => act(a)}>{a}</button>
        ))}
      </div>
    </article>
  );
}
function Dreaming({ scope, reload }: Props) {
  const data = useLoad(() =>
    api<{ state: object; cards: MemoryView[] }>("dreaming" + suffix(scope)),
  );
  if (!data) return <Loading />;
  return (
    <>
      <article>
        <button
          onClick={() =>
            run(async () => {
              await api("dream", {});
              reload();
            })
          }
        >
          Run now
        </button>
        <Info title="Last run and progress" v={data.state} />
      </article>
      <h3>Project cards</h3>
      {data.cards.length ? (
        data.cards.map((m) => (
          <article>
            <Details m={m} />
          </article>
        ))
      ) : (
        <Empty title="No project cards" />
      )}
    </>
  );
}
function Skills({ scope, reload }: Props) {
  const skills = useLoad(() => api<SkillView[]>("skills" + suffix(scope)));
  if (!skills) return <Loading />;
  if (!skills.length) return <Empty title="No skills available" />;
  return (
    <>
      {skills.map((s) => (
        <Skill s={s} reload={reload} />
      ))}
    </>
  );
}
function Skill({ s, reload }: { s: SkillView; reload: () => void }) {
  const [done, setDone] = useState<string[]>([]);
  const decide = s.version?.state === "proposed";
  return (
    <article>
      <small>
        {s.status} · v{s.version?.version}
      </small>
      <h3>{s.title}</h3>
      <p>{s.version?.description}</p>
      <Info title="Instructions and sources" v={s.version} />
      <div class="row">
        {(decide
          ? ["approve", "reject"]
          : ["success", "failure", "partial"]
        ).map((a) => (
          <button
            disabled={done.includes(a)}
            onClick={() =>
              run(async () => {
                await api(
                  "skills/" + s.id + (decide ? "/decision" : "/report"),
                  {
                    version: s.version?.version,
                    [decide ? "action" : "outcome"]: a,
                  },
                );
                setDone((d) => [...d, a]);
                if (decide) reload();
              })
            }
          >
            {done.includes(a) ? "Recorded" : a}
          </button>
        ))}
      </div>
    </article>
  );
}
function Activity() {
  const data = useLoad(() =>
    Promise.all([
      api<Health>("health"),
      api<Awaited<ReturnType<AdminApi["stats"]>>>("stats"),
    ]),
  );
  if (!data) return <Loading />;
  const [health, stats] = data;
  return (
    <>
      <small>Last seven days</small>
      <div class="metrics">
        {Object.entries(health)
          .filter(([k]) => k.endsWith("_rate") || k.endsWith("_seconds"))
          .map(([k, n]) => (
            <article>
              {k.replaceAll("_", " ")}
              <h2>
                {n == null
                  ? "No data"
                  : k.endsWith("_rate")
                    ? (n * 100).toFixed(1) + "%"
                    : n.toFixed(1) + "s"}
              </h2>
            </article>
          ))}
      </div>
      <article>
        <h3>Anonymous activity</h3>
        <p>Counts only. Questions and identities are excluded.</p>
        <Info title="Daily totals" v={stats.days} />
        <Info title="Found and retained by leg" v={stats.legs} />
        <Info title="Most used" v={stats.top} />
      </article>
    </>
  );
}
const flags = [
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
function Preferences({ reload }: Props) {
  const data = useLoad(() =>
    Promise.all([
      api<{
        settings: Settings;
        bindings: Record<string, string>;
        last_cron: object;
      }>("settings"),
      api<{ term: string; kind: string }[]>("settings/terms"),
      api<{ modes: ScopeModeView[] }>("scopes"),
    ]),
  );
  if (!data) return <Loading />;
  const [{ settings: s, bindings, last_cron }, terms, { modes }] = data;
  const words = (kind: string) =>
    terms
      .filter((t) => t.kind === kind)
      .map((t) => t.term)
      .join("\n");
  return (
    <>
      <article>
        <h3>Bindings</h3>
        <div class="row">
          {Object.entries(bindings).map(([k, v]) => (
            <span>
              {k} · {v}
            </span>
          ))}
        </div>
        <Info title="Last scheduled runs" v={last_cron} />
        <p>
          Enable optional bindings using spiegel deploy --with
          vectorize,r2,agent-memory.
        </p>
      </article>
      <article>
        <h3>Data processing</h3>
        <Form
          label="Save settings"
          submit={async (v) => {
            const patch: Record<string, unknown> = {};
            for (const k of flags)
              if (!!v[k] !== !!s[k])
                patch[k] =
                  k === "consent_at" ? (v[k] ? Date.now() : null) : !!v[k];
            for (const k of limits)
              if (Number(v[k]) !== s[k]) patch[k] = Number(v[k]);
            if (v.rerank_mode !== s.rerank_mode)
              patch.rerank_mode = v.rerank_mode;
            if (
              !!v.auto_approve_agent_writes !== !!s.auto_approve_agent_writes
            ) {
              patch.auto_approve_agent_writes = !!v.auto_approve_agent_writes;
              patch.expected_auto_approve_agent_writes =
                !!s.auto_approve_agent_writes;
            }
            if (!Object.keys(patch).length) return;
            await api("settings", patch, "PATCH");
            reload();
          }}
        >
          <div class="row">
            {flags.map((k) => (
              <label>
                <input type="checkbox" name={k} defaultChecked={!!s[k]} />{" "}
                {k === "consent_at"
                  ? "Allow external processing and copies"
                  : k.replaceAll("_", " ")}
              </label>
            ))}
          </div>
          <p>Removing consent queues deletion of existing copies.</p>
          <div class="row">
            <label>
              <input
                type="checkbox"
                name="auto_approve_agent_writes"
                defaultChecked={!!s.auto_approve_agent_writes}
              />{" "}
              Apply what agents write at once
            </label>
          </div>
          <p>
            Rules, preferences, facts, names and skills from agents, sessions
            and nightly runs take effect without a click. Each one is listed
            under Learned, where one click takes it back. Text that looks
            private or like instructions still waits. Revoking a token only
            blocks future API calls; suspending a principal hides everything it
            wrote that no person confirmed. Turn this off to make every scope
            wait for a person.
          </p>
          <div class="row">
            {limits.map((k) => (
              <label>
                {k.replaceAll("_", " ")}
                <input type="number" min="0" name={k} defaultValue={s[k]} />
              </label>
            ))}
            <label>
              Rerank
              <select name="rerank_mode">
                {["auto", "on", "off"].map((k) => (
                  <option selected={s.rerank_mode === k}>{k}</option>
                ))}
              </select>
            </label>
          </div>
        </Form>
      </article>
      <article>
        <h3>Scopes that wait for a person</h3>
        <p>
          Turn this on only for a scope that an organization shares and wants to
          approve. Rules agents wrote there go out of sight until a person
          confirms them.
        </p>
        <div class="row">
          {modes.map(({ scope, review_mode: expected }) => (
            <label>
              <input
                type="checkbox"
                checked={expected === "approve"}
                onChange={(e) => {
                  const review_mode = e.currentTarget.checked
                    ? "approve"
                    : "auto";
                  run(async () => {
                    await api("scopes/mode", { scope, review_mode, expected });
                    reload();
                  });
                }}
              />{" "}
              {scope}
            </label>
          ))}
        </div>
      </article>
      <article>
        <h3>Private terms</h3>
        <Form
          label="Save terms"
          submit={async (v) => {
            await api(
              "settings/terms",
              { names: list(v.names, "\n"), private: list(v.private, "\n") },
              "PUT",
            );
            reload();
          }}
        >
          <p>
            One per line, up to 64 characters. New writes replace them with a
            placeholder.
          </p>
          <div class="row">
            <label>
              Member names
              <textarea name="names" rows={6} defaultValue={words("name")} />
            </label>
            <label>
              Other private words
              <textarea
                name="private"
                rows={6}
                defaultValue={words("private")}
              />
            </label>
          </div>
        </Form>
      </article>
      <article>
        <h3>Connect</h3>
        <pre>{`MCP   ${location.origin}/mcp
Authorization: Bearer $SPIEGEL_TOKEN
CLI   SPIEGEL_URL=${location.origin} spiegel health
Tasklog SDK   createTasklogSdk({ db, host })
Tasklog RPC   createTasklogRemote({ binding, host })`}</pre>
      </article>
    </>
  );
}
render(<App />, document.body);

-- ===== L4 制御 =====
CREATE TABLE IF NOT EXISTS sg_scope (            -- 「見える範囲」そのもの。非公開チャンネルも 1 つの scope
  id     INTEGER PRIMARY KEY,
  key    TEXT    NOT NULL UNIQUE,
  open   INTEGER NOT NULL DEFAULT 1 CHECK (open IN (0, 1)),
  strict INTEGER NOT NULL DEFAULT 3 CHECK (strict IN (2, 3)),  -- 承認済みの主張を閉じるのに要る権威
  review_mode TEXT NOT NULL DEFAULT 'auto' CHECK (review_mode IN ('auto', 'approve')), -- 既定は承認なし。approve は、組織の scope が明示して選ぶ
  ctl    INTEGER REFERENCES sg_commit (seq)                    -- 開けた・緩めたときのコミット
) STRICT;

CREATE TABLE IF NOT EXISTS sg_principal (
  id       INTEGER PRIMARY KEY,
  ref      TEXT    NOT NULL UNIQUE,
  ceil     INTEGER NOT NULL CHECK (ceil BETWEEN 0 AND 3),      -- 0 モデル 1 委任 2 ホスト証明 3 持ち主
  open     INTEGER NOT NULL DEFAULT 1 CHECK (open IN (0, 1)),  -- 本人が読み書きできるか
  authored INTEGER NOT NULL DEFAULT 1 CHECK (authored IN (0, 1)), -- 書いたものを読ませるか
  ctl      INTEGER REFERENCES sg_commit (seq)
) STRICT;

CREATE TABLE IF NOT EXISTS sg_grant (
  principal INTEGER NOT NULL REFERENCES sg_principal (id) ON DELETE CASCADE,
  scope     INTEGER NOT NULL REFERENCES sg_scope (id) ON DELETE CASCADE,
  can       INTEGER NOT NULL,                                  -- 1 読む 2 提案 4 証明 8 決定 16 管理
  PRIMARY KEY (principal, scope)
) WITHOUT ROWID, STRICT;

CREATE TABLE IF NOT EXISTS sg_token (
  hash      BLOB    PRIMARY KEY,
  principal INTEGER NOT NULL REFERENCES sg_principal (id) ON DELETE CASCADE,
  can       INTEGER NOT NULL,
  kinds     TEXT,                                -- 送ってよい出来事の種類（JSON）。NULL なら出来事は送れない
  until     INTEGER NOT NULL
) WITHOUT ROWID, STRICT;

CREATE TABLE IF NOT EXISTS sg_commit (           -- 取引時刻・監査・受領証を兼ねる追記専用の台帳
  seq   INTEGER PRIMARY KEY,
  at    INTEGER NOT NULL,
  actor INTEGER NOT NULL REFERENCES sg_principal (id),
  rank  INTEGER NOT NULL CHECK (rank BETWEEN 0 AND 3),
  label INTEGER NOT NULL CHECK (label BETWEEN 0 AND 4 AND rank <= label - (label >= 3)), -- 誰の言葉か: 0 external 1 agent 2 member 3 observed 4 attested
  op    TEXT    NOT NULL,
  run   INTEGER REFERENCES sg_run (id),          -- 自動処理の 1 回分。人の操作なら NULL
  idem  TEXT,
  fp    TEXT,                                    -- 要求の指紋。同じ idem で違えば 409
  out   TEXT,                                    -- 結果の id だけ。本文は入れない
  undoes     INTEGER REFERENCES sg_commit (seq), -- 取り消す・やり直す相手。undo の undo でも、いつも元の記帳を指す
  undoes_run INTEGER REFERENCES sg_run (id),     -- 相手が自動処理 1 回分のとき
  redo       INTEGER NOT NULL DEFAULT 0,         -- 0 取り消し 1 やり直し。必ず交互になる（sg_commit_undo）
  CHECK (undoes IS NULL OR undoes_run IS NULL),
  CHECK (redo = 0 OR undoes IS NOT NULL OR undoes_run IS NOT NULL),
  CHECK ((idem IS NULL) = (fp IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS sg_commit_undoes ON sg_commit (undoes) WHERE undoes IS NOT NULL;
CREATE INDEX IF NOT EXISTS sg_commit_undoes_run ON sg_commit (undoes_run) WHERE undoes_run IS NOT NULL;
CREATE VIEW IF NOT EXISTS sg_undone AS            -- いま取り消されている記帳と、取り消した記帳（by）。その記帳か、その自動処理への最後の操作が「取り消し」なら、ここに出る
SELECT c.seq, k.seq AS by, k.out FROM sg_commit c CROSS JOIN sg_commit k
ON k.seq IN ((SELECT max(u.seq) FROM sg_commit u WHERE u.undoes = c.seq), (SELECT max(u.seq) FROM sg_commit u WHERE u.undoes_run = c.run)) AND k.redo = 0;
CREATE UNIQUE INDEX IF NOT EXISTS sg_commit_idem ON sg_commit (actor, idem) WHERE idem IS NOT NULL;

CREATE TABLE IF NOT EXISTS sg_tomb (             -- 忘却の墓標。HMAC だけで本文は持たない
  scope INTEGER NOT NULL,                        -- 効くのは同じ scope の中だけ
  fp    TEXT    NOT NULL,
  tf    INTEGER NOT NULL REFERENCES sg_commit (seq),
  PRIMARY KEY (scope, fp)
) WITHOUT ROWID, STRICT;

CREATE TABLE IF NOT EXISTS sg_outbox (           -- セルの外の写し（R2・Vectorize）を消す仕事
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL,
  due INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS sg_state (            -- 進み具合・設定・当日の予算。キーごとに 1 行
  k TEXT PRIMARY KEY, v TEXT NOT NULL
) WITHOUT ROWID, STRICT;

CREATE TABLE IF NOT EXISTS sg_signal (           -- 利用の集計。アラームでまとめて足す
  kind INTEGER NOT NULL, ref INTEGER NOT NULL, day INTEGER NOT NULL,
  shown INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0,
  good INTEGER NOT NULL DEFAULT 0, bad INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, ref, day)
) WITHOUT ROWID, STRICT;

CREATE TABLE IF NOT EXISTS sg_shown (            -- 1 回の想起で渡したもの。本文は持たず、30 日で消す
  id     INTEGER PRIMARY KEY,
  who    INTEGER NOT NULL REFERENCES sg_principal (id),
  at     INTEGER NOT NULL,
  units  TEXT    NOT NULL,                       -- [[種類, id, 見せたか, 見せる確率], …]
  surface  TEXT    NOT NULL DEFAULT 'recall' CHECK (surface IN ('recall', 'brief', 'apply')),
  policy   INTEGER NOT NULL DEFAULT 0,           -- 並べ方の版。違う版の結果は混ぜない
  attempt  TEXT,                                 -- HMAC(作業の試行)。やり直しを 1 件に数える
  injected INTEGER CHECK (injected IN (0, 1)),   -- 実際に文脈へ入ったか。ハーネスが 1 回だけ報告する
  result TEXT,                                   -- 後から証明された成否
  by     INTEGER REFERENCES sg_commit (seq)      -- 成否を持ち込んだコミット
) STRICT;

-- ===== L1 不変の原文 =====
CREATE TABLE IF NOT EXISTS sg_source (           -- 会話・文書・メモ 1 つ。独立性（root）と公開範囲の単位
  id      INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 536870911), -- 2^29 未満。索引の番号が 2^53 に収まる
  ref     TEXT    NOT NULL,
  rev     INTEGER NOT NULL DEFAULT 1,
  scope   INTEGER NOT NULL REFERENCES sg_scope (id),
  author  INTEGER NOT NULL REFERENCES sg_principal (id),
  root    INTEGER NOT NULL,                      -- 自分の id、または元になった出典の id
  derived INTEGER NOT NULL DEFAULT 0 CHECK (derived IN (0, 1)), -- 1: 機械が作った写し。元と運命を共にする
  attest  INTEGER NOT NULL CHECK (attest BETWEEN 0 AND 3),
  label   INTEGER NOT NULL CHECK (label BETWEEN 0 AND 4 AND attest <= label - (label >= 3)),
  kind    TEXT    NOT NULL,
  open    INTEGER NOT NULL DEFAULT 1 CHECK (open IN (-1, 0, 1)), -- -1: 物理削除の途中。戻せない
  said_at INTEGER NOT NULL,
  tf      INTEGER NOT NULL REFERENCES sg_commit (seq),
  mark    INTEGER NOT NULL DEFAULT 0,            -- 抽出がどこまで済んだか
  fp      TEXT    NOT NULL,                      -- HMAC(ref)
  copy    TEXT,                                  -- HMAC(正規化した全文)。写しの検知
  ctl     INTEGER REFERENCES sg_commit (seq),
  blob    TEXT,                                  -- R2 へ移したときのキー
  title   TEXT,
  UNIQUE (scope, ref, rev),
  CHECK (derived = 0 OR root <> id)
) STRICT;
CREATE INDEX IF NOT EXISTS sg_source_copy ON sg_source (copy) WHERE copy IS NOT NULL;
CREATE INDEX IF NOT EXISTS sg_source_derived ON sg_source (root) WHERE derived = 1;

CREATE TABLE IF NOT EXISTS sg_text (             -- id = source << 20 | 連番。出典ごとに物理的に並ぶ
  id   INTEGER PRIMARY KEY,
  body TEXT    NOT NULL,
  ev   TEXT    NOT NULL DEFAULT '[]',            -- [[イベント番号, 話者, 時刻, body 内の位置], …]
  last INTEGER NOT NULL DEFAULT 0,
  cut  INTEGER NOT NULL DEFAULT 0                -- 黒塗りの回数
) STRICT;
CREATE VIRTUAL TABLE IF NOT EXISTS sg_text_fts USING fts5 (          -- rowid = text の id << 4 | 断片の番号（0〜15）
  acl, title, body, near, src, content = '', contentless_delete = 1, tokenize = "unicode61 remove_diacritics 0"
);

-- ===== L2 主張 =====
CREATE TABLE IF NOT EXISTS sg_entity (           -- 名前は持たない。名前も主張（pred = 'name'）
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT ''
) STRICT;

CREATE TABLE IF NOT EXISTS sg_slot (             -- 「何について 1 つの真実があるか」
  id     INTEGER PRIMARY KEY,
  key    TEXT    NOT NULL UNIQUE,                -- HMAC(scope|entity|pred|cond)。全部忘れても残る
  scope  INTEGER NOT NULL REFERENCES sg_scope (id),
  entity INTEGER REFERENCES sg_entity (id),
  pred   TEXT,
  cond   TEXT,                                   -- 条件（env=prod など）の正規形
  base   INTEGER REFERENCES sg_slot (id),        -- 例外の slot なら、元の slot
  many   INTEGER NOT NULL DEFAULT 0 CHECK (many IN (0, 1)),
  floor  INTEGER NOT NULL DEFAULT 0 CHECK (floor BETWEEN 0 AND 3), -- これまでに採用した最高の権威。下がらない
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)), -- 留め具。持ち主（rank 3）だけが掛け外しし、掛かっている間は持ち主しか動かせない
  gone   INTEGER NOT NULL DEFAULT 0              -- 忘れた・取り下げた決定が言われた時刻。これより古い発言では空席を埋められない
) STRICT;
CREATE INDEX IF NOT EXISTS sg_slot_entity ON sg_slot (entity) WHERE entity IS NOT NULL;
CREATE INDEX IF NOT EXISTS sg_slot_base ON sg_slot (base) WHERE base IS NOT NULL;

CREATE TABLE IF NOT EXISTS sg_claim (            -- 条項 1 つ。作ったら変えない
  id    INTEGER PRIMARY KEY,
  scope INTEGER NOT NULL REFERENCES sg_scope (id),
  slot  INTEGER REFERENCES sg_slot (id),         -- NULL: 分解できなかった条項
  kind  TEXT    NOT NULL,                        -- fact / pref / rule / name / event
  value TEXT    NOT NULL,
  text  TEXT    NOT NULL                         -- slot があれば slot と value から組み立てた文。無ければ逐語
) STRICT;
CREATE INDEX IF NOT EXISTS sg_claim_slot ON sg_claim (slot) WHERE slot IS NOT NULL;
CREATE INDEX IF NOT EXISTS sg_claim_rule ON sg_claim (scope, kind, slot) WHERE kind IN ('rule', 'pref'); -- brief は席の並びだけを索引から読む
CREATE INDEX IF NOT EXISTS sg_claim_name ON sg_claim (value) WHERE kind = 'name';
CREATE VIRTUAL TABLE IF NOT EXISTS sg_claim_fts USING fts5 (
  acl, head, body, content = '', contentless_delete = 1, tokenize = "unicode61 remove_diacritics 0"
);
CREATE VIRTUAL TABLE IF NOT EXISTS sg_claim_vocab USING fts5vocab (sg_claim_fts, 'row');

CREATE TABLE IF NOT EXISTS sg_span (             -- 主張が真とみなされる区間。二時制
  claim INTEGER NOT NULL REFERENCES sg_claim (id) ON DELETE CASCADE,
  tt    INTEGER NOT NULL DEFAULT 9000000000000000,
  tf    INTEGER NOT NULL REFERENCES sg_commit (seq),
  vf    INTEGER NOT NULL,
  vt    INTEGER NOT NULL DEFAULT 9000000000000000,
  state INTEGER NOT NULL CHECK (state IN (0, 1)), -- 0 提案 1 採用
  rank  INTEGER NOT NULL CHECK (rank BETWEEN 0 AND 3),
  by    INTEGER,                                  -- 閉じさせた主張
  auto_by INTEGER REFERENCES sg_principal (id),   -- 承認なしで入れた書き手。NULL なら地（人が決めた層）、あれば覆い
  CHECK (auto_by IS NULL OR state = 1),
  CHECK (vf < vt),
  CHECK (tf < tt),
  PRIMARY KEY (claim, tt)                         -- 開いた区間は主張ごとに 1 つだけ
) WITHOUT ROWID, STRICT;

CREATE TABLE IF NOT EXISTS sg_evidence (          -- 主張と原文の範囲
  claim  INTEGER NOT NULL REFERENCES sg_claim (id) ON DELETE CASCADE,
  text   INTEGER NOT NULL,
  a      INTEGER NOT NULL,
  b      INTEGER NOT NULL,
  said   INTEGER NOT NULL,                        -- その範囲が言われた時刻
  root   INTEGER NOT NULL,                        -- 独立性。同じ主張に既にある、より古い root へだけ付け替えられる
  attest INTEGER NOT NULL CHECK (attest BETWEEN 0 AND 3),
  stance INTEGER NOT NULL DEFAULT 1 CHECK (stance IN (-1, 0, 1)),
  CHECK (a < b),
  PRIMARY KEY (claim, text, a)
) WITHOUT ROWID, STRICT;
CREATE INDEX IF NOT EXISTS sg_evidence_text ON sg_evidence (text);

-- ===== L3 作業知識 =====
CREATE TABLE IF NOT EXISTS sg_artifact (          -- digest / card / skill / check / brief / profile
  id    INTEGER PRIMARY KEY,
  scope INTEGER NOT NULL REFERENCES sg_scope (id),
  kind  TEXT    NOT NULL,
  name  TEXT    NOT NULL,
  body  TEXT    NOT NULL,
  state INTEGER NOT NULL CHECK (state IN (0, 1, 2)), -- 0 提案 1 採用 2 引退
  rank  INTEGER NOT NULL CHECK (rank BETWEEN 0 AND 3),
  tf    INTEGER NOT NULL REFERENCES sg_commit (seq),
  auto_by INTEGER REFERENCES sg_principal (id),  -- 覆いの版なら、その書き手
  ended INTEGER REFERENCES sg_commit (seq),      -- 引退させた記帳
  meta  TEXT    NOT NULL DEFAULT '{}'            -- スキルの cue / params / premises / encoding / transfer。版ごとに不変
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS sg_artifact_live ON sg_artifact (scope, kind, name) WHERE state = 1 AND auto_by IS NULL;
CREATE INDEX IF NOT EXISTS sg_artifact_auto_live ON sg_artifact (scope, kind, name) WHERE state = 1 AND auto_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS sg_artifact_ended ON sg_artifact (ended) WHERE ended IS NOT NULL;

CREATE TABLE IF NOT EXISTS sg_dep (               -- 派生物が混ぜた主張。1 つでも欠けたら派生物ごと見えない
  artifact INTEGER NOT NULL REFERENCES sg_artifact (id) ON DELETE CASCADE,
  claim    INTEGER NOT NULL REFERENCES sg_claim (id) ON DELETE CASCADE,
  PRIMARY KEY (artifact, claim)
) WITHOUT ROWID, STRICT;
CREATE INDEX IF NOT EXISTS sg_dep_claim ON sg_dep (claim);

-- ===== 読み口（見え方の規則はここにしか書かない）=====
CREATE VIEW IF NOT EXISTS sg_open_source AS
SELECT o.id, o.scope, o.author, o.root, o.attest, o.label, o.kind, o.said_at, o.ref, o.rev, o.blob, o.title
FROM sg_source o
JOIN sg_scope g ON g.id = o.scope AND g.open = 1
JOIN sg_principal p ON p.id = o.author AND p.authored = 1
WHERE o.open = 1
  AND (o.derived = 0 OR EXISTS (
    SELECT 1 FROM sg_source r JOIN sg_principal q ON q.id = r.author AND q.authored = 1
    WHERE r.id = o.root AND r.open = 1 AND r.scope = o.scope));

CREATE VIEW IF NOT EXISTS sg_true AS              -- いま採用されている主張。t と読める scope は呼び出し側が足す
SELECT c.id, c.scope, c.slot, c.kind, c.value, c.text, s.vf, s.vt, min(s.rank, (  -- 強さは、いま開いている証拠を超えない
  SELECT max(e.attest) FROM sg_evidence e JOIN sg_open_source o ON o.id = e.text >> 20 WHERE e.claim = c.id AND e.stance = 1 AND o.scope = c.scope)) AS rank, s.tf,
  s.auto_by IS NOT NULL AS auto_applied, (SELECT k.actor FROM sg_commit k WHERE k.seq = c.id >> 12) AS by, c.id >> 12 AS commit_id -- 出どころ。覆いは必ず、主張を作った記帳で開く
FROM sg_claim c
JOIN sg_span s ON s.claim = c.id AND s.tt = 9000000000000000 AND s.state = 1
  AND (s.auto_by IS NULL OR EXISTS (SELECT 1 FROM sg_principal w WHERE w.id = s.auto_by AND w.authored = 1)) -- 止めた書き手の覆いは、根拠を調べる前に外す
WHERE EXISTS (
  SELECT 1 FROM sg_evidence e JOIN sg_open_source o ON o.id = e.text >> 20
  WHERE e.claim = c.id AND e.stance = 1 AND o.scope = c.scope AND e.attest > 0 AND (c.kind IN ('fact', 'event') OR o.label = 4 OR s.auto_by IS NOT NULL))
  AND (s.auto_by IS NULL OR EXISTS (              -- 覆いが見えるのは、席も元の席も留められておらず、scope が auto の間だけ
    SELECT 1 FROM sg_scope g LEFT JOIN sg_slot l ON l.id = c.slot LEFT JOIN sg_slot b ON b.id = l.base
    WHERE g.id = c.scope AND coalesce(l.locked, 0) = 0 AND coalesce(b.locked, 0) = 0 AND (g.review_mode = 'auto'
      OR (c.kind IN ('fact', 'event') AND l.base IS NULL AND s.rank >= min(coalesce(l.floor, 0), g.strict)))));   -- approve へ切り替えても、approve で採用できた事実は残す

CREATE VIEW IF NOT EXISTS sg_support AS           -- 独立した根拠の数。モデルの言い直しは数えない
SELECT e.claim, count(DISTINCT e.root) AS roots, count(DISTINCT o.author) AS people
FROM sg_evidence e JOIN sg_open_source o ON o.id = e.text >> 20
WHERE e.stance = 1 AND e.attest >= 2 GROUP BY e.claim;

CREATE VIEW IF NOT EXISTS sg_open_artifact AS
SELECT a.id, a.scope, a.kind, a.name, a.body, a.rank, a.tf, a.auto_by IS NOT NULL AS auto_applied, (SELECT k.actor FROM sg_commit k WHERE k.seq = a.tf) AS by, a.tf AS commit_id,
  (SELECT max(v.vf) FROM sg_dep d JOIN sg_true v ON v.id = d.claim WHERE d.artifact = a.id) AS vf,
  (SELECT min(v.vt) FROM sg_dep d JOIN sg_true v ON v.id = d.claim WHERE d.artifact = a.id) AS vt
FROM sg_artifact a JOIN sg_scope g ON g.id = a.scope AND g.open = 1
WHERE a.state = 1
  AND (a.auto_by IS NULL OR ((g.review_mode = 'auto' OR a.kind IN ('digest', 'card')) AND EXISTS (SELECT 1 FROM sg_principal w WHERE w.id = a.auto_by AND w.authored = 1)))
  AND EXISTS (SELECT 1 FROM sg_dep d WHERE d.artifact = a.id)
  AND NOT EXISTS (SELECT 1 FROM sg_dep d WHERE d.artifact = a.id
    AND NOT EXISTS (SELECT 1 FROM sg_true v WHERE v.id = d.claim));

-- ===== 不変条件（アプリの不具合でも破れない）=====
CREATE TRIGGER IF NOT EXISTS sg_commit_gate BEFORE INSERT ON sg_commit
WHEN NEW.seq <> (SELECT coalesce(max(seq), 0) + 1 FROM sg_commit)
  OR NEW.at < (SELECT coalesce(max(at), 0) FROM sg_commit WHERE seq = NEW.seq - 1)
  OR NOT EXISTS (SELECT 1 FROM sg_principal p WHERE p.id = NEW.actor AND p.open = 1 AND p.ceil >= NEW.rank AND (NEW.label <= 1 OR p.ceil >= 2)) -- Agent の記帳は agent の格まで
  OR (NEW.run IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sg_run r WHERE r.id = NEW.run AND r.state = 0 AND r.lease > NEW.at))
BEGIN SELECT RAISE(ABORT, 'commit refused'); END;
CREATE TRIGGER IF NOT EXISTS sg_commit_keep BEFORE UPDATE ON sg_commit
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS sg_commit_stay BEFORE DELETE ON sg_commit
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;

CREATE TRIGGER IF NOT EXISTS sg_source_add BEFORE INSERT ON sg_source BEGIN
  SELECT CASE
    WHEN NEW.tf <> (SELECT max(seq) FROM sg_commit) THEN RAISE(ABORT, 'source needs the current commit')
    WHEN NEW.attest > (SELECT rank FROM sg_commit WHERE seq = NEW.tf) OR NEW.label > (SELECT label FROM sg_commit WHERE seq = NEW.tf)
      THEN RAISE(ABORT, 'attest exceeds authority')
    WHEN EXISTS (SELECT 1 FROM sg_tomb t JOIN sg_commit k ON k.seq = t.tf WHERE t.scope = NEW.scope AND t.fp IN (NEW.fp, NEW.copy)
      AND k.rank >= (SELECT rank FROM sg_commit WHERE seq = NEW.tf)) THEN RAISE(ABORT, 'forgotten')   -- 忘れさせた人より強い人だけ、入れ直せる
    WHEN NEW.said_at > (SELECT at FROM sg_commit WHERE seq = NEW.tf) THEN RAISE(ABORT, 'said in the future')
    WHEN NEW.root <> NEW.id AND NOT EXISTS (SELECT 1 FROM sg_source r WHERE r.id = NEW.root AND r.root = r.id AND r.scope = NEW.scope)
      THEN RAISE(ABORT, 'root must be an origin')
    WHEN NEW.root = NEW.id AND EXISTS (SELECT 1 FROM sg_source r WHERE r.copy = NEW.copy AND r.scope = NEW.scope AND r.attest >= NEW.attest)
      THEN RAISE(ABORT, 'a copy is not a new root')                 -- 別の scope の写しは数えない（同じ文があることも漏らさない）
    WHEN NEW.root <> NEW.id AND NEW.said_at > (SELECT said_at FROM sg_source r WHERE r.id = NEW.root)
      THEN RAISE(ABORT, 'a copy is as old as its root')
  END;
END;
-- UPDATE OF に並べた列は、SET に書いただけで失敗する
CREATE TRIGGER IF NOT EXISTS sg_source_keep BEFORE UPDATE OF id, ref, rev, author, root, derived, attest, label, kind, fp, copy, said_at, tf ON sg_source
BEGIN SELECT RAISE(ABORT, 'origin is immutable'); END;
CREATE TRIGGER IF NOT EXISTS sg_source_dead BEFORE UPDATE OF open ON sg_source WHEN OLD.open = -1 AND NEW.open <> -1
BEGIN SELECT RAISE(ABORT, 'a forgotten source never returns'); END;

-- 閉じるのは自由、開ける・移す・権限を上げるのは、いまのコミットに記帳してから
CREATE TRIGGER IF NOT EXISTS sg_source_open BEFORE UPDATE ON sg_source
WHEN (NEW.open > OLD.open OR NEW.scope <> OLD.scope)
  AND NOT EXISTS (SELECT 1 FROM sg_commit c WHERE c.seq = NEW.ctl AND c.rank >= 2 AND c.seq = (SELECT max(seq) FROM sg_commit))
  AND NOT EXISTS (SELECT 1 FROM sg_commit k JOIN sg_commit x ON x.seq = OLD.ctl AND (k.undoes IN (x.seq, x.undoes) OR k.undoes_run IN (x.run, x.undoes_run)) -- 閉じた記帳を取り消す・やり直すとき
    WHERE k.seq = NEW.ctl AND NEW.scope = OLD.scope AND k.seq = (SELECT max(seq) FROM sg_commit))
BEGIN SELECT RAISE(ABORT, 'opening needs a ledger entry'); END;
CREATE TRIGGER IF NOT EXISTS sg_scope_open BEFORE UPDATE ON sg_scope
WHEN (NEW.open > OLD.open OR NEW.strict < OLD.strict OR NEW.key <> OLD.key)
  AND NOT EXISTS (SELECT 1 FROM sg_commit c WHERE c.seq = NEW.ctl AND c.rank = 3 AND c.seq = (SELECT max(seq) FROM sg_commit))
BEGIN SELECT RAISE(ABORT, 'opening needs a ledger entry'); END;
CREATE TRIGGER IF NOT EXISTS sg_principal_open BEFORE UPDATE ON sg_principal
WHEN (NEW.open > OLD.open OR NEW.authored > OLD.authored OR NEW.ceil > OLD.ceil OR NEW.ref <> OLD.ref)
  AND NOT EXISTS (SELECT 1 FROM sg_commit c WHERE c.seq = NEW.ctl AND c.rank = 3 AND c.seq = (SELECT max(seq) FROM sg_commit))
BEGIN SELECT RAISE(ABORT, 'opening needs a ledger entry'); END;
CREATE TRIGGER IF NOT EXISTS sg_principal_add BEFORE INSERT ON sg_principal
WHEN EXISTS (SELECT 1 FROM sg_principal) AND NEW.ceil > 0
  AND NOT EXISTS (SELECT 1 FROM sg_commit c WHERE c.seq = NEW.ctl AND c.rank = 3 AND c.seq = (SELECT max(seq) FROM sg_commit))
BEGIN SELECT RAISE(ABORT, 'opening needs a ledger entry'); END;

CREATE TRIGGER IF NOT EXISTS sg_text_add BEFORE INSERT ON sg_text
WHEN NOT EXISTS (SELECT 1 FROM sg_source o WHERE o.id = NEW.id >> 20 AND o.open = 1)
BEGIN SELECT RAISE(ABORT, 'source is closed'); END;
CREATE TRIGGER IF NOT EXISTS sg_text_keep BEFORE UPDATE ON sg_text
WHEN NEW.id <> OLD.id OR NEW.last < OLD.last
  OR (NEW.cut = OLD.cut AND substr(NEW.body, 1, length(OLD.body)) <> OLD.body)
  OR (NEW.cut <> OLD.cut AND (NEW.cut <> OLD.cut + 1 OR length(NEW.body) <> length(OLD.body)))
  OR NOT EXISTS (SELECT 1 FROM sg_source o WHERE o.id = OLD.id >> 20 AND o.open = 1)
BEGIN SELECT RAISE(ABORT, 'raw text is append-only'); END;

CREATE TRIGGER IF NOT EXISTS sg_slot_keep BEFORE UPDATE OF id, key, scope, base ON sg_slot
BEGIN SELECT RAISE(ABORT, 'slot identity is immutable'); END;
CREATE TRIGGER IF NOT EXISTS sg_slot_floor BEFORE UPDATE OF floor, gone ON sg_slot WHEN NEW.floor < OLD.floor OR NEW.gone < OLD.gone
BEGIN SELECT RAISE(ABORT, 'slot only hardens'); END;

CREATE TRIGGER IF NOT EXISTS sg_claim_add BEFORE INSERT ON sg_claim
WHEN NEW.slot IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sg_slot l WHERE l.id = NEW.slot AND l.scope = NEW.scope)
BEGIN SELECT RAISE(ABORT, 'claim and slot must share a scope'); END;
CREATE TRIGGER IF NOT EXISTS sg_claim_keep BEFORE UPDATE ON sg_claim
BEGIN SELECT RAISE(ABORT, 'claim is immutable'); END;

CREATE TRIGGER IF NOT EXISTS sg_evidence_add BEFORE INSERT ON sg_evidence
WHEN (NEW.attest > 0 AND NEW.said > (SELECT at FROM sg_commit ORDER BY seq DESC LIMIT 1))
  OR (NEW.attest BETWEEN 1 AND (SELECT min(l.floor, g.strict) - 1 FROM sg_claim c JOIN sg_slot l ON l.id = c.slot JOIN sg_scope g ON g.id = c.scope WHERE c.id = NEW.claim)  -- 根拠を失って見えない主張を、弱い声で灯し直させない
    AND EXISTS (SELECT 1 FROM sg_span s WHERE s.claim = NEW.claim AND s.tt = 9000000000000000 AND s.state = 1) AND NOT EXISTS (SELECT 1 FROM sg_true v WHERE v.id = NEW.claim))
  OR NOT EXISTS (
  SELECT 1 FROM sg_source o JOIN sg_claim c ON c.id = NEW.claim
  WHERE o.id = NEW.text >> 20 AND o.open = 1 AND o.scope = c.scope AND NEW.attest <= o.attest
    AND (NEW.root = o.root OR (NEW.root < o.root
      AND EXISTS (SELECT 1 FROM sg_evidence x WHERE x.claim = NEW.claim AND x.root = NEW.root))))
BEGIN SELECT RAISE(ABORT, 'evidence must share the scope of its claim'); END;
CREATE TRIGGER IF NOT EXISTS sg_evidence_keep BEFORE UPDATE OF claim, text, a, b, said, attest, stance ON sg_evidence
BEGIN SELECT RAISE(ABORT, 'evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS sg_evidence_root BEFORE UPDATE OF root ON sg_evidence
WHEN NEW.root > OLD.root OR NOT EXISTS (SELECT 1 FROM sg_evidence x WHERE x.claim = OLD.claim AND x.root = NEW.root)
BEGIN SELECT RAISE(ABORT, 'roots only merge into older ones'); END;

CREATE TRIGGER IF NOT EXISTS sg_span_add BEFORE INSERT ON sg_span BEGIN
  SELECT CASE
    WHEN NEW.tt <> 9000000000000000 OR NEW.by IS NOT NULL OR NEW.tf <> (SELECT max(seq) FROM sg_commit)
      THEN RAISE(ABORT, 'span needs the current commit')
    -- 縮めた残り: 同じコミットで閉じた区間の内側に限り、元の権威を引き継ぐ
    WHEN EXISTS (SELECT 1 FROM sg_span o WHERE o.claim = NEW.claim AND o.state = 1) AND NOT EXISTS (
      SELECT 1 FROM sg_span o WHERE o.claim = NEW.claim AND o.tt = NEW.tf AND o.state = 1
        AND NEW.state = 1 AND o.rank = NEW.rank AND o.auto_by IS NEW.auto_by AND o.vf <= NEW.vf AND NEW.vt <= o.vt)
      AND NOT EXISTS (                              -- 取り消し・やり直し: 同じ相手への記帳が閉じた区間だけ、閉じる前と同じ形で戻せる
      SELECT 1 FROM sg_span o JOIN sg_commit k ON k.seq = NEW.tf AND (k.label = 4 OR o.auto_by IS NOT NULL) JOIN sg_commit x ON x.seq = o.tt AND (k.undoes IN (x.seq, x.undoes) OR k.undoes_run IN (x.run, x.undoes_run))
      WHERE o.claim = NEW.claim AND NEW.state = 1 AND o.state = 1 AND o.rank = NEW.rank AND o.auto_by IS NEW.auto_by AND o.vf = NEW.vf AND o.vt = NEW.vt)
      THEN RAISE(ABORT, 'a truth never widens or returns')
  END;
  -- 新しく採用するときだけの検査（縮めた残りは、採用したときに済んでいる）
  SELECT CASE
    WHEN NEW.rank < 1 OR NEW.rank > (SELECT rank FROM sg_commit WHERE seq = NEW.tf)
      THEN RAISE(ABORT, 'rank exceeds authority')
    WHEN NEW.rank < (
      SELECT min(l.floor, g.strict) FROM sg_claim c JOIN sg_slot l ON l.id = c.slot JOIN sg_scope g ON g.id = c.scope
      WHERE c.id = NEW.claim)
      THEN RAISE(ABORT, 'slot was settled by a higher authority')
    WHEN (SELECT label FROM sg_commit WHERE seq = NEW.tf) < 4 AND (SELECT kind FROM sg_claim WHERE id = NEW.claim) NOT IN ('fact', 'event')
      THEN RAISE(ABORT, 'this voice cannot bind others')          -- 規則・好み・別名は attested だけ
    WHEN EXISTS (                                                   -- 例外には、元の規則と同じ強さが要る
      SELECT 1 FROM sg_claim c JOIN sg_slot l ON l.id = c.slot JOIN sg_slot b ON b.id = l.base JOIN sg_scope g ON g.id = c.scope
      WHERE c.id = NEW.claim AND (NEW.rank < min(b.floor, g.strict) OR ((SELECT label FROM sg_commit WHERE seq = NEW.tf) < 4
        AND EXISTS (SELECT 1 FROM sg_claim d WHERE d.slot = b.id AND d.kind NOT IN ('fact', 'event')))))
      THEN RAISE(ABORT, 'an exception needs the authority of its rule')
    WHEN EXISTS (SELECT 1 FROM sg_ask q WHERE q.claim = NEW.claim)
      AND NOT EXISTS (SELECT 1 FROM sg_ask q WHERE q.claim = NEW.claim AND q.state = 1 AND q.by = NEW.tf)
      THEN RAISE(ABORT, 'its proposal is not approved')
    WHEN NEW.rank = 2 AND NOT EXISTS (
      SELECT 1 FROM sg_evidence e WHERE e.claim = NEW.claim AND e.stance = 1 AND e.attest >= 2)
      THEN RAISE(ABORT, 'a model cannot vouch for itself')
    -- 以下、発言の時刻は attest > 0 の証拠だけで比べる（モデルの言い直しは、真実を新しくも強くもしない）
    -- 空席: 忘れた・取り下げた決定より古い発言では埋められない（証明された発言が 1 つもない採用もここで落ちる）
    WHEN NOT EXISTS (
      SELECT 1 FROM sg_claim c JOIN sg_evidence e ON e.claim = c.id AND e.stance = 1 AND e.attest > 0 LEFT JOIN sg_slot l ON l.id = c.slot
      WHERE c.id = NEW.claim AND e.said >= coalesce(l.gone, 0))
      THEN RAISE(ABORT, 'stale evidence cannot fill a vacancy')
    -- やめた値: やめさせた発言より古い発言では戻せない（古い文書の再取り込みで復活しない）
    WHEN EXISTS (
      SELECT 1 FROM sg_claim c JOIN sg_claim d ON d.slot = c.slot AND d.value = c.value AND d.id <> c.id
      JOIN sg_span o ON o.claim = d.id AND o.tt < 9000000000000000 AND o.state = 1 AND o.auto_by IS NULL AND o.vf < NEW.vt AND NEW.vf < o.vt
      JOIN sg_evidence x ON x.claim = o.by AND x.stance = 1 AND x.attest > 0
      WHERE c.id = NEW.claim AND x.said > (SELECT max(e.said) FROM sg_evidence e WHERE e.claim = c.id AND e.stance = 1 AND e.attest > 0))
      THEN RAISE(ABORT, 'stale evidence cannot revive a closed value')
  END WHERE NEW.state = 1 AND NEW.auto_by IS NULL AND NOT EXISTS (SELECT 1 FROM sg_span o WHERE o.claim = NEW.claim AND o.state = 1); -- 覆いの検査は sg_sheet_add
  SELECT RAISE(ABORT, 'two truths at one time') WHERE NEW.state = 1 AND NEW.auto_by IS NULL AND EXISTS (                             -- 重ならないのは地だけ。覆いは重ねる
    SELECT 1 FROM sg_claim c JOIN sg_slot l ON l.id = c.slot AND l.many = 0
    JOIN sg_claim d ON d.slot = c.slot AND d.id <> c.id
    JOIN sg_span s ON s.claim = d.id AND s.tt = 9000000000000000 AND s.state = 1 AND s.auto_by IS NULL
    WHERE c.id = NEW.claim AND s.vf < NEW.vt AND NEW.vf < s.vt);
END;
CREATE TRIGGER IF NOT EXISTS sg_span_floor AFTER INSERT ON sg_span WHEN NEW.state = 1 AND NEW.auto_by IS NULL BEGIN
  UPDATE sg_slot SET floor = NEW.rank
  WHERE id = (SELECT slot FROM sg_claim WHERE id = NEW.claim) AND floor < NEW.rank;
END;
CREATE TRIGGER IF NOT EXISTS sg_span_keep BEFORE UPDATE OF claim, tf, vf, vt, state, rank, auto_by ON sg_span
BEGIN SELECT RAISE(ABORT, 'a span can only be closed'); END;
CREATE TRIGGER IF NOT EXISTS sg_span_close BEFORE UPDATE OF tt, by ON sg_span BEGIN
  SELECT CASE
    WHEN OLD.tt <> 9000000000000000 OR NEW.tt <> (SELECT max(seq) FROM sg_commit)
      OR (OLD.auto_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sg_commit k WHERE k.seq = NEW.tt AND (k.label = 4 OR k.actor = OLD.auto_by))) -- 覆いを剥がせるのは、書いた本人と、確かめられた人だけ
      OR (OLD.state = 1 AND OLD.auto_by IS NULL AND (SELECT rank FROM sg_commit WHERE seq = NEW.tt) < (
        SELECT min(OLD.rank, g.strict) FROM sg_claim c JOIN sg_scope g ON g.id = c.scope WHERE c.id = OLD.claim))
      OR (OLD.state = 1 AND OLD.auto_by IS NULL AND (SELECT label FROM sg_commit WHERE seq = NEW.tt) < 4 AND (SELECT kind FROM sg_claim WHERE id = OLD.claim) NOT IN ('fact', 'event'))
      THEN RAISE(ABORT, 'span can only be closed by enough authority')
    WHEN OLD.state = 1 AND NEW.by IS NOT NULL
      AND coalesce((SELECT max(e.said) FROM sg_evidence e WHERE e.claim = NEW.by AND e.stance = 1 AND e.attest > 0), 0)
        < (SELECT max(e.said) FROM sg_evidence e WHERE e.claim = OLD.claim AND e.stance = 1 AND e.attest > 0)
      THEN RAISE(ABORT, 'an older statement cannot close a newer truth')
  END;
END;
CREATE TRIGGER IF NOT EXISTS sg_span_void AFTER UPDATE OF tt ON sg_span WHEN NEW.state = 1 AND NEW.auto_by IS NULL AND NEW.by IS NULL BEGIN  -- 後継のない取り下げ
  UPDATE sg_slot SET gone = max(gone, (SELECT at FROM sg_commit WHERE seq = NEW.tt)) WHERE id = (SELECT slot FROM sg_claim WHERE id = NEW.claim);
END;
CREATE TRIGGER IF NOT EXISTS sg_span_stay BEFORE DELETE ON sg_span WHEN EXISTS (SELECT 1 FROM sg_claim c WHERE c.id = OLD.claim)
BEGIN SELECT RAISE(ABORT, 'history leaves only with its claim'); END;

CREATE TRIGGER IF NOT EXISTS sg_artifact_add BEFORE INSERT ON sg_artifact
WHEN NEW.tf <> (SELECT max(seq) FROM sg_commit)
  OR (NEW.state = 1 AND NOT NEW.rank BETWEEN 1 AND (SELECT rank FROM sg_commit WHERE seq = NEW.tf))
  OR (NEW.state = 1 AND NEW.auto_by IS NULL AND NEW.kind NOT IN ('digest', 'card') AND (SELECT label FROM sg_commit WHERE seq = NEW.tf) < 4)
BEGIN SELECT RAISE(ABORT, 'artifact exceeds authority'); END;
CREATE TRIGGER IF NOT EXISTS sg_artifact_keep BEFORE UPDATE OF id, scope, kind, name, body, auto_by, rank, tf, meta ON sg_artifact
BEGIN SELECT RAISE(ABORT, 'artifact versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS sg_artifact_end BEFORE UPDATE OF state ON sg_artifact WHEN NEW.state <> 2   -- 提案の採用は、新しい行を作る
  AND NOT (OLD.state = 2 AND NEW.state = 1 AND EXISTS (           -- 引退させた記帳を取り消す・やり直すときだけ、同じ版が戻る
    SELECT 1 FROM sg_commit k JOIN sg_commit x ON x.seq = OLD.ended AND (k.undoes IN (x.seq, x.undoes) OR k.undoes_run IN (x.run, x.undoes_run))
    WHERE k.seq = (SELECT max(seq) FROM sg_commit) AND (k.label = 4 OR OLD.auto_by IS NOT NULL)) AND NOT EXISTS (
      SELECT 1 FROM sg_undone u WHERE u.seq = OLD.tf AND NOT EXISTS (SELECT 1 FROM json_each(u.out, '$.left') e WHERE e.value = OLD.id)))
BEGIN SELECT RAISE(ABORT, 'artifact can only retire'); END;
CREATE TRIGGER IF NOT EXISTS sg_shown_keep BEFORE UPDATE OF id, who, at, units, surface, policy, attempt ON sg_shown
BEGIN SELECT RAISE(ABORT, 'what was shown is immutable'); END;
CREATE TRIGGER IF NOT EXISTS sg_shown_result BEFORE UPDATE OF result, by ON sg_shown
WHEN NEW.result IS NULL                                                         -- 付けるのは観測した仕組み。直せるのは、attested の別の記帳だけ
  OR NOT EXISTS (SELECT 1 FROM sg_commit c WHERE c.seq = NEW.by AND c.label >= iif(OLD.result IS NULL, 3, 4) AND c.seq IS NOT OLD.by AND c.seq = (SELECT max(seq) FROM sg_commit))
BEGIN SELECT RAISE(ABORT, 'a result is attested once'); END;

-- ===== 忘却の連鎖（DELETE FROM sg_source 1 文で全部消える）=====
CREATE TRIGGER IF NOT EXISTS sg_source_gone AFTER DELETE ON sg_source BEGIN
  DELETE FROM sg_evidence WHERE text BETWEEN OLD.id << 20 AND (OLD.id << 20) + 1048575;
  DELETE FROM sg_text_fts WHERE rowid BETWEEN OLD.id << 24 AND (OLD.id << 24) + 16777215;
  DELETE FROM sg_text WHERE id BETWEEN OLD.id << 20 AND (OLD.id << 20) + 1048575;
  INSERT INTO sg_outbox (kind, target) SELECT 'r2', OLD.blob WHERE OLD.blob IS NOT NULL;
  INSERT INTO sg_outbox (kind, target) SELECT 'vec', 's' || OLD.id WHERE EXISTS (SELECT 1 FROM sg_vec);
END;
CREATE TRIGGER IF NOT EXISTS sg_text_cut AFTER UPDATE OF cut ON sg_text WHEN NEW.cut <> OLD.cut BEGIN
  DELETE FROM sg_text_fts WHERE rowid BETWEEN OLD.id << 4 AND (OLD.id << 4) + 15;   -- エンジンが黒塗り後の本文で入れ直す
  INSERT INTO sg_outbox (kind, target) SELECT 'vec', 't' || OLD.id WHERE EXISTS (SELECT 1 FROM sg_vec);
  DELETE FROM sg_evidence WHERE text = OLD.id AND substr(NEW.body, a + 1, b - a) <> substr(OLD.body, a + 1, b - a);
END;
CREATE TRIGGER IF NOT EXISTS sg_evidence_gone AFTER DELETE ON sg_evidence WHEN OLD.stance = 1 BEGIN
  UPDATE sg_slot SET gone = OLD.said WHERE id = (SELECT slot FROM sg_claim WHERE id = OLD.claim) AND gone < OLD.said AND OLD.attest > 0
    AND EXISTS (SELECT 1 FROM sg_span s WHERE s.claim = OLD.claim AND s.state = 1 AND s.auto_by IS NULL);
  DELETE FROM sg_claim WHERE id = OLD.claim AND NOT EXISTS (        -- 覆いは、保証した証拠が 1 つでも残れば残す
    SELECT 1 FROM sg_span s JOIN sg_evidence e ON e.claim = s.claim AND e.stance = 1 AND e.attest > 0 WHERE s.claim = OLD.claim AND s.auto_by IS NOT NULL) AND NOT EXISTS (        -- 採用した主張は、保証した証拠と一緒に消える。モデルの言い直しだけでは残らない
    SELECT 1 FROM sg_evidence e JOIN sg_source o ON o.id = e.text >> 20 JOIN sg_claim c ON c.id = e.claim WHERE e.claim = OLD.claim AND e.stance = 1
      AND ((e.attest > 0 AND (c.kind IN ('fact', 'event') OR o.label = 4)) OR NOT EXISTS (SELECT 1 FROM sg_span s WHERE s.claim = OLD.claim AND s.state = 1)));
END;
CREATE TRIGGER IF NOT EXISTS sg_claim_gone BEFORE DELETE ON sg_claim BEGIN
  DELETE FROM sg_artifact WHERE id IN (SELECT artifact FROM sg_dep WHERE claim = OLD.id);
  UPDATE sg_slot SET gone = max(gone, coalesce((SELECT max(e.said) FROM sg_evidence e WHERE e.claim = OLD.id AND e.stance = 1 AND e.attest > 0), 0))
  WHERE id = OLD.slot AND EXISTS (SELECT 1 FROM sg_span s WHERE s.claim = OLD.id AND s.state = 1 AND s.auto_by IS NULL);      -- 一緒に消える証拠の時刻も、空席に残す
  DELETE FROM sg_claim_fts WHERE rowid = OLD.id;
  INSERT INTO sg_outbox (kind, target) SELECT 'vec', 'c' || OLD.id WHERE EXISTS (SELECT 1 FROM sg_vec);
  DELETE FROM sg_signal WHERE kind = 1 AND ref = OLD.id;
  UPDATE sg_slot SET entity = NULL, pred = NULL, cond = NULL
  WHERE id = OLD.slot AND NOT EXISTS (SELECT 1 FROM sg_claim c WHERE c.slot = OLD.slot AND c.id <> OLD.id);
END;
-- 追加の表（5 つ）
CREATE TABLE IF NOT EXISTS sg_run (              -- 自動処理 1 回分。巻き戻しの単位
  id    INTEGER PRIMARY KEY,
  scope INTEGER NOT NULL REFERENCES sg_scope (id),
  kind  TEXT    NOT NULL,                        -- extract / consolidate / import / index-git
  base  INTEGER NOT NULL REFERENCES sg_commit (seq), -- どこまで読んで考えたか
  spec  TEXT    NOT NULL,                        -- 入力の hash・モデル・方針の版（JSON）。本文は入れない
  lease INTEGER NOT NULL DEFAULT 0,              -- この時刻を過ぎたら、もう書けない
  used  INTEGER NOT NULL DEFAULT 0,              -- モデルの呼び出し数
  bound INTEGER NOT NULL DEFAULT 0 CHECK (bound BETWEEN 0 AND 10), -- この回が承認なしで入れた、人を縛る主張の数。11 個目は入らない
  state INTEGER NOT NULL DEFAULT 0 CHECK (state IN (0, 1, 2, 3)) -- 0 実行中 1 完了 2 中止 3 巻き戻し済み
) STRICT;
CREATE INDEX IF NOT EXISTS sg_commit_run ON sg_commit (run) WHERE run IS NOT NULL;

CREATE TABLE IF NOT EXISTS sg_ask (              -- 確認待ちの変更。「どの版の何を、どう変えるか」
  id    INTEGER PRIMARY KEY,
  scope INTEGER NOT NULL REFERENCES sg_scope (id),
  claim INTEGER REFERENCES sg_claim (id) ON DELETE CASCADE, -- 新しい主張。取り下げの提案なら NULL
  over  INTEGER REFERENCES sg_claim (id) ON DELETE CASCADE, -- 置き換える・取り下げる主張。追加だけなら NULL
  seen  INTEGER,                                 -- 提案した側が読んだ、相手の開いた区間の tf
  tf    INTEGER NOT NULL REFERENCES sg_commit (seq),
  until INTEGER NOT NULL,                        -- 14 日。過ぎたら state = 3
  state INTEGER NOT NULL DEFAULT 0 CHECK (state IN (0, 1, 2, 3)), -- 0 待ち 1 承認 2 却下 3 古い
  by    INTEGER REFERENCES sg_commit (seq),
  CHECK (claim IS NOT NULL OR over IS NOT NULL),
  CHECK ((over IS NULL) = (seen IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS sg_ask_open ON sg_ask (scope, id) WHERE state = 0;
CREATE INDEX IF NOT EXISTS sg_ask_claim ON sg_ask (claim) WHERE claim IS NOT NULL;
CREATE INDEX IF NOT EXISTS sg_ask_over ON sg_ask (over) WHERE over IS NOT NULL;

CREATE TABLE IF NOT EXISTS sg_cue (              -- 学びの合図（訂正・同じ誤り・欠け）。1 つの起源は 1 票
  id     INTEGER PRIMARY KEY,
  scope  INTEGER NOT NULL REFERENCES sg_scope (id),
  topic  TEXT    NOT NULL,                       -- 何についてか（HMAC）
  kind   TEXT    NOT NULL CHECK (kind IN ('override', 'repeat_error', 'gap', 'useful_steps', 'conflict', 'violation', 'stale')),
  source INTEGER NOT NULL REFERENCES sg_source (id) ON DELETE CASCADE,
  root   INTEGER NOT NULL,                       -- 出典の root。写しや翻訳は票にならない
  a      INTEGER, b INTEGER,                     -- 引用の範囲。本文は写さない
  label  INTEGER NOT NULL CHECK (label BETWEEN 0 AND 4),
  claim  INTEGER REFERENCES sg_claim (id) ON DELETE CASCADE,
  shown  INTEGER,                                -- どの露出の後か
  tf     INTEGER NOT NULL REFERENCES sg_commit (seq),
  UNIQUE (scope, topic, kind, root)
) STRICT;
CREATE INDEX IF NOT EXISTS sg_cue_source ON sg_cue (source);
CREATE INDEX IF NOT EXISTS sg_cue_claim ON sg_cue (claim) WHERE claim IS NOT NULL;

CREATE TABLE IF NOT EXISTS sg_effect (           -- 任意枠で測った効き目。確定した結果からいつでも計算し直せる
  kind INTEGER NOT NULL, ref INTEGER NOT NULL, policy INTEGER NOT NULL,
  n INTEGER NOT NULL, sum REAL NOT NULL, up REAL NOT NULL, down REAL NOT NULL, -- log W⁺ / log W⁻
  thru INTEGER NOT NULL,                         -- どの露出まで数えたか
  PRIMARY KEY (kind, ref, policy)
) WITHOUT ROWID, STRICT;

CREATE TABLE IF NOT EXISTS sg_vec (              -- ベクトルのかたまり。1 行に最大 1,024 本
  id    INTEGER PRIMARY KEY,
  model TEXT    NOT NULL,                        -- モデル・次元・量子化の版。違う版は比べない
  n     INTEGER NOT NULL CHECK (n BETWEEN 1 AND 1024),
  ids   BLOB    NOT NULL,                        -- 8 バイト × n
  vec   BLOB    NOT NULL                         -- int8 × 次元 × n
) STRICT;

CREATE TRIGGER IF NOT EXISTS sg_run_keep BEFORE UPDATE OF id, scope, kind, base, spec ON sg_run
BEGIN SELECT RAISE(ABORT, 'a run is immutable'); END;
CREATE TRIGGER IF NOT EXISTS sg_run_end BEFORE UPDATE OF state ON sg_run
WHEN NOT (OLD.state = 0 AND NEW.state IN (1, 2)) AND NOT (OLD.state IN (1, 2) AND NEW.state = 3)
BEGIN SELECT RAISE(ABORT, 'a run only moves forward'); END;

CREATE TRIGGER IF NOT EXISTS sg_ask_add BEFORE INSERT ON sg_ask
WHEN NEW.state <> 0 OR NEW.tf <> (SELECT max(seq) FROM sg_commit)
  OR EXISTS (SELECT 1 FROM sg_claim c WHERE c.id IN (NEW.claim, NEW.over) AND c.scope <> NEW.scope)
BEGIN SELECT RAISE(ABORT, 'a proposal needs the current commit'); END;
CREATE TRIGGER IF NOT EXISTS sg_ask_keep BEFORE UPDATE OF id, scope, claim, over, seen, tf, until ON sg_ask
BEGIN SELECT RAISE(ABORT, 'a proposal is immutable'); END;
CREATE TRIGGER IF NOT EXISTS sg_ask_end BEFORE UPDATE OF state, by ON sg_ask    -- 承認の取引では、区間を閉じる前にこの 1 文を流す
WHEN OLD.state <> 0 OR NOT EXISTS (
    SELECT 1 FROM sg_commit c WHERE c.seq = NEW.by AND c.seq = (SELECT max(seq) FROM sg_commit) AND (NEW.state = 3 OR c.label = 4))
  OR (NEW.state = 1 AND OLD.over IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM sg_span s WHERE s.claim = OLD.over AND s.tt = 9000000000000000 AND s.state = 1 AND s.tf = OLD.seen))
BEGIN SELECT RAISE(ABORT, 'a stale proposal cannot be decided'); END;

CREATE TRIGGER IF NOT EXISTS sg_cue_add BEFORE INSERT ON sg_cue
WHEN NEW.tf <> (SELECT max(seq) FROM sg_commit) OR NOT EXISTS (
  SELECT 1 FROM sg_source o WHERE o.id = NEW.source AND o.open = 1 AND o.scope = NEW.scope AND o.root = NEW.root AND NEW.label <= o.label)
BEGIN SELECT RAISE(ABORT, 'a cue cannot outrank its source'); END;
CREATE TRIGGER IF NOT EXISTS sg_cue_keep BEFORE UPDATE ON sg_cue
BEGIN SELECT RAISE(ABORT, 'a cue is immutable'); END;

CREATE TRIGGER IF NOT EXISTS sg_shown_sent BEFORE UPDATE OF injected ON sg_shown WHEN OLD.injected IS NOT NULL OR NEW.injected IS NULL
BEGIN SELECT RAISE(ABORT, 'delivery is reported once'); END;

CREATE TRIGGER IF NOT EXISTS sg_tomb_keep BEFORE UPDATE ON sg_tomb                -- 強い人が忘れ直したときだけ、強くなる
WHEN NEW.scope <> OLD.scope OR NEW.fp <> OLD.fp OR (SELECT rank FROM sg_commit WHERE seq = NEW.tf) <= (SELECT rank FROM sg_commit WHERE seq = OLD.tf)
BEGIN SELECT RAISE(ABORT, 'a tombstone stays'); END;
CREATE TRIGGER IF NOT EXISTS sg_tomb_stay BEFORE DELETE ON sg_tomb
BEGIN SELECT RAISE(ABORT, 'a tombstone stays'); END;

CREATE TRIGGER IF NOT EXISTS sg_slot_add BEFORE INSERT ON sg_slot BEGIN
  SELECT CASE
    WHEN NEW.floor <> 0 OR NEW.gone <> 0 THEN RAISE(ABORT, 'a slot starts empty')
    WHEN NEW.many = 1 AND (SELECT label FROM sg_commit ORDER BY seq DESC LIMIT 1) < 4 THEN RAISE(ABORT, 'only an owner makes a slot hold many')
    WHEN NEW.base IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sg_slot b WHERE b.id = NEW.base AND b.scope = NEW.scope AND b.base IS NULL)
      THEN RAISE(ABORT, 'an exception shares the scope of its rule')
  END;
END;
CREATE TRIGGER IF NOT EXISTS sg_slot_many BEFORE UPDATE OF many ON sg_slot        -- 1 値へ戻すのは、重なる値を閉じてから
WHEN NEW.many <> OLD.many AND ((SELECT label FROM sg_commit ORDER BY seq DESC LIMIT 1) < 4 OR (NEW.many = 0 AND EXISTS (
  SELECT 1 FROM sg_claim c JOIN sg_span s ON s.claim = c.id AND s.tt = 9000000000000000 AND s.state = 1
  JOIN sg_claim d ON d.slot = c.slot AND d.id > c.id JOIN sg_span t ON t.claim = d.id AND t.tt = 9000000000000000 AND t.state = 1 AND s.vf < t.vt AND t.vf < s.vt
  WHERE c.slot = OLD.id)))
BEGIN SELECT RAISE(ABORT, 'only an owner makes a slot hold many'); END;

CREATE TRIGGER IF NOT EXISTS sg_dep_add BEFORE INSERT ON sg_dep
WHEN NOT EXISTS (SELECT 1 FROM sg_artifact a JOIN sg_claim c ON c.id = NEW.claim AND c.scope = a.scope WHERE a.id = NEW.artifact)
BEGIN SELECT RAISE(ABORT, 'derived work shares the scope of its claims'); END;
-- 追加の表は 1 つ、読み口は 4 つ（sg_undone は sg_commit の隣）
CREATE TABLE IF NOT EXISTS sg_cover (             -- 名指しで置き換えた相手。1 値の席の中どうしなら要らない
  claim INTEGER NOT NULL REFERENCES sg_claim (id) ON DELETE CASCADE,
  over  INTEGER NOT NULL REFERENCES sg_claim (id) ON DELETE CASCADE,
  PRIMARY KEY (claim, over)
) WITHOUT ROWID, STRICT;
CREATE INDEX IF NOT EXISTS sg_cover_over ON sg_cover (over);

CREATE VIEW IF NOT EXISTS sg_pin AS               -- 留められた席と、その例外の席にある主張
SELECT c.id AS claim FROM sg_claim c JOIN sg_slot l ON l.id = c.slot LEFT JOIN sg_slot b ON b.id = l.base WHERE l.locked = 1 OR b.locked = 1;

CREATE VIEW IF NOT EXISTS sg_named AS             -- 名指しの覆い。留められた席の主張は、名指しでも隠れない
SELECT k.over AS under, v.id AS claim, v.vf, v.vt
FROM sg_cover k CROSS JOIN sg_true v ON v.id = k.claim CROSS JOIN sg_scope g ON g.id = v.scope AND g.review_mode = 'auto'
WHERE NOT EXISTS (SELECT 1 FROM sg_pin p WHERE p.claim = k.over);

CREATE VIEW IF NOT EXISTS sg_over AS              -- だれが、だれを、いつからいつまで覆うか。1 値の席では、後から採用した主張が前の主張を覆う
SELECT c.id AS under, v.id AS claim, v.vf, v.vt
FROM sg_claim c CROSS JOIN sg_slot l ON l.id = c.slot AND l.many = 0 CROSS JOIN sg_claim d ON d.slot = c.slot AND d.id > c.id CROSS JOIN sg_true v ON v.id = d.id
UNION ALL SELECT under, claim, vf, vt FROM sg_named; -- 席の外と、値がいくつもある席では、名指しした相手だけ

-- 承認なしの採用（覆い）
CREATE TRIGGER IF NOT EXISTS sg_sheet_add BEFORE INSERT ON sg_span
WHEN NEW.auto_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sg_span o WHERE o.claim = NEW.claim AND o.state = 1) BEGIN
  SELECT CASE
    WHEN g.review_mode <> 'auto' THEN RAISE(ABORT, 'this scope asks before it applies')
    WHEN k.actor <> NEW.auto_by OR c.id >> 12 <> k.seq OR k.rank > 2 THEN RAISE(ABORT, 'a layer belongs to its own commit')
    WHEN NOT NEW.rank BETWEEN 1 AND k.rank THEN RAISE(ABORT, 'rank exceeds authority')                      -- external は rank 0 なので、ここで必ず止まる
    WHEN k.label = 3 AND c.kind NOT IN ('fact', 'event') THEN RAISE(ABORT, 'a machine reports facts only')
    WHEN EXISTS (SELECT 1 FROM sg_pin p WHERE p.claim = c.id) THEN RAISE(ABORT, 'this slot is pinned')
    WHEN NEW.rank = 2 AND NOT EXISTS (SELECT 1 FROM sg_evidence e WHERE e.claim = c.id AND e.stance = 1 AND e.attest >= 2) THEN RAISE(ABORT, 'a model cannot vouch for itself')
    WHEN NOT EXISTS (SELECT 1 FROM sg_evidence e WHERE e.claim = c.id AND e.stance = 1 AND e.attest > 0 AND e.said >= coalesce(l.gone, 0))
      THEN RAISE(ABORT, 'stale evidence cannot fill a vacancy')
    WHEN EXISTS (                                                   -- 取り消した値・やめた値は、それより古い発言では戻らない
      SELECT 1 FROM sg_claim d JOIN sg_span o ON o.claim = d.id AND o.tt < 9000000000000000 AND o.state = 1 AND o.vf < NEW.vt AND NEW.vf < o.vt
      WHERE d.slot = c.slot AND d.value = c.value AND d.id <> c.id AND coalesce(
        (SELECT max(x.said) FROM sg_evidence x WHERE x.claim = o.by AND x.stance = 1 AND x.attest > 0), (SELECT at FROM sg_commit WHERE seq = o.tt))
        > (SELECT max(e.said) FROM sg_evidence e WHERE e.claim = c.id AND e.stance = 1 AND e.attest > 0))
      THEN RAISE(ABORT, 'stale evidence cannot revive a closed value')
    WHEN l.many = 0 AND EXISTS (                                    -- 人の決定より古い発言では、覆えない
      SELECT 1 FROM sg_claim d JOIN sg_true v ON v.id = d.id AND v.auto_applied = 0 AND v.vf < NEW.vt AND NEW.vf < v.vt
      WHERE d.slot = c.slot AND d.id <> c.id AND (SELECT max(x.said) FROM sg_evidence x WHERE x.claim = d.id AND x.stance = 1 AND x.attest > 0)
        > (SELECT max(e.said) FROM sg_evidence e WHERE e.claim = c.id AND e.stance = 1 AND e.attest > 0))
      THEN RAISE(ABORT, 'an older statement cannot cover a newer decision')
    WHEN l.many = 0 AND (SELECT count(*) FROM sg_claim d JOIN sg_span o ON o.claim = d.id AND o.tt = 9000000000000000 AND o.auto_by = NEW.auto_by WHERE d.slot = c.slot) >= 8
      THEN RAISE(ABORT, 'eight layers are enough')
  END
  FROM sg_claim c JOIN sg_scope g ON g.id = c.scope JOIN sg_commit k ON k.seq = NEW.tf LEFT JOIN sg_slot l ON l.id = c.slot WHERE c.id = NEW.claim;
END;
CREATE TRIGGER IF NOT EXISTS sg_sheet_bound AFTER INSERT ON sg_span                    -- 1 回の自動処理が動かせる量
WHEN NEW.auto_by IS NOT NULL AND (SELECT kind FROM sg_claim WHERE id = NEW.claim) NOT IN ('fact', 'event') BEGIN
  UPDATE sg_run SET bound = bound + 1 WHERE id = (SELECT run FROM sg_commit WHERE seq = NEW.tf) AND kind <> 'import';
END;
CREATE TRIGGER IF NOT EXISTS sg_sheet_light BEFORE INSERT ON sg_evidence               -- 隠れた覆いは、だれの証拠でも灯し直せない。新しい主張を作る
WHEN NEW.attest > 0 AND EXISTS (SELECT 1 FROM sg_span s WHERE s.claim = NEW.claim AND s.auto_by IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM sg_true v WHERE v.id = NEW.claim)
BEGIN SELECT RAISE(ABORT, 'a hidden layer is not relit'); END;

-- 地を動かせるのは、auto の scope と、留められた席では、持ち主（rank 3）だけ
CREATE TRIGGER IF NOT EXISTS sg_ground_add BEFORE INSERT ON sg_span WHEN NEW.auto_by IS NULL AND NEW.state = 1 BEGIN
  SELECT CASE
    WHEN k.rank < 3 AND (g.review_mode = 'auto' OR EXISTS (SELECT 1 FROM sg_pin p WHERE p.claim = c.id)) THEN RAISE(ABORT, 'only an owner decides on the ground')
    WHEN c.kind = 'void' THEN RAISE(ABORT, 'only a layer can blank a slot')
    WHEN g.review_mode = 'auto' AND c.id >> 12 <> NEW.tf AND NOT EXISTS (SELECT 1 FROM sg_span o WHERE o.claim = c.id AND o.state = 1) THEN RAISE(ABORT, 'adopt a fresh claim') -- 番号の順 = 採用の順
  END FROM sg_claim c JOIN sg_scope g ON g.id = c.scope JOIN sg_commit k ON k.seq = NEW.tf WHERE c.id = NEW.claim;
END;
CREATE TRIGGER IF NOT EXISTS sg_ground_close BEFORE UPDATE OF tt ON sg_span
WHEN OLD.auto_by IS NULL AND OLD.state = 1 AND (SELECT rank FROM sg_commit WHERE seq = NEW.tt) < 3
  AND EXISTS (SELECT 1 FROM sg_claim c JOIN sg_scope g ON g.id = c.scope WHERE c.id = OLD.claim AND (g.review_mode = 'auto' OR EXISTS (SELECT 1 FROM sg_pin p WHERE p.claim = c.id)))
BEGIN SELECT RAISE(ABORT, 'only an owner decides on the ground'); END;

CREATE TRIGGER IF NOT EXISTS sg_cover_add BEFORE INSERT ON sg_cover
WHEN NOT EXISTS (
  SELECT 1 FROM sg_commit k JOIN sg_claim c ON c.id = NEW.claim AND c.id >> 12 = k.seq JOIN sg_claim d ON d.id = NEW.over AND d.scope = c.scope AND d.id < c.id JOIN sg_scope g ON g.id = c.scope
  WHERE k.seq = (SELECT max(seq) FROM sg_commit) AND (k.rank = 3 OR (g.review_mode = 'auto' AND NOT EXISTS (SELECT 1 FROM sg_pin p WHERE p.claim = d.id)))
    AND (SELECT max(e.said) FROM sg_evidence e WHERE e.claim = d.id AND e.stance = 1 AND e.attest > 0) <= (SELECT max(e.said) FROM sg_evidence e WHERE e.claim = c.id AND e.stance = 1 AND e.attest > 0))
BEGIN SELECT RAISE(ABORT, 'a cover names an older, unpinned claim of its scope'); END;
CREATE TRIGGER IF NOT EXISTS sg_cover_keep BEFORE UPDATE ON sg_cover
BEGIN SELECT RAISE(ABORT, 'a cover is immutable'); END;
CREATE TRIGGER IF NOT EXISTS sg_cover_stay BEFORE DELETE ON sg_cover WHEN EXISTS (SELECT 1 FROM sg_claim c WHERE c.id = OLD.claim) AND EXISTS (SELECT 1 FROM sg_claim d WHERE d.id = OLD.over)
BEGIN SELECT RAISE(ABORT, 'history leaves only with its claim'); END;

-- 承認の要否と、留め具
CREATE TRIGGER IF NOT EXISTS sg_scope_mode BEFORE UPDATE OF review_mode ON sg_scope
WHEN NEW.review_mode = 'auto' AND OLD.review_mode = 'approve' AND (EXISTS (SELECT 1 FROM sg_ask q WHERE q.scope = OLD.id AND q.state = 0)
  OR NOT EXISTS (SELECT 1 FROM sg_commit c WHERE c.seq = NEW.ctl AND c.rank = 3 AND c.seq = (SELECT max(seq) FROM sg_commit)))
BEGIN SELECT RAISE(ABORT, 'an owner settles the queue before turning it off'); END;
CREATE TRIGGER IF NOT EXISTS sg_ask_mode BEFORE INSERT ON sg_ask WHEN (SELECT review_mode FROM sg_scope WHERE id = NEW.scope) = 'auto'
BEGIN SELECT RAISE(ABORT, 'this scope does not queue'); END;
CREATE TRIGGER IF NOT EXISTS sg_slot_pin BEFORE UPDATE OF locked ON sg_slot WHEN NEW.locked <> OLD.locked AND (SELECT rank FROM sg_commit ORDER BY seq DESC LIMIT 1) < 3
BEGIN SELECT RAISE(ABORT, 'only an owner pins a slot'); END;
CREATE TRIGGER IF NOT EXISTS sg_slot_pinned BEFORE INSERT ON sg_slot WHEN NEW.locked = 1 AND (SELECT rank FROM sg_commit ORDER BY seq DESC LIMIT 1) < 3
BEGIN SELECT RAISE(ABORT, 'only an owner pins a slot'); END;

-- 取り消し
CREATE TRIGGER IF NOT EXISTS sg_commit_undo BEFORE INSERT ON sg_commit WHEN NEW.undoes IS NOT NULL OR NEW.undoes_run IS NOT NULL BEGIN
  SELECT CASE
    WHEN NEW.label < 4 AND EXISTS (                                 -- 本人が取り消せるのは、本人だけが触ったもの。人が取り消したものを、Agent がやり直すことはできない
      SELECT 1 FROM sg_commit k WHERE (k.seq = NEW.undoes OR k.undoes = NEW.undoes OR k.run = NEW.undoes_run OR k.undoes_run = NEW.undoes_run) AND k.actor <> NEW.actor)
      THEN RAISE(ABORT, 'only its author or an attested person can undo')
    WHEN NEW.undoes >= NEW.seq OR EXISTS (SELECT 1 FROM sg_commit k WHERE k.seq = NEW.undoes AND (k.undoes IS NOT NULL OR k.undoes_run IS NOT NULL)) THEN RAISE(ABORT, 'an undo names the original entry')
    WHEN NEW.redo <> coalesce((SELECT 1 - k.redo FROM sg_commit k WHERE k.undoes = NEW.undoes ORDER BY k.seq DESC LIMIT 1),
      (SELECT 1 - k.redo FROM sg_commit k WHERE k.undoes_run = NEW.undoes_run ORDER BY k.seq DESC LIMIT 1), 0) THEN RAISE(ABORT, 'undo and redo take turns')
  END;
END;
CREATE TRIGGER IF NOT EXISTS sg_span_undone BEFORE INSERT ON sg_span                    -- ほかの記帳を取り消したときも、取り消し済みの主張は戻らない
WHEN EXISTS (SELECT 1 FROM sg_undone u WHERE u.seq = NEW.claim >> 12 AND NOT EXISTS (SELECT 1 FROM json_each(u.out, '$.left') e WHERE e.value = NEW.claim)) -- left: 後の変更があって、手を付けなかったもの
BEGIN SELECT RAISE(ABORT, 'an undone claim stays undone'); END;

-- スキル・要約・検査
CREATE TRIGGER IF NOT EXISTS sg_artifact_layer BEFORE INSERT ON sg_artifact WHEN NEW.state = 1 BEGIN
  SELECT CASE
    WHEN NEW.auto_by IS NULL AND g.review_mode = 'auto' AND k.rank < 3 THEN RAISE(ABORT, 'only an owner decides on the ground')
    WHEN NEW.auto_by IS NOT NULL AND (g.review_mode <> 'auto' OR k.actor <> NEW.auto_by OR k.rank > 2 OR k.label = 3
      OR NOT (NEW.kind IN ('digest', 'card', 'skill') OR (NEW.kind = 'check' AND json_extract(NEW.meta, '$.action') IS 'warn')))
      THEN RAISE(ABORT, 'a layer holds digests, cards, skills and warnings only')
    WHEN NEW.auto_by IS NOT NULL AND (SELECT count(*) FROM sg_artifact a WHERE a.scope = NEW.scope AND a.kind = NEW.kind AND a.name = NEW.name AND a.state = 1 AND a.auto_by = NEW.auto_by) >= 8
      THEN RAISE(ABORT, 'eight layers are enough')
  END FROM sg_scope g JOIN sg_commit k ON k.seq = NEW.tf WHERE g.id = NEW.scope;
END;
CREATE TRIGGER IF NOT EXISTS sg_artifact_safe BEFORE INSERT ON sg_artifact WHEN NEW.kind = 'skill' AND (  -- 書き手がだれでも、動く構文は入らない。前段の検査が抜けても止まる
  instr(' ' || replace(replace(replace(NEW.name || ' ' || NEW.body, char(10), ' '), char(13), ' '), char(9), ' '), ' !`') > 0
  OR instr(replace(NEW.body, ' ', ''), '```!') > 0 OR instr(replace(NEW.body, ' ', ''), '~~~!') > 0
  OR instr(char(10) || lower(replace(replace(replace(replace(replace(NEW.body, char(13), char(10)), ' ', ''), char(9), ''), '"', ''), '''', '')), char(10) || 'allowed-tools:') > 0
  OR instr(char(10) || lower(replace(replace(replace(replace(replace(NEW.body, char(13), char(10)), ' ', ''), char(9), ''), '"', ''), '''', '')), char(10) || 'hooks:') > 0)
BEGIN SELECT RAISE(ABORT, 'a skill carries no commands'); END;
CREATE TRIGGER IF NOT EXISTS sg_artifact_hold BEFORE UPDATE OF state ON sg_artifact
WHEN OLD.state = 1 AND NEW.state = 2 AND (SELECT review_mode FROM sg_scope WHERE id = OLD.scope) = 'auto'
  AND NOT EXISTS (SELECT 1 FROM sg_commit k WHERE k.seq = (SELECT max(seq) FROM sg_commit) AND (k.label = 4 OR k.actor IS OLD.auto_by))
BEGIN SELECT RAISE(ABORT, 'only its author or an attested person retires it'); END;
CREATE TRIGGER IF NOT EXISTS sg_artifact_ends AFTER UPDATE OF state ON sg_artifact WHEN NEW.state <> OLD.state
BEGIN UPDATE sg_artifact SET ended = iif(NEW.state = 2 AND OLD.state = 1, (SELECT max(seq) FROM sg_commit), NULL) WHERE id = NEW.id; END; -- 下げた提案には付けない。やり直しで、承認を飛び越えさせない
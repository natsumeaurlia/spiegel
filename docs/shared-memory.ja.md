# Spiegel を複数の AI と人で使う

[English guide](shared-memory.md) · [設計と参考資料](memory-design.md) · [評価の読み方](benchmarks.md)

例えば、Claude Code との会話で「港の定例は火曜」と決め、後日 Codex で「木曜に変更した」と伝えます。それぞれの AI が同じ共有先に書けるなら、次のセッションで木曜の記録を引き、火曜と書かれていた経緯も確認できます。どちらが正しいか判断できない記録は、食い違いとして残します。

- **会話**は発言を後からたどる場所です。会話の自動保存は任意です。
- **記憶**は決定、事実、好みなどの検索対象です。だれの記録か、確認済みか、いつのものかを持ちます。
- **Wiki** は人が読むためのページです。決めたことを文章で残したり、最新の根拠を確認したい質問を保存したりできます。Obsidian のインストールは不要です。

### LLM Wiki とは

例えば、半年分の議事録を読む人が毎回「今はいつ集まるのか」を探すのは大変です。[LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) の考え方を使うと、原文を残しながら、AI と人が一緒に「今の決まり」「理由」「まだ決まっていないこと」を読みやすいページにまとめられます。[Obsidian のリンク](https://obsidian.md/help/links) はページ同士を結ぶ書き方の一つです。Spiegel ではこの作業をブラウザから行えます。

1. 議事録を記録し、`wiki/index.md` に `[[定例会]]` と書きます。初めて使う場合は **新規ページ** で `wiki/定例会.md` も作ります。
2. たびたび変わる日程は、**記憶に聞く** から「港の定例は何曜日？」を質問ページとして保存します。新しい議事録が届いたら **最新の根拠を確認** で調べ直せます。
3. 人が決めた方針や変更の理由は **定例会** に書きます。AI に任せる場合は、出典付きの下書きの提出を依頼して **Review** で確認します。手で書いた決定を、記憶の更新に合わせて勝手に書き替えることはありません。
4. 社外に見せられない会話があるなら、共有用の範囲には確認済みの要点だけを発行します。Wiki 専用の読み手には質問ページの本文までが見えます。最新の答えも共有したい場合は、共有してよい範囲の結論を通常のページに書きます。

## 1. 共有する相手を決める

[デプロイとトークン発行](deployment.md#agent-tokens)に沿って自分の Worker を用意します。共有先を Spiegel ではスコープ、Hindsight ではバンクと呼びます。1 バンクは必ず 1 スコープに対応します。

管理画面で **Wiki → AI接続** を開き、画面右上でスコープを選びます。AI ごとに有効期限を決めてキーを発行し、表示された環境変数に設定します。値は発行時のみ表示されます。Codex か Claude Code を選んで設定をコピーし、既存の設定に追加してください。最近発行したキーは同じ画面で無効にできます。無効にしても、すでに保存した記録は残ります。

- **公開済みのWikiだけ** が初期選択です。`wiki:read` で同じスコープの承認済みページの本文、出典表記、タグを読めます。ここでの公開はスコープ内で共有する意味です。元の会話を読み出したり、保存した質問を実行したりはできません。`wiki:draft` を加えると、人の確認を待つ下書きを提出できます。
- **記憶と会話** は、同じスコープにある元の発言や記録まで共有する場合に選びます。Hindsight の `recall` や `reflect` を使う接続はこちらです。会話を共有する許可がない場合は Wiki 専用キーを使ってください。

最初は架空のデータ用に 1 つのスコープを用意し、AI ごとに別のトークンを発行します。読むだけなら `read`、書くなら `read` と `write` を渡します。管理用トークンは人が保管します。個人、会社、顧客の記憶はスコープを分け、クライアントに余分なスコープを渡さないでください。タグは同じ範囲の検索を絞り込むためのものです。

同梱の Worker 設定は個人利用の `SPIEGEL_PRIVACY=personal` です。複数人で使う場合は、最初の投入前に `SPIEGEL_PRIVACY=strict` と非公開語の設定を確認し、承認が必要なスコープは `approve` にします。自動承認の `auto` では、AI の記録は未確認のまま検索に出る場合があります。会話本文やツール出力の保存範囲も別途決めてください。

## 2. Hindsight 用の MCP クライアントを接続する

接続先には自分の Spiegel のホスト名とトークンを指定します。次の例の `space` は実在するスコープ名に置き換えられます。トランスポートは Streamable HTTP、認証は `Authorization: Bearer` です。

| 使い方                                 | 接続先                                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| Wiki 専用の知識バンク                  | `https://YOUR-WORKER.example.workers.dev/mcp/kb/space/`                                   |
| 1つのバンクに固定する                  | `https://YOUR-WORKER.example.workers.dev/mcp/space/`                                      |
| ツールの `bank_id` で選ぶ              | `https://YOUR-WORKER.example.workers.dev/mcp/`                                            |
| 末尾のスラッシュを除去するクライアント | `/mcp?tools=hindsight` または Worker で `SPIEGEL_MCP_DIALECT=hindsight` を設定して `/mcp` |
| ヘッダーで固定する                     | `/mcp` に `X-Bank-Id: space` を付ける                                                     |
| Spiegel 独自の全ツール                 | `/mcp?tools=full`                                                                         |

パスのバンク指定がヘッダーより優先されます。固定先と異なる `bank_id` は拒否されます。複数バンク用の既定値は `SPIEGEL_DEFAULT_BANK`、未設定なら `space` です。指定したバンクに権限がなければエラーになります。通常の `/mcp` は従来の Spiegel の簡易ツール 5 個を返します。末尾の `/` に注意してください。

Codex の設定例です。ほかのクライアントでも URL と Bearer トークンは共通です。

```toml
[mcp_servers.hindsight]
url = "https://YOUR-WORKER.example.workers.dev/mcp/space/"
bearer_token_env_var = "SPIEGEL_TOKEN"
```

読み書きの両方ができるキーで、固定した記憶バンクは 26 ツール、知識バンクは 6 ツール、複数バンク用は両方と `list_banks`、`list_knowledge_banks`、`get_bank_stats` を合わせて 35 ツールです。権限に応じて使えるものだけを表示します。Wiki 専用キーは固定した知識バンクに接続します。`search_knowledge_bank` で本文を検索し、`get_knowledge_document` でページの全体を読めます。`ingest_knowledge_text` は人が承認するまで検索に反映されません。

`list_documents` で登録済みの文書を調べられます。取得結果に `history_omitted` があれば、長さの制限で省略した変更履歴があります。たとえば `max_tokens` を 800 から 4096 に広げると、古い記録との関係を確認できる場合があります。

この設定で送信先は Spiegel になります。以前の Hindsight サーバーの記憶、鍵、設定が自動で移ることはありません。別のサーバーも併用するなら MCP の登録名を分けます。

### 2 つの AI で試す

1. AI A で `sync_retain` を呼び、`{"content":"港の週次定例は火曜日です。","document_id":"minutes-1","tags":["港"]}` を渡します。
2. 返り値が `pending_review` なら人が **Review** で承認します。
3. AI B で `recall` を呼び、`{"query":"港の週次定例は何曜日ですか？","budget":"low","max_tokens":800}` を渡します。
4. AI B で `sync_retain` に `{"content":"港の週次定例は木曜日に変更した。","document_id":"minutes-2","tags":["港"]}` を渡し、AI A から再検索します。別の記録として残すには `document_id` を変えます。
5. `reflect` は複数の根拠を集めます。疑問符などで区切ると、既定で 2 問、`budget: "high"` なら最大 3 問まで個別に探します。`partial` なら不足している質問や食い違いを確認します。`abstained` は根拠が見つからなかった状態です。`grounded` でも内容が正しい保証はないので、重要な決定では出典を読みます。

複数バンク用の `/mcp/` では、`get_bank_stats` に `{"bank_id":"space"}` を渡すと、そのキーで今読める記憶の件数、重複を除いた出典 ID の数、現行版同士の承認済みリンク数、最終更新日時を確認できます。Spiegel 独自のクライアントから保存した記憶も含みます。

関連する資料を広く探すときは `recall`、答えをまとめるときは `reflect` を使います。例えば予算を聞かれたとき、「予算を担当者に確認した」という発言は検索候補になります。そこに金額がなければ、回答用の判定では根拠から外します。`recall` に `rerank: {"prune":true}` を渡すと同じ厳しさを選べます。`temporal_window` は指定期間を優先する設定です。`min_scores` の尺度は Spiegel 独自です。

`reflect` は出典や文の途中で切れないよう、記録単位または回答全体で返します。本文が `max_tokens` に収まらないときは `truncated: true` と `status: "partial"` が付き、本文が空になることもあります。`include_based_on` で追加する資料は本文の枠外です。モデル用の日次予算は、整形後の指示文、入力、出力形式、回答の上限から見積もります。実際の消費量はモデルや提供元によって変わります。

`retain` と `sync_retain` は保存をその場で行います。`strategy: "exact"` を指定すると、プライバシーと承認の規則を適用したうえで、長い文章も分割せずに保存し、事実の自動抽出を省きます。同じ文書の置換は原則として、同じ書き手の未確認の文書だけが対象です。確定した決定の置換には、Spiegel の `supersedes` と版番号、または人の承認を使います。日付や金額を自動判定できる範囲には限りがあります。[互換ツール一覧と制限](shared-memory.md#compatibility)も参照してください。

`update_memory` で本文、見出し、発生日、記録日を訂正できます。`update_document` でタグを一括置換するか、削除と追加を指定できます。どちらも、同じ書き手が保存した未確認の単一レコードが対象です。固定済みの記憶や人が承認した内容には使えません。文書 ID は変わらず、訂正後の記憶には別の ID が付きます。`pending_review` の場合は承認前の内容が検索に残ります。

## 3. 会話を引き継ぐ

MCP の登録だけでは会話は保存されません。短い決定を明示的に残す使い方から始められます。会話全体を残す場合は [ハーネス](architecture.md) をビルドし、利用するエージェントのイベントフックにコマンドを登録します。標準入力でイベントを受けるプログラムです。環境に `SPIEGEL_URL` とそのエージェント用の `SPIEGEL_TOKEN` を渡します。URL は `/mcp` を付けない Worker のルートです。

```sh
bun run build:harness

# 読み取りだけ。セッション開始時や質問時に対象範囲の情報を提示する
node packages/harness/dist/hook.mjs --adapter codex --scope space

# 会話の記録も行う。終了したやり取りをすぐ別の AI に渡す
node packages/harness/dist/hook.mjs --adapter claude-code \
  --session-scope space --handoff --thoughts \
  --state "$HOME/.spiegel/claude-space.json"
```

### プロジェクトにフックを登録する例

次は、入力と回答の記録を許可したプロジェクトだけで使う例です。`/absolute/path/to/spiegel` を実際の絶対パスに置き換えてください。`UserPromptSubmit` と `Stop` に限定し、ツールの出力は対象にしていません。[Codex](https://learn.chatgpt.com/docs/hooks) は `.codex/hooks.json`、[Claude Code](https://code.claude.com/docs/en/hooks) は `.claude/settings.local.json` で既存の設定に統合します。Claude Code の場合は両方の `--adapter codex` を `--adapter claude-code` に変えます。

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /absolute/path/to/spiegel/packages/harness/dist/hook.mjs --adapter codex --session-scope space --handoff"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /absolute/path/to/spiegel/packages/harness/dist/hook.mjs --adapter codex --session-scope space --handoff"
          }
        ]
      }
    ]
  }
}
```

読み取り専用にする場合は `UserPromptSubmit` だけを登録し、`--session-scope space --handoff` を `--scope space` に置き換えます。`--scope` だけなら、環境変数 `SPIEGEL_SESSION_SCOPE` が残っていても会話の記録は行いません。読み取り用のキーには `read` だけを付けます。この場合も検索文が Worker に送信されます。機密を含むプロジェクトで有効にする前に送信先を確認してください。

本番では実行ファイルに絶対パスを使い、状態ファイルをエージェントとスコープごとに分けます。`--thoughts` は関連する記憶を会話中に提示します。`--handoff` は保存対象のやり取りが終わった時点で索引への反映を試みます。通常は 10 回のやり取り、またはアイドル時に処理されます。`--search-only` で作ったセッションは会話検索専用です。保存した会話は別の記憶を削除しても残る場合があります。発言そのものを消すときは元のセッションも確認してください。

「海浜計画の週次定例の案内文を作って」と頼んだときも、フックが「海浜計画の週次定例」を検索して、対象が一致する記録をエージェントに渡せます。短い日本語と英語の依頼に対応しています。元の依頼文を保存するかは `--session-scope` で決まります。

## 4. 人が確認できる Wiki を作る

![架空のプロジェクトの Wiki。中央に方針と未解決事項、右にリンク、被リンク、出典が並ぶ](../assets/wiki-ja.png)

管理画面の **Wiki** で共有先を選びます。

- **新規ページ** で `wiki/index.md` を作り、Markdown で決めたこと、理由、未解決の点を書きます。`[[設計レビュー]]`、`[[設計レビュー#日程|会議の日]]`、タグ、別名、相対リンクが使えます。`index.md` があると最初に開きます。
- **記憶に聞く** で質問し、引用元を確認して **更新できるページとして保存** を選ぶと、質問を保存できます。人は **最新の根拠を確認** で再検索し、AI は Hindsight の `get_page` から最新の根拠を取得できます。本文に回答を固定しないため、後で出典を取り消した場合も再検索に反映されます。手で書き写した文章は独立した記録として残ります。
- この質問ページは Hindsight の `list_mental_models` でも見つかります。`search_mental_models` はページ名と本文の文字列検索です。`get_mental_model` で開くと、読んだ人が参照できる最新の根拠を示します。通常の Markdown ノートや未承認の下書きはこの一覧に入りません。
- 通常の根拠検索は Worker 内の索引で完結します。**AIで要約** を選んだときは接続先の同意と予算に従い、利用可能なモデルを呼びます。モデルが使えないときは出典を照合できます。
- **点検** でリンク切れや曖昧な名前、孤立ページを探します。**履歴** で最近変更されたページを、**版の履歴** でそのページの以前の内容を確認できます。古い版は下書きに戻してから保存します。AI の作成提案は **Review** で確認します。

### 一つのページで複数の質問を確認する

**記憶に聞く** で `- ` から始まる行を分けて入力します。たとえば見学の準備なら、次のように書けます。

```text
- 庭園の見学日はいつですか
- 案内の担当者は誰ですか
- 雨天時の集合場所はどこですか
```

各項目から根拠の原文を開けます。記録が不足した項目は「根拠なし」と表示します。独立して検索するのは Wiki では最大 3 項目で、通常の `reflect` では既定で 2 項目です。残りは個別に確認してください。保存した Markdown にも次のように質問を並べられます。

```markdown
---
spiegel_query:
  - 庭園の見学日はいつですか
  - 案内の担当者は誰ですか
  - 雨天時の集合場所はどこですか
spiegel_source_tags:
  - 見学会
  - 運営
spiegel_tags_match: all_strict
spiegel_max_tokens: 2048
---

# 見学会の引き継ぎ
```

後半の 3 つの設定は任意です。`spiegel_source_tags` は検索する記録を絞ります。既定の `all_strict` では、上の例だと「見学会」と「運営」の両方が付いた記録だけが対象です。タグで絞ったページでは、絞り込み外の情報を含み得る履歴と時系列を添えません。`spiegel_max_tokens` は根拠を読む量の目安です。ページ整理用の `tags` は検索条件に使いません。閲覧権限は引き続き共有先とトークンで決まります。

AI は `create_mental_model` または `create_page` に `name` と `source_query` を渡して、この形式のページを提案できます。指定した `tags` はページの分類と検索条件の両方に反映されます。人が **Review** で承認した後に `get_mental_model` または `refresh_mental_model` で原文を取り直せます。どちらもその場で完了します。生成済みの回答は保存しません。

公開済みの質問は `update_mental_model` に `mental_model_id`、または `update_page_node` に `node_id` を渡して修正を提案します。手書きの本文とファイルの場所は保たれます。`name` は表示名だけを変更し、`tags: []` はタグによる検索の絞り込みを外します。修正が承認されるとページの ID が変わります。承認まで元のページを参照してください。フォルダ移動、独自 ID、差分更新、定期実行には対応していません。複雑なプロパティを含むノートは Wiki で直接編集できます。

### Obsidian から少しずつ移す

**取込** でノートまたはフォルダを選ぶと、ブラウザ内でプレビューします。送り先を確認して必要なものだけ選択し、**選択したノートを取り込む** を押します。1 回 500 件、合計 32 MiB、1 ファイル 60,000 UTF-16 コード単位までです。フォルダ選択時に `wiki/` などの名前も残すなら、選ぶ前に「親フォルダ名を残す」を有効にします。保存先が重なる同名ノート、非表示ファイル、添付、個人情報などが検出されたノートは除きます。検出には限界があるのでプレビューで内容を確認してください。既存ページへの上書きや元ファイルの変更はしません。

CLI の場合は次の順で確認できます。`inspect` と `import` のプレビューはネットワークを使いません。`--details` はパスを表示するため共有ログには残さないでください。

```sh
bun run build:cli
node packages/cli/dist/spiegel.js wiki inspect ./wiki --prefix wiki
node packages/cli/dist/spiegel.js wiki import ./wiki --prefix wiki --dry-run

# ここからは接続先を使用。書き込みにはその共有先を管理できるトークンが必要
node packages/cli/dist/spiegel.js wiki import ./wiki --prefix wiki --scope space --execute
node packages/cli/dist/spiegel.js wiki lint --scope space
node packages/cli/dist/spiegel.js wiki ask '港の週次定例は何曜日？' --scope space
node packages/cli/dist/spiegel.js wiki export ./spiegel-export --scope space
```

`export` は新しいフォルダに Markdown を書き出します。作業中にページが変わると停止するので、途中までのフォルダは保全して別名でやり直します。画像、Canvas、Dataview、プラグイン、双方向同期は対象外です。元の保管庫は、リンクと出典、権限、書き出しを確認できるまで残してください。

## 5. 日本語の会話と長い資料を探す

会話は発言者を残してセッションに保存します。たとえば「私が作った器は何？」と聞かれたとき、AI が提案した例と、本人が実際に作ったと話した器を区別する手掛かりになります。確認したい話題が複数あるときは、改行で分けて書くと、長い依頼の後半も検索できます。根拠として採用した記録は `memories` に、参考用に追加した候補は `context` に入ります。金額や日付が書かれていない場合は推測せず、不明な点を伝えてください。

質問と記録の人名や型番が違うとき、二つの商品を比較するのに一方の記録しかないときなどは、答えを保留できるようにしています。`reflect` の `status` が `partial` なら `missing_aspects` を確認します。`answerable` が `false` のときは、関連記録だけで答えを断定しないでください。`answerable` が省略されている場合は、回答可能かどうかは未確認です。AI で要約するときは質問日と発言日を分け、出典番号とその出典からの引用を照合します。原文が存在しても、合計や時系列の推論が誤ることはあります。

長い仕様書や議事録を初めて取り込むときは、`spiegel retain notes.md --scope team --paragraphs` で見出しや段落の境界を優先できます。再送時も同じ指定を使います。通常の `retain` で保存した既存資料の区切りは変わりません。

テキスト中心の新しい環境では、`spiegel deploy --name my-notes --embedding bge-m3 --dry-run` で 1,024 次元の別の索引を使う構成を確認できます。既存の索引に新しいモデルを混ぜないでください。過去の記録の再計算や画像の埋め込みは行いません。比較試験と同じモデルを使うには、別途 [再順位付けサービスの設定](deployment.md#optional-multilingual-text-retrieval) が必要です。接続すると検索文と候補の抜粋がそのサービスに送られます。チーム内や顧客ごとの取り扱い条件に合う接続先を選びます。

## 6. 何を確かめたか

- [Hatchery](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) と [EverMemOS](https://arxiv.org/abs/2601.02163) を参考に、要約から抜けた情報を発言まで戻って確認できるよう、記録と検索用の情報を分けました。[Graphiti](https://github.com/getzep/graphiti) のように時間の違いを扱うため、特定の曜日、時刻、金額、担当などの明示的な変更と食い違いを区別します。あいまいな発言をすべて自動解決する仕組みはありません。
- [MemUse](https://arxiv.org/abs/2608.24189) などを参考に、検索を指示されていない「案内文を作って」という依頼でも引き継げるか調べました。[ローカル試験](benchmarks.md#local-handoff-and-load) は別々のキーと実際のフックを使い、AI に渡る情報までを検査します。AI が書いた案内文の正誤は測っていません。
- [LongMemEval-JA](https://huggingface.co/datasets/hisashi-ito/longmemeval-ja) の[回帰試験](benchmarks.md#japanese-conversations)では、根拠の上限を 2,000 トークンにそろえ、必要な会話をすべて出せたのは回答可能な 470 問中 237 問から 283 問に増えました。複数会話にまたがる問題では 300 問中 106 問から 140 問に増えました。出力した根拠の総量は 9.7% 増え、根拠の適合率は 91.4% から 91.0% になりました。
- [JMultiWOZ の日本語会話](benchmarks.md#japanese-dialogue-goals) では、2 件の依頼を組み合わせた 150 問で、2 つの会話を両方とも候補に含められたのが 87 問から 115 問に増えました。これはモデルを使わず、参考候補を含む上位 8 件を 2,000 トークンまで読んだ結果です。どちらの試験も、会話を探せたかを測っています。正しい回答ができたかは別に確認する必要があります。

[調査した論文と OSS、採用した設計、検証箇所](memory-design.md) と [開発と再検証](../benchmarks/TUNING.md#round-12) に詳細をまとめています。

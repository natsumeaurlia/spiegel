# Tasklog integration

`@natsumeaurlia/spiegel-tasklog` connects Spiegel to a Tasklog host. The host keeps its own users, projects and permissions; Spiegel reuses them through a small host interface instead of copying them.

## Choose a mode

| Mode            | Factory                                     | Where Spiegel runs                   |
| --------------- | ------------------------------------------- | ------------------------------------ |
| In-process SDK  | `createTasklogSdk({ db, host, ports })`     | Inside the host Worker, same D1      |
| Service binding | `createTasklogRemote({ binding, host })`    | A separate Spiegel Worker, RPC       |
| Remote MCP      | `createTasklogRemote({ url, token, host })` | A separate Spiegel Worker over HTTPS |

The in-process SDK needs the Spiegel migrations in the host database. The remote modes talk to a deployed Spiegel Worker; the MCP mode requires HTTPS and follows the target scope's `review_mode` (`auto` by default, or `approve` when opted in).

The SDK maps each principal once at its boundary: a principal with a `connector` reaches core as an `agent`, with only the `read` and `write` grants and the keys from `audienceKeys`. Core decides admin rights and the origin of a write by kind, so a member's connector can neither administer Spiegel nor write approved memories.

### Source visibility over MCP

The MCP mode shares one token among all host users, and Spiegel checks source visibility keys against the keys of that token. Every recall and brief therefore sends the user's `audienceKeys` as `audience`; Spiegel narrows the token's keys to them and never adds any. A memory whose source has a visibility key is returned only when that key is both on the token and in the user's `audienceKeys`. Issue the token with every visibility key it may serve, and list in `audienceKeys` the ones a user may read; other such memories stay hidden in this mode. A token cannot carry internal keys (ending in `internal`), so memories with internal sources never come back over MCP. The MCP mode cannot call `protectSource`, `protectPrincipal` or `forgetSource`; `changeSource` and `changePrincipal` stop before the host commits. Use the service binding when the host narrows sources or suspends users.

## Host interface

```ts
interface TasklogHost {
  audienceSql(p: TasklogPrincipal, alias: string): SqlFragment;
  sourceVisibleSql(p: TasklogPrincipal, alias: string): SqlFragment;
  audienceKeys(p: TasklogPrincipal): Promise<string[]>;
  scopeKeyOf(input: {
    scopeType: "personal" | "org" | "project" | "bot";
    projectId?: number;
    userId?: number;
    grantId?: number;
    internal: boolean;
  }): string;
  redact(text: string, terms: PrivacyTerms): RedactResult;
  privacyTerms(): Promise<PrivacyTerms>;
}
```

- `audienceSql` and `sourceVisibleSql` return SQL predicates that decide which memories and sources a principal can read. Spiegel adds them to every query, so search never sees rows the host would hide.
- `audienceKeys` lists the scope keys of a principal for the remote modes.
- `scopeKeyOf` maps a host scope (personal, organization, project, bot) to a Spiegel scope key. Internal scopes stay in the host and are refused by the MCP mode.
- `redact` and `privacyTerms` let the host apply its own privacy dictionary (customer names, project code names) before text is stored or sent to a model.

## Keeping permissions in sync

- `changeSource(remote, change, commit)` protects affected memories before the host commits a change that restricts a source, so there is no window in which a narrowed source stays readable.
- `changePrincipal(remote, ref, action, commit)` suspends a principal before the host commits and resumes it after.
- `tasklogTriggersSql` contains D1 triggers for the in-process mode. They follow user status changes, suspend the matching principal and invalidate external copies of their memories.

## Contract tests

`packages/tasklog-plugin/tests/contract.test.ts` runs the shared scope contract on Miniflare D1, once in process via the SDK and once via the Spiegel Worker's `SpiegelRpc` entrypoint over a service binding. Each mode runs with an owner and with a member principal. The MCP mode is also covered by `packages/worker/tests/plugin-mcp.test.ts`, which locks the remote MCP mode contract against `/mcp` (15 tool names and fields including `spiegel_undo`, version-checked `supersedes: [{ id, version }]` on `spiegel_retain`, default non-fill recall, `</memory>` termination, and `FORBIDDEN` propagation).

| Check | Property                                                                                                                                                                |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1    | A principal sees memories of its own audiences and of no other.                                                                                                         |
| C2    | A memory whose source is restricted is hidden from principals outside the source.                                                                                       |
| C3    | A memory with several sources needs every source to be visible.                                                                                                         |
| C4    | A card disappears when a member memory is revised.                                                                                                                      |
| C5    | Connector writes apply immediately as `observed` (undoable via `undo`) in `auto` scopes, remain hidden proposals in `approve` scopes, and neither sees internal scopes. |
| C6    | A source restriction protects memories even when the host transaction rolls back, and a failed protection call stops the host before it commits.                        |
| C7    | A restricted link principal receives no memories.                                                                                                                       |

Two more tests check that the user status triggers invalidate external copies and that the SDK hands a connector to core as an agent. Run them with `bun test packages/tasklog-plugin`; the test builds the Worker before it starts.

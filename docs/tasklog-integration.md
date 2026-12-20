# Tasklog integration

`@natsumeaurlia/spiegel-tasklog` connects Spiegel to a Tasklog host. The host keeps its own users, projects and permissions; Spiegel reuses them through a small host interface instead of copying them.

## Choose a mode

| Mode            | Factory                                     | Where Spiegel runs                   |
| --------------- | ------------------------------------------- | ------------------------------------ |
| In-process SDK  | `createTasklogSdk({ db, host, ports })`     | Inside the host Worker, same D1      |
| Service binding | `createTasklogRemote({ binding, host })`    | A separate Spiegel Worker, RPC       |
| Remote MCP      | `createTasklogRemote({ url, token, host })` | A separate Spiegel Worker over HTTPS |

The in-process SDK needs the Spiegel migrations in the host database. The remote modes talk to a deployed Spiegel Worker; the MCP mode requires HTTPS and sends every write as a proposal.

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

`packages/tasklog-plugin/tests/contract.test.ts` runs the shared scope contract against both the SDK and the service binding with Miniflare D1:

| Check | Property                                                                          |
| ----- | --------------------------------------------------------------------------------- |
| C1    | A principal sees memories of its own audiences and of no other.                   |
| C2    | A memory whose source is restricted is hidden from principals outside the source. |
| C3    | A memory with several sources needs every source to be visible.                   |
| C4    | A card disappears when a member memory is revised.                                |
| C5    | Writes from an agent are proposals and the agent does not see other audiences.    |
| C6    | A source restriction protects memories even when the host transaction rolls back. |
| C7    | A restricted link principal receives no memories.                                 |

A second test checks that the user status triggers invalidate external copies. Run them with `bun test packages/tasklog-plugin`.

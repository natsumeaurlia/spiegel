import { spawnSync } from "node:child_process";
import {
  defaultPrivacy,
  redactText,
  type RetainInput,
  type RetainResult,
} from "@natsumeaurlia/spiegel-core";

export interface GitIndexOptions {
  repoDir: string;
  scope: string;
  diff?: boolean;
  maxCommits?: number;
  call: (path: string, body: unknown) => Promise<RetainResult>;
  scrub?: (text: string) => string;
  /** Keep names and dates in the text; credentials always go. */
  personal?: boolean;
}

export interface GitIndexReport {
  repoId: string;
  scanned: number;
  created: number;
  duplicates: number;
  held: number;
  includeDiff: boolean;
}

function runGit(
  cwd: string,
  args: string[],
  input?: string,
): { ok: boolean; stdout: string } {
  const res = spawnSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout ?? "",
  };
}

export function readRootCommitId(repoDir: string): string {
  const res = runGit(repoDir, ["rev-list", "--max-parents=0", "HEAD"]);
  if (!res.ok) throw Error("Not a git repository or no commits found");
  const root = res.stdout.trim().split("\n")[0]?.trim();
  if (!root) throw Error("No root commit found");
  return root;
}

export interface GitCommitRecord {
  sha: string;
  patchId: string;
  date: string;
  subject: string;
  body: string;
  diff?: string;
}

/**
 * Reads git commit metadata without author or committer names/emails,
 * computes stable patch-id deduplication keys, and omits diffs unless opted in.
 */
export function readGitCommits(
  repoDir: string,
  opts: { maxCommits?: number; diff?: boolean } = {},
): GitCommitRecord[] {
  const max = Math.max(1, Math.min(opts.maxCommits ?? 100, 1000));
  // Strict format excludes %an, %ae, %cn, %ce so personal identifiers never leave the repo.
  const log = runGit(repoDir, [
    "log",
    `-n`,
    String(max),
    "--format=%H%x1f%aI%x1f%s%x1f%b%x1e",
  ]);
  if (!log.ok) throw Error("Failed to read git log");
  const records: GitCommitRecord[] = [];
  const seen = new Set<string>();
  for (const chunk of log.stdout.split("\x1e")) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const [sha = "", date = "", subject = "", body = ""] =
      trimmed.split("\x1f");
    if (!sha) continue;
    const patchRes = runGit(repoDir, ["show", "--format=", "--patch", sha]);
    let patchId = sha;
    if (patchRes.ok && patchRes.stdout.trim()) {
      const pid = runGit(repoDir, ["patch-id", "--stable"], patchRes.stdout);
      const parsed = pid.stdout.trim().split(/\s+/)[0];
      if (pid.ok && parsed) patchId = parsed;
    }
    if (seen.has(patchId)) continue;
    seen.add(patchId);
    records.push({
      sha,
      patchId,
      date: date.trim(),
      subject: subject.trim(),
      body: body.trim(),
      ...(opts.diff && patchRes.ok
        ? { diff: patchRes.stdout.slice(0, 8000) }
        : {}),
    });
  }
  return records;
}

export async function indexGit(opts: GitIndexOptions): Promise<GitIndexReport> {
  const repoId = readRootCommitId(opts.repoDir);
  const commits = readGitCommits(opts.repoDir, {
    maxCommits: opts.maxCommits,
    diff: !!opts.diff,
  });
  const privacy = defaultPrivacy(undefined, { personal: opts.personal });
  const baseTerms = await privacy.terms();
  let created = 0;
  let duplicates = 0;
  let held = 0;

  for (const c of commits) {
    const rawText = [
      `commit ${c.subject}`,
      c.body,
      ...(opts.diff && c.diff ? ["```diff\n" + c.diff + "\n```"] : []),
    ]
      .filter(Boolean)
      .join("\n\n");
    const redacted = redactText(rawText, {
      members: baseTerms.names,
      private: baseTerms.privateTerms,
      personal: opts.personal,
    });
    if (redacted.state === "held") {
      held++;
      // Never transmit raw held text; record only redacted placeholder metadata if clean.
      continue;
    }
    const text = opts.scrub ? opts.scrub(redacted.text) : redacted.text;
    const key = `git:${repoId}:${c.patchId}`;
    const input: RetainInput = {
      scope: opts.scope,
      kind: "observation",
      title: c.subject.slice(0, 120),
      body: text,
      mentionedAt: c.date || undefined,
      idempotencyKey: key,
      tags: ["git-commit", `repo:${repoId.slice(0, 12)}`],
      source: {
        ref: key,
        type: "commit",
        version: c.patchId,
      },
    };
    const res = await opts.call("retain", input);
    if (res.created === 0) duplicates++;
    else created++;
  }

  return {
    repoId,
    scanned: commits.length,
    created,
    duplicates,
    held,
    includeDiff: !!opts.diff,
  };
}

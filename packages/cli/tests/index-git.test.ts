import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RetainInput, RetainResult } from "@natsumeaurlia/spiegel-core";
import { indexGit } from "../src/git";

function git(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

test("indexGit strips author/email, omits diffs by default, dedupes cherry-picks, holds secrets, and inserts 0 on rerun", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spiegel-git-"));
  try {
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.name", "Secret Author Name"]);
    git(dir, ["config", "user.email", "author.secret@example.com"]);

    writeFileSync(join(dir, "app.ts"), "export const timeout = 5000;\n");
    git(dir, ["add", "app.ts"]);
    git(dir, ["commit", "-m", "feat: set timeout to 5s"]);

    // Duplicate patch via branch + cherry-pick (different SHA, identical patch-id).
    git(dir, ["checkout", "-b", "dup"]);
    writeFileSync(join(dir, "feature.ts"), "export const retryLimit = 3;\n");
    git(dir, ["add", "feature.ts"]);
    git(dir, ["commit", "-m", "feat: add retry limit"]);
    const dupSha = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["checkout", "main"]);
    git(dir, ["cherry-pick", dupSha]);

    // Commit containing a redactable API key — must be redacted before leaving the machine.
    writeFileSync(join(dir, "key.txt"), "note\n");
    git(dir, ["add", "key.txt"]);
    const rawSecret = "sk-" + "A1b2C3d4".repeat(4);
    git(dir, ["commit", "-m", "chore: rotate " + rawSecret]);

    // Commit containing an unremoved private identifier number — must be held locally.
    writeFileSync(join(dir, "secret.txt"), "note2\n");
    git(dir, ["add", "secret.txt"]);
    git(dir, ["commit", "-m", "chore: ticket ref 91234567890123"]);

    const seen = new Set<string>();
    const sent: RetainInput[] = [];
    const mockCall = async (
      _path: string,
      body: unknown,
    ): Promise<RetainResult> => {
      const input = body as RetainInput;
      sent.push(input);
      const key = input.idempotencyKey ?? "";
      const isNew = !seen.has(key);
      if (isNew) seen.add(key);
      return {
        memories: [
          {
            id: seen.size,
            version: 1,
            status: "approved",
            scope: input.scope,
            lifecycle: "current",
          },
        ],
        created: isNew ? 1 : 0,
        unchanged: isNew ? 0 : 1,
        superseded: 0,
        privacy_state: "clean",
        injection_review: false,
        forced_scope: null,
        queued: [],
      };
    };

    const first = await indexGit({
      repoDir: dir,
      scope: "space",
      call: mockCall,
    });
    expect(first.created).toBe(3);
    expect(first.held).toBe(1);
    expect(first.includeDiff).toBe(false);
    expect(
      sent.every(
        (item) =>
          !item.body.includes("Secret Author Name") &&
          !item.body.includes("author.secret@example.com") &&
          !item.body.includes(rawSecret) &&
          !item.body.includes("91234567890123") &&
          !item.body.includes("```diff") &&
          item.source?.type === "commit" &&
          item.kind === "observation",
      ),
    ).toBe(true);

    // Second run: 0 new items.
    const second = await indexGit({
      repoDir: dir,
      scope: "space",
      call: mockCall,
    });
    expect(second.created).toBe(0);
    expect(second.duplicates).toBe(3);
    expect(second.held).toBe(1);

    // A personal memory keeps the number that was held, and still not the key.
    sent.length = 0;
    const own = await indexGit({
      repoDir: dir,
      scope: "space",
      call: mockCall,
      personal: true,
    });
    expect(own.held).toBe(0);
    const bodies = sent.map((item) => item.body).join("\n");
    expect(bodies).toContain("91234567890123");
    expect(bodies).not.toContain(rawSecret);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // It starts git some thirty times, which a busy machine takes seconds for.
}, 20_000);

/**
 * S3 cold-wake latency & read driver (throwaway Free account ONLY).
 * Protocol: 20 cells x 100k compact vector rows, >= 15s idle gap, 200 wakes.
 * Pass gate: same-region RTT p95 <= 150 ms AND wake rowsRead <= 50.
 */

export interface WakeSample {
  cell: number;
  rttMs: number;
  wakeRowsRead: number;
  ok: boolean;
  cold?: boolean;
}

export function summarizeWakes(samples: readonly WakeSample[]) {
  const rtts = samples.map((s) => s.rttMs).sort((a, b) => a - b);
  const reads = samples.map((s) => s.wakeRowsRead).sort((a, b) => a - b);
  const p95 = (xs: readonly number[]) =>
    xs.length ? xs[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))] : 0;
  const rttP95Ms = p95(rtts);
  const maxWakeRowsRead = reads.length ? reads[reads.length - 1] : 0;
  const errors = samples.filter((s) => !s.ok).length;
  const coldSamples = samples.filter((s) => s.cold === true).length;
  return {
    samples: samples.length,
    coldSamples,
    errors,
    rttP95Ms,
    maxWakeRowsRead,
    pass:
      samples.length >= 200 &&
      coldSamples === samples.length &&
      errors === 0 &&
      rttP95Ms <= 150 &&
      maxWakeRowsRead <= 50,
  };
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main() {
  const endpoint = parseArg("--endpoint");
  const confirmed = process.argv.includes("--confirm-throwaway-account");
  if (!endpoint || !confirmed) {
    console.error(
      "Refusing live S3 cold-wake run: pass --endpoint <throwaway-url> and --confirm-throwaway-account.",
    );
    process.exit(1);
  }
  const cells = Number(parseArg("--cells") ?? 20);
  const wakes = Number(parseArg("--wakes") ?? 200);
  const idleMs = Math.max(15_000, Number(parseArg("--idle-ms") ?? 15_000));
  const samples: WakeSample[] = [];
  let lastRound = 0;

  for (let i = 0; i < wakes; i++) {
    const cell = i % cells;
    if (cell === 0 && lastRound > 0)
      await new Promise((resolve) => setTimeout(resolve, idleMs));
    if (cell === 0) lastRound += 1;
    const t0 = performance.now();
    const res = await fetch(
      `${endpoint.replace(/\/+$/, "")}/wake?cell=s3-${cell}`,
    );
    const rttMs = performance.now() - t0;
    const body = res.ok
      ? ((await res.json()) as { rowsRead?: number; cold?: boolean })
      : { rowsRead: Infinity, cold: false };
    samples.push({
      cell,
      rttMs,
      wakeRowsRead: body.rowsRead ?? Infinity,
      ok: res.ok,
      cold: body.cold === true,
    });
  }
  const summary = summarizeWakes(samples);
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.pass) process.exit(1);
}

if (import.meta.main) await main();

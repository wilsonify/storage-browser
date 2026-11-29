// Presigning benchmark, served only by the development entry.
//
// Measures whole-page presigning (default 48 URLs) inside workerd, so the cost
// is compared against the Workers Free 10 ms CPU budget in the real runtime.
// It also serves as a regression guard: if a change to the signer doubles the
// per-page cost, `npm run bench:presign` shows it.
//
// The credentials are AWS's public documentation example values: they sign
// URLs and never contact S3.

import { createPresigner } from "./presign/index.mjs";

export const BENCH_PATH = "/__bench/presign";

const BENCH_BUCKET = "photo-browser-bench";
const BENCH_REGION = "us-east-1";
const BENCH_CREDENTIALS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
const FIXED_NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export async function benchRequest(request) {
  const url = new URL(request.url);
  const count = clamp(Number.parseInt(url.searchParams.get("n") || "", 10) || 48, 1, 200);
  const runs = clamp(Number.parseInt(url.searchParams.get("runs") || "", 10) || 7, 1, 25);

  const presigner = createPresigner({
    bucket: BENCH_BUCKET,
    region: BENCH_REGION,
    credentials: BENCH_CREDENTIALS,
    now: () => FIXED_NOW,
  });

  const keys = Array.from({ length: count }, (_, index) => `photos/2024/IMG_${String(index).padStart(4, "0")}.JPG`);

  // Warm up: the first call derives the signing key that a page pays once.
  await presigner.presignGet(keys[0]);

  const samples = [];
  for (let run = 0; run < runs; run += 1) {
    const started = performance.now();
    for (const key of keys) await presigner.presignGet(key);
    samples.push(performance.now() - started);
  }

  const results = {
    count,
    runs,
    implementations: {
      signedUrls: {
        medianMs: Number(median(samples).toFixed(3)),
        minMs: Number(Math.min(...samples).toFixed(3)),
        maxMs: Number(Math.max(...samples).toFixed(3)),
        samplesMs: samples.map((value) => Number(value.toFixed(3))),
      },
    },
  };

  return new Response(JSON.stringify(results, null, 2), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

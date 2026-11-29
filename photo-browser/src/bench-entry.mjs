// Presigning benchmark, served only by the development entry.
//
// Compares whole-page presigning (default 48 URLs) of two candidates inside
// workerd, with the same keys and the same warm-up for both, so the result is
// measured against the Workers Free 10 ms CPU budget in the runtime that ships.
//
// This is a comparison harness, not a shipped path: `src/dev-entry.mjs` is the
// only module that imports this file, and no wrangler config points at that
// entry, so neither the benchmark nor the SDK presigner can enter the production
// bundle. `scripts/check-deploy.mjs` asserts that on the built bundle.
//
// The credentials are AWS's public documentation example values: they sign
// URLs and never contact S3.

import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { createPresigner } from "./presign/index.mjs";

export const BENCH_PATH = "/__bench/presign";

const BENCH_BUCKET = "photo-browser-bench";
const BENCH_REGION = "us-east-1";
const BENCH_EXPIRES_IN = 900;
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

function stats(samples) {
  return {
    medianMs: Number(median(samples).toFixed(3)),
    minMs: Number(Math.min(...samples).toFixed(3)),
    maxMs: Number(Math.max(...samples).toFixed(3)),
    samplesMs: samples.map((value) => Number(value.toFixed(3))),
  };
}

async function measure(presign, keys, runs) {
  // Warm up: the first call derives the signing key that a page pays once.
  await presign(keys[0]);

  const samples = [];
  for (let run = 0; run < runs; run += 1) {
    const started = performance.now();
    for (const key of keys) await presign(key);
    samples.push(performance.now() - started);
  }
  return stats(samples);
}

export async function benchRequest(request) {
  const url = new URL(request.url);
  const count = clamp(Number.parseInt(url.searchParams.get("n") || "", 10) || 48, 1, 200);
  const runs = clamp(Number.parseInt(url.searchParams.get("runs") || "", 10) || 7, 1, 25);

  const keys = Array.from({ length: count }, (_, index) => `photos/2024/IMG_${String(index).padStart(4, "0")}.JPG`);

  const customPresigner = createPresigner({
    bucket: BENCH_BUCKET,
    region: BENCH_REGION,
    credentials: BENCH_CREDENTIALS,
    now: () => FIXED_NOW,
  });
  const sdkClient = new S3Client({ region: BENCH_REGION, credentials: BENCH_CREDENTIALS });

  const implementations = {
    custom: await measure(
      (key) => customPresigner.presignGet(key, { expiresIn: BENCH_EXPIRES_IN }),
      keys,
      runs,
    ),
    sdk: await measure(
      (key) =>
        getSignedUrl(sdkClient, new GetObjectCommand({ Bucket: BENCH_BUCKET, Key: key }), {
          expiresIn: BENCH_EXPIRES_IN,
        }),
      keys,
      runs,
    ),
  };

  const results = { count, runs, implementations };

  return new Response(JSON.stringify(results, null, 2), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

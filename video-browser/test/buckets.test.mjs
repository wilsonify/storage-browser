import test from "node:test";
import assert from "node:assert/strict";

import {
  BucketConfigError,
  labelFor,
  parseBucketList,
  resolveBucketConfig,
  validateBucketName,
} from "../src/buckets.mjs";

const TELE = { alias: "tele", bucket: "064592191516-tele", label: "Tele" };
const MOV = { alias: "mov", bucket: "064592191516-mov", label: "Mov" };

test("a bucket name is accepted only in S3's own shape", () => {
  assert.equal(validateBucketName("my-video-bucket"), "my-video-bucket");
  assert.equal(validateBucketName("a"), "a");
  assert.equal(validateBucketName("064592191516-tele"), "064592191516-tele");
  for (const bad of ["My-Bucket", "with/slash", "with\\slash", " padded", "trailing ", "", null, 7]) {
    assert.throws(() => validateBucketName(bad), /Invalid bucket/, String(bad));
  }
});

test("an alias becomes a display label", () => {
  assert.equal(labelFor("tele"), "Tele");
  assert.equal(labelFor("mov"), "Mov");
  assert.equal(labelFor("a"), "A");
});

test("BUCKETS parses alias=bucket pairs in order", () => {
  assert.deepEqual(parseBucketList("tele=064592191516-tele,mov=064592191516-mov"), [TELE, MOV]);
  assert.deepEqual(parseBucketList(" tele = 064592191516-tele "), [TELE]);
  assert.deepEqual(parseBucketList("tele=my-bucket"), [{ alias: "tele", bucket: "my-bucket", label: "Tele" }]);
});

test("BUCKETS refuses an ambiguous or malformed map", () => {
  const cases = [
    ["", /BUCKETS is not set/],
    ["   ", /BUCKETS is not set/],
    [undefined, /BUCKETS is not set/],
    ["tele=one,,mov=two", /empty entry/],
    ["tele=one,mov=two,", /empty entry/],
    ["tele", /not alias=bucket/],
    ["=064592191516-tele", /empty alias/],
    ["tele=", /empty bucket name/],
    ["Tele=one", /lowercase letters, digits or hyphens/],
    ["tele_one=one-bucket", /lowercase letters, digits or hyphens/],
    ["tele-=one-bucket", /lowercase letters, digits or hyphens/],
    [`${"a".repeat(25)}=one-bucket`, /lowercase letters, digits or hyphens/],
    ["tele=Bad-Bucket", /Invalid bucket/],
    ["tele=one,tele=two", /lists the alias "tele" twice/],
    ["tele=one-bucket,mov=one-bucket", /lists the bucket "one-bucket" twice/],
  ];

  for (const [value, pattern] of cases) {
    assert.throws(() => parseBucketList(value), pattern, String(value));
  }

  assert.throws(() => parseBucketList("tele"), BucketConfigError);
});

test("the default alias is explicit, or the first entry", () => {
  const derived = resolveBucketConfig({ BUCKETS: "tele=one-bucket,mov=two-bucket" });
  assert.equal(derived.defaultAlias, "tele");
  assert.equal(derived.defaultBucket, "one-bucket");

  const explicit = resolveBucketConfig({ BUCKETS: "tele=one-bucket,mov=two-bucket", DEFAULT_BUCKET_ALIAS: "mov" });
  assert.equal(explicit.defaultAlias, "mov");
  assert.equal(explicit.defaultBucket, "two-bucket");

  const blank = resolveBucketConfig({ BUCKETS: "tele=one-bucket,mov=two-bucket", DEFAULT_BUCKET_ALIAS: "   " });
  assert.equal(blank.defaultAlias, "tele", "a blank override falls back to the first entry");
});

test("a default alias that is not configured fails closed", () => {
  assert.throws(
    () => resolveBucketConfig({ BUCKETS: "tele=one-bucket", DEFAULT_BUCKET_ALIAS: "mov" }),
    /DEFAULT_BUCKET_ALIAS "mov" is not in BUCKETS/,
  );
});

test("the resolved map carries entries, aliases and the allowed set", () => {
  const config = resolveBucketConfig({ BUCKETS: "tele=one-bucket,mov=two-bucket", DEFAULT_BUCKET_ALIAS: "mov" });

  assert.deepEqual(config.entries, [
    { alias: "tele", bucket: "one-bucket", label: "Tele" },
    { alias: "mov", bucket: "two-bucket", label: "Mov" },
  ]);
  assert.equal(config.byAlias.get("tele").bucket, "one-bucket");
  assert.equal(config.byAlias.get("nope"), undefined);
  assert.deepEqual([...config.allowed], ["one-bucket", "two-bucket"]);
  assert.ok(Object.isFrozen(config));
});

test("a one-bucket deployment is still a valid map", () => {
  const config = resolveBucketConfig({ BUCKETS: "only=my-bucket" });
  assert.equal(config.entries.length, 1);
  assert.equal(config.defaultAlias, "only");
  assert.equal(config.defaultBucket, "my-bucket");
});

import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_RULES, exclusionPredicate, filterExcluded, isExcludedKey, normalizePattern, validateRule } from "../src/exclusions.mjs";

const rules = [
  { kind: "segment", pattern: ".git", pattern_norm: ".git" },
  { kind: "prefix", pattern: "keys/", pattern_norm: "keys/" },
];

test("patterns are normalised and wildcards are rejected", () => {
  assert.equal(normalizePattern("prefix", "/Keys/"), "keys/");
  assert.equal(normalizePattern("segment", " .git/ "), ".git");
  assert.equal(normalizePattern("suffix", "PEM"), "pem");
  assert.throws(() => normalizePattern("prefix", ""));
  assert.throws(() => normalizePattern("prefix", "x".repeat(201)));
  assert.throws(() => validateRule("glob", "x"));
});

test("segment rules match at every depth, prefix rules only from the root", () => {
  assert.equal(isExcludedKey(rules, "School/.git/config"), true);
  assert.equal(isExcludedKey(rules, ".git/HEAD"), true);
  assert.equal(isExcludedKey(rules, "School/repo/.git"), true);
  assert.equal(isExcludedKey(rules, "keys/id_rsa"), true);
  assert.equal(isExcludedKey(rules, "KEYS/id_rsa"), true, "matching is case-insensitive");
  assert.equal(isExcludedKey(rules, "School/keys/id_rsa"), false, "prefix rules are rooted");
  assert.equal(isExcludedKey(rules, "School/git-notes.txt"), false);
  assert.equal(isExcludedKey([], "keys/id_rsa"), false);
});

test("suffix rules are literal and case-insensitive", () => {
  const suffixRules = [{ kind: "suffix", pattern: ".pem", pattern_norm: ".pem" }];
  assert.equal(isExcludedKey(suffixRules, "certs/server.PEM"), true);
  assert.equal(isExcludedKey(suffixRules, "certs/server.pem.bak"), false);
});

test("the SQL predicate adds one comparison set per rule and binds parameters", () => {
  const predicate = exclusionPredicate(rules, "d.object_key_norm");
  assert.match(predicate.sql, /^NOT \(/);
  assert.match(predicate.sql, /d\.object_key_norm = \?/);
  assert.match(predicate.sql, /substr\(d\.object_key_norm, 1, \?\) = \?/);
  // segment = 6 parameters, prefix = 2.
  assert.equal(predicate.params.length, 8);

  const empty = exclusionPredicate([], "k");
  assert.equal(empty.sql, "");
  assert.deepEqual(empty.params, []);
});

test("a bounded rule set cannot exhaust D1's parameter limit", () => {
  const many = Array.from({ length: 10 }, (_, index) => ({ kind: "segment", pattern: `.hidden${index}`, pattern_norm: `.hidden${index}` }));
  const predicate = exclusionPredicate(many, "d.object_key_norm");
  assert.equal(predicate.params.length, 60);
  assert.ok(predicate.params.length < 100);
});

test("filterExcluded drops hidden keys and default rules cover git and keys", () => {
  assert.deepEqual(filterExcluded(rules, ["a.pdf", "keys/id_rsa", "b/.git/HEAD"]), ["a.pdf"]);
  assert.deepEqual(DEFAULT_RULES.map((rule) => rule.pattern), [".git", "keys/"]);
  assert.equal(isExcludedKey(DEFAULT_RULES, "keys/private.pem"), true);
});

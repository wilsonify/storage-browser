// Sensitive-prefix exclusion rules.
//
// The archive contains repository metadata (`.git/`) and a private-key prefix
// (`keys/`) that must never be listed, counted, searched or downloaded. Because
// the catalog is a second copy of what lives in the bucket, hiding a prefix has
// to be enforced in every path that can reach a document:
//
//   1. sync      - excluded keys are never inserted, only counted;
//   2. listing   - every list/search query adds the generated SQL predicate;
//   3. direct    - a single-document read re-checks in JavaScript.
//
// Nothing here mutates S3. A rule hides catalog rows; it never deletes objects.

export const RULE_KINDS = ["prefix", "segment", "suffix"];
export const MAX_RULES = 10;
const MAX_PATTERN_LENGTH = 200;

export function normalizePattern(kind, value) {
  let pattern = String(value ?? "").trim().replace(/\\/g, "/");
  if (!pattern) throw new Error("Exclusion pattern is required");
  if (pattern.length > MAX_PATTERN_LENGTH) throw new Error("Exclusion pattern is too long");

  if (kind === "prefix" || kind === "segment") pattern = pattern.replace(/^\/+/, "");
  if (kind === "segment") pattern = pattern.replace(/\/+$/, "");
  if (!pattern) throw new Error("Exclusion pattern is required");
  if (pattern.includes("\0")) throw new Error("Exclusion pattern contains invalid characters");
  // A pattern is a literal, never a glob or a regular expression: `*` would
  // silently widen what is hidden, so it is rejected rather than interpreted
  // (the API enforces that in catalog.mjs before this function runs).
  if (kind === "suffix") pattern = pattern.replace(/^\/+/, "");
  return pattern.toLowerCase();
}

export function validateRule(kind, pattern) {
  if (!RULE_KINDS.includes(kind)) throw new Error(`Invalid exclusion kind: ${kind}`);
  return { kind, pattern: normalizePattern(kind, pattern) };
}

/** True when `key` is hidden by at least one rule. Keys are compared lowercased. */
export function isExcludedKey(rules, key) {
  const normalized = String(key ?? "").replace(/\\/g, "/").toLowerCase();
  if (!normalized) return false;

  for (const rule of rules) {
    // Rows loaded from D1 carry pattern_norm; hand-built rules carry pattern.
    const pattern = (rule.pattern_norm ?? "") || normalizePattern(rule.kind, rule.pattern);
    if (!pattern) continue;

    if (rule.kind === "prefix") {
      if (normalized.startsWith(pattern)) return true;
      continue;
    }

    if (rule.kind === "suffix") {
      if (normalized.endsWith(pattern)) return true;
      continue;
    }

    // segment: the exact key, a leading directory, any inner directory or a
    // trailing directory name.
    if (normalized === pattern) return true;
    if (normalized.startsWith(`${pattern}/`)) return true;
    if (normalized.includes(`/${pattern}/`)) return true;
    if (normalized.endsWith(`/${pattern}`)) return true;
  }

  return false;
}

function ruleKey(rule) {
  return (rule.pattern_norm ?? "") || normalizePattern(rule.kind, rule.pattern);
}

/**
 * Builds `NOT (rule1 OR rule2 ...)` over a column, with bound parameters.
 *
 * D1 limits a LIKE/GLOB pattern to 50 bytes, so every comparison is expressed
 * with substr()/instr() and exact string equality instead. One rule costs at
 * most 6 bound parameters and the rule count is capped, which keeps a listing
 * query inside D1's 100-parameter ceiling.
 */
export function exclusionPredicate(rules, column = "object_key_norm") {
  if (!rules || rules.length === 0) return { sql: "", params: [] };

  const clauses = [];
  const params = [];

  for (const rule of rules.slice(0, MAX_RULES)) {
    const pattern = ruleKey(rule);
    if (!pattern) continue;

    if (rule.kind === "prefix") {
      clauses.push(`(substr(${column}, 1, ?) = ?)`);
      params.push(pattern.length, pattern);
      continue;
    }

    if (rule.kind === "suffix") {
      clauses.push(`(substr(${column}, -?) = ?)`);
      params.push(pattern.length, pattern);
      continue;
    }

    clauses.push(
      `(${column} = ? OR substr(${column}, 1, ?) = ? OR instr(${column}, ?) > 0 OR substr(${column}, -?) = ?)`,
    );
    params.push(pattern, pattern.length + 1, `${pattern}/`, `/${pattern}/`, pattern.length + 1, `/${pattern}`);
  }

  if (!clauses.length) return { sql: "", params: [] };
  return { sql: `NOT (${clauses.join(" OR ")})`, params };
}

/** Strips excluded keys from an already-fetched page (used for folder counts). */
export function filterExcluded(rules, keys) {
  return keys.filter((key) => !isExcludedKey(rules, key));
}

export const DEFAULT_RULES = [
  { kind: "segment", pattern: ".git", note: "Version-control metadata from uploaded folders" },
  { kind: "prefix", pattern: "keys/", note: "Private keys and certificates" },
];

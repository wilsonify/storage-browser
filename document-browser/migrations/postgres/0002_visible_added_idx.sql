-- Sort by "date added" (documents.first_seen_at) was the only listing order with
-- no supporting index: EXPLAIN showed a sequential scan plus a top-N sort on the
-- 5,892-row seed (scripts/explain.mjs). The partial predicate matches every
-- browse query, so the index carries only rows the listing can return.
CREATE INDEX documents_visible_added_idx ON documents(first_seen_at, id)
  WHERE status = 'catalogued' AND NOT is_excluded;

// A D1-compatible handle over a local SQLite file.
//
// Used by the transfer drills and by the capacity spike. It is deliberately
// small: `all`, `query`, `exec` and `close`, with the same placeholder style the
// scripts use. Production D1 access always goes through the Worker adapter.

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const D1_MIGRATION = join(ROOT, "migrations", "d1", "0001_init.sql");

export function sqliteD1(file, { migrate = file === ":memory:" } = {}) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON");
  if (migrate) db.exec(readFileSync(D1_MIGRATION, "utf8"));
  return {
    raw: db,
    all(sql, params = []) {
      return db.prepare(sql).all(...params);
    },
    async query(sql, params = []) {
      const statement = db.prepare(sql);
      if (params.length) statement.run(...params);
      else statement.run();
    },
    exec(sql) {
      db.exec(sql);
    },
    close() {
      db.close();
    },
  };
}

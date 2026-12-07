// Canonical export and import of the eight catalogue tables, in both directions.
//
// The cutover is D1 → PostgreSQL and the rollback after a post-cutover write is
// PostgreSQL → D1. Both directions share this module so the two paths cannot
// drift, and the same code is exercised by test/transfer.test.mjs against a real
// SQLite file and a real PostgreSQL (PGlite) database.
//
// Why a canonical form rather than a row count: `SELECT COUNT(*)` agrees while
// ids, tags, notes or timestamps differ. Every row is normalised here — UTC
// timestamps at millisecond precision, `YYYY-MM-DD` dates, JSON with sorted
// keys, explicit NULLs — then hashed per table. A migration that loses a note or
// shifts a timestamp by an hour produces a different digest.
//
// Drivers are not imported: callers pass a source (`all(sql)`) and a target
// (`query(sql, params)`), so the CLI scripts, the tests and the drills all use
// this file unchanged.

import { createHash } from "node:crypto";

/** Insert order is FK-safe; delete order is its reverse. */
export const TABLES = [
  {
    name: "correspondents",
    columns: ["id", "name", "name_norm", "created_at", "updated_at"],
    timestamps: ["created_at", "updated_at"],
    json: [],
    identity: true,
  },
  {
    name: "document_types",
    columns: ["id", "name", "name_norm", "created_at", "updated_at"],
    timestamps: ["created_at", "updated_at"],
    json: [],
    identity: true,
  },
  {
    name: "exclusion_rules",
    columns: ["id", "kind", "pattern", "pattern_norm", "note", "created_at"],
    timestamps: ["created_at"],
    json: [],
    identity: true,
  },
  {
    name: "documents",
    columns: [
      "id",
      "bucket",
      "object_key",
      "filename",
      "filename_norm",
      "object_key_norm",
      "folder",
      "mime_type",
      "extension",
      "size_bytes",
      "etag",
      "s3_last_modified",
      "doc_date",
      "correspondent_id",
      "document_type_id",
      "status",
      "reviewed_at",
      "generation",
      "is_excluded",
      "first_seen_at",
      "last_seen_at",
      "updated_by",
      "created_at",
      "updated_at",
    ],
    timestamps: ["s3_last_modified", "reviewed_at", "first_seen_at", "last_seen_at", "created_at", "updated_at"],
    dates: ["doc_date"],
    booleans: ["is_excluded"],
    json: [],
    identity: true,
    pgOnly: ["is_excluded"],
    sum: "size_bytes",
  },
  {
    name: "tags",
    columns: ["id", "name", "name_norm", "parent_id", "color", "description", "created_at", "updated_at"],
    timestamps: ["created_at", "updated_at"],
    json: [],
    identity: true,
    selfReference: "parent_id",
  },
  {
    name: "document_tags",
    columns: ["document_id", "tag_id", "created_at"],
    timestamps: ["created_at"],
    json: [],
    identity: false,
  },
  {
    name: "notes",
    columns: ["id", "document_id", "body", "body_norm", "created_by", "created_at", "updated_at"],
    timestamps: ["created_at", "updated_at"],
    json: [],
    identity: true,
  },
  {
    name: "saved_searches",
    columns: ["id", "name", "filter_json", "created_at", "updated_at"],
    timestamps: ["created_at", "updated_at"],
    json: ["filter_json"],
    identity: true,
  },
];

export const SYNC_STATE_COLUMNS = [
  "id",
  "status",
  "cursor",
  "generation",
  "objects_seen",
  "objects_excluded",
  "objects_inserted",
  "objects_updated",
  "objects_missing",
  "pages_completed",
  "started_at",
  "finished_at",
  "error",
  "db_size_bytes",
];

const SYNC_STATE_TIMESTAMPS = ["started_at", "finished_at"];

function tableByName(name) {
  const table = TABLES.find((candidate) => candidate.name === name);
  if (!table) throw new Error(`unknown table ${name}`);
  return table;
}

export function columnsFor(table, target) {
  const spec = tableByName(table);
  return spec.columns.filter((column) => !(target !== "pg" && spec.pgOnly?.includes(column)));
}

// The canonical dump always uses the D1 column set, so a D1 dump and a PG dump
// are directly comparable. PostgreSQL-only derivations (is_excluded) are checked
// against the SQL function instead of being copied around.
export function storageColumns(table) {
  return columnsFor(table, "d1");
}

/** `datetime('now')` has no zone; PostgreSQL normalises to UTC. Both become ISO. */
export function toIso(value) {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const text = String(value).trim();
  const sqlite = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(text);
  const candidate = sqlite ? `${sqlite[1]}T${sqlite[2]}${sqlite[3] || ".000"}Z` : text;
  const parsed = new Date(candidate);
  return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
}

export function toDateOnly(value) {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/** A stable string for jsonb, so key order can never change a digest. */
export function canonicalJson(value) {
  if (value === null || value === undefined) return null;
  const walk = (node) => {
    if (node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(walk);
    return Object.fromEntries(Object.keys(node).sort().map((key) => [key, walk(node[key])]));
  };
  if (typeof value === "string") {
    try {
      return JSON.stringify(walk(JSON.parse(value)));
    } catch {
      return JSON.stringify(value);
    }
  }
  return JSON.stringify(walk(value));
}

function normaliseValue(spec, column, value) {
  if (spec.timestamps?.includes(column)) return toIso(value);
  if (spec.dates?.includes(column)) return toDateOnly(value);
  if (spec.booleans?.includes(column)) return value === null || value === undefined ? null : Boolean(value);
  if (spec.json?.includes(column)) return canonicalJson(value);
  if (value === undefined) return null;
  if (typeof value === "bigint") return Number(value);
  return value;
}

function normaliseRow(spec, row) {
  return storageColumns(spec.name).map((column) => normaliseValue(spec, column, row[column]));
}

/** Reads every table from a source exposing `all(sql)`. */
export async function exportD1(source) {
  const tables = {};
  for (const spec of TABLES) {
    const columns = storageColumns(spec.name);
    const rows = await source.all(`SELECT ${columns.join(", ")} FROM ${spec.name} ORDER BY ${spec.identity ? "id" : columns.join(", ")}`);
    tables[spec.name] = rows.map((row) => normaliseRow(spec, row));
  }
  const state = await source.all(`SELECT ${SYNC_STATE_COLUMNS.join(", ")} FROM sync_state WHERE id = 1`);
  const syncState = state[0]
    ? SYNC_STATE_COLUMNS.map((column) =>
        SYNC_STATE_TIMESTAMPS.includes(column) ? toIso(state[0][column]) : state[0][column] ?? null,
      )
    : null;
  return {
    format: "document-browser-transfer/1",
    source: "d1",
    exportedAt: new Date().toISOString(),
    columns: Object.fromEntries(TABLES.map((spec) => [spec.name, storageColumns(spec.name)])),
    tables,
    syncState,
  };
}

/** Reads every table from the PostgreSQL adapter (`db.many`). */
export async function exportPg(db) {
  const tables = {};
  for (const spec of TABLES) {
    const columns = storageColumns(spec.name);
    const rows = await db.many(`SELECT ${columns.join(", ")} FROM ${spec.name} ORDER BY ${spec.identity ? "id" : columns.join(", ")}`);
    tables[spec.name] = rows.map((row) => normaliseRow(spec, row));
  }
  const state = await db.many(`SELECT ${SYNC_STATE_COLUMNS.join(", ")} FROM sync_state WHERE id = 1`);
  const syncState = state[0]
    ? SYNC_STATE_COLUMNS.map((column) =>
        SYNC_STATE_TIMESTAMPS.includes(column) ? toIso(state[0][column]) : syncStateValue(column, state[0]),
      )
    : null;
  return {
    format: "document-browser-transfer/1",
    source: "pg",
    exportedAt: new Date().toISOString(),
    columns: Object.fromEntries(TABLES.map((spec) => [spec.name, storageColumns(spec.name)])),
    tables,
    syncState,
  };
}

function syncStateValue(column, row) {
  const value = row[column];
  if (value === undefined) return null;
  if (typeof value === "bigint") return Number(value);
  return value;
}

/** Per-table digest, NULL census, id bounds and byte sum. Counts alone prove nothing. */
export function summarise(dump) {
  const summary = {};
  for (const spec of TABLES) {
    const columns = storageColumns(spec.name);
    const rows = dump.tables[spec.name] || [];
    const nulls = Object.fromEntries(columns.map((column) => [column, 0]));
    let minId = null;
    let maxId = null;
    let sum = 0;
    for (const row of rows) {
      columns.forEach((column, index) => {
        if (row[index] === null) nulls[column] += 1;
      });
      if (spec.identity) {
        const id = Number(row[columns.indexOf("id")]);
        minId = minId === null ? id : Math.min(minId, id);
        maxId = maxId === null ? id : Math.max(maxId, id);
      }
      if (spec.sum) sum += Number(row[columns.indexOf(spec.sum)] || 0);
    }
    summary[spec.name] = {
      rows: rows.length,
      sha256: digest(rows),
      nulls,
      minId,
      maxId,
      ...(spec.sum ? { sum } : {}),
    };
  }
  summary.sync_state = {
    sha256: digest([dump.syncState]),
    present: Boolean(dump.syncState),
  };
  return summary;
}

export function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function insertRows(db, spec, rows) {
  if (!rows.length) return;
  const columns = storageColumns(spec.name);
  const tuple = `(${columns.map(() => "?").join(", ")})`;
  const sql = `INSERT INTO ${spec.name} (${columns.join(", ")}) VALUES `;
  // One statement per chunk, under PostgreSQL's 65,535 bound parameters: a
  // full catalogue is a couple of statements instead of thousands of round trips.
  const perStatement = Math.max(1, Math.floor(60000 / columns.length));
  for (let index = 0; index < rows.length; index += perStatement) {
    const chunk = rows.slice(index, index + perStatement);
    await db.query(sql + chunk.map(() => tuple).join(", "), chunk.flat());
  }
}

/** Imports a dump into PostgreSQL inside one transaction. */
export async function importPg(db, dump, { log = () => {} } = {}) {
  const specByName = Object.fromEntries(TABLES.map((spec) => [spec.name, spec]));
  await db.transaction(async (tx) => {
    await tx.query(`TRUNCATE ${TABLES.map((spec) => spec.name).join(", ")}, sync_state RESTART IDENTITY CASCADE`);

    for (const name of ["correspondents", "document_types", "exclusion_rules"]) {
      await insertRows(tx, specByName[name], dump.tables[name] || []);
    }

    if (dump.tables.tags?.length) {
      const tags = dump.tables.tags;
      const parentIndex = specByName.tags.columns.indexOf("parent_id");
      const idIndex = specByName.tags.columns.indexOf("id");
      // A tag may reference a parent that appears later in the file, so parents
      // are attached in a second pass rather than depending on export order.
      await insertRows(tx, specByName.tags, tags.map((row) => row.map((value, index) => (index === parentIndex ? null : value))));
      for (const row of tags) {
        if (row[parentIndex] === null) continue;
        await tx.query("UPDATE tags SET parent_id = ? WHERE id = ?", [row[parentIndex], row[idIndex]]);
      }
    }

    await insertRows(tx, specByName.documents, dump.tables.documents || []);
    // is_excluded is not copied: it is recomputed from the SQL rule function so
    // the flag can never disagree with the imported rules.
    await tx.query("UPDATE documents SET is_excluded = document_key_is_excluded(object_key_norm)");
    await insertRows(tx, specByName.document_tags, dump.tables.document_tags || []);
    await insertRows(tx, specByName.notes, dump.tables.notes || []);
    await insertRows(tx, specByName.saved_searches, dump.tables.saved_searches || []);

    if (dump.syncState) {
      await tx.query(
        `INSERT INTO sync_state (${SYNC_STATE_COLUMNS.join(", ")}) VALUES (${SYNC_STATE_COLUMNS.map(() => "?").join(", ")})`,
        dump.syncState,
      );
    } else {
      await tx.query("INSERT INTO sync_state (id) VALUES (1)");
    }

    // Advance every identity sequence past the imported ids so the next insert
    // does not collide with a migrated row.
    for (const spec of TABLES.filter((candidate) => candidate.identity)) {
      await tx.query(
        `SELECT setval(pg_get_serial_sequence('${spec.name}', 'id'),
           GREATEST((SELECT COALESCE(max(id), 0) FROM ${spec.name}), 1),
           (SELECT max(id) IS NOT NULL FROM ${spec.name}))`,
      );
    }

    for (const spec of TABLES) {
      const imported = (dump.tables[spec.name] || []).length;
      const counted = await tx.one(`SELECT count(*)::int AS total FROM ${spec.name}`);
      if (counted.total !== imported) {
        throw new Error(`${spec.name}: imported ${imported} row(s), database reports ${counted.total}`);
      }
    }
    const mismatches = await tx.one("SELECT count(*)::int AS total FROM documents WHERE is_excluded IS DISTINCT FROM document_key_is_excluded(object_key_norm)");
    if (mismatches.total !== 0) throw new Error(`${mismatches.total} document(s) disagree with the exclusion rules`);

    // The digest, NULL census and FK checks run on the same transaction. A
    // mismatch here rolls the whole import back instead of leaving rows behind.
    const roundTrip = await exportPg(tx);
    const problems = compareSummaries(summarise(dump), summarise(roundTrip));
    const orphans = Object.entries(await foreignKeyOrphans(tx)).filter(([, count]) => count > 0);
    if (orphans.length) problems.push(`foreign-key orphans: ${JSON.stringify(Object.fromEntries(orphans))}`);
    if (problems.length) throw new Error(`import verification failed: ${problems.join("; ")}`);

    log(`imported ${summarise(dump).documents?.rows ?? 0} document(s)`);
  });
}

/** Builds the SQLite statements that replay a dump into D1. */
export function toD1Statements(dump) {
  const lines = ["PRAGMA defer_foreign_keys=TRUE"];
  // SQLite deletes one table per statement, so the reverse FK order is explicit.
  for (const name of [...TABLES.map((spec) => spec.name)].reverse()) lines.push(`DELETE FROM ${name}`);
  lines.push("DELETE FROM sync_state");

  for (const spec of TABLES) {
    const rows = dump.tables[spec.name] || [];
    const columns = storageColumns(spec.name);
    for (const row of rows) {
      lines.push(`INSERT INTO ${spec.name} (${columns.join(", ")}) VALUES (${row.map(sqlLiteral).join(", ")})`);
    }
  }

  if (dump.syncState) {
    lines.push(
      `INSERT INTO sync_state (${SYNC_STATE_COLUMNS.join(", ")}) VALUES (${dump.syncState.map(sqlLiteral).join(", ")})`,
    );
  } else {
    lines.push("INSERT INTO sync_state (id) VALUES (1)");
  }

  // No sqlite_sequence write: SQLite updates the AUTOINCREMENT counter when a
  // row is inserted with an explicit larger rowid, and a system table is exactly
  // what a managed D1 may refuse to let a replay touch.
  return lines;
}

export function toD1Sql(dump) {
  // One transaction, so PRAGMA defer_foreign_keys holds until COMMIT and a
  // re-parented tag can be inserted before the parent row it points at.
  return `BEGIN;\n${toD1Statements(dump).join(";\n")};\nCOMMIT;\n`;
}

export function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** Replays a dump into a target exposing `query(sql, params)` (node:sqlite shim). */
export async function importD1(target, dump, { log = () => {} } = {}) {
  await target.query("BEGIN");
  try {
    for (const statement of toD1Statements(dump)) await target.query(statement);
    await target.query("COMMIT");
  } catch (error) {
    await target.query("ROLLBACK");
    throw error;
  }
  for (const spec of TABLES) {
    const expected = (dump.tables[spec.name] || []).length;
    const actual = Number((await target.all(`SELECT COUNT(*) AS total FROM ${spec.name}`))[0].total);
    if (actual !== expected) throw new Error(`${spec.name}: imported ${expected} row(s), D1 reports ${actual}`);
  }
  log(`imported ${(dump.tables.documents || []).length} document(s) into D1`);
}

/** Rows that point at a parent that is not there. Must be empty in both engines. */
export async function foreignKeyOrphans(db) {
  const queries = {
    documents_correspondent: "SELECT count(*)::int AS n FROM documents d LEFT JOIN correspondents c ON c.id = d.correspondent_id WHERE d.correspondent_id IS NOT NULL AND c.id IS NULL",
    documents_type: "SELECT count(*)::int AS n FROM documents d LEFT JOIN document_types t ON t.id = d.document_type_id WHERE d.document_type_id IS NOT NULL AND t.id IS NULL",
    document_tags_document: "SELECT count(*)::int AS n FROM document_tags dt LEFT JOIN documents d ON d.id = dt.document_id WHERE d.id IS NULL",
    document_tags_tag: "SELECT count(*)::int AS n FROM document_tags dt LEFT JOIN tags t ON t.id = dt.tag_id WHERE t.id IS NULL",
    notes_document: "SELECT count(*)::int AS n FROM notes n LEFT JOIN documents d ON d.id = n.document_id WHERE d.id IS NULL",
    tags_parent: "SELECT count(*)::int AS n FROM tags t LEFT JOIN tags p ON p.id = t.parent_id WHERE t.parent_id IS NOT NULL AND p.id IS NULL",
  };
  const result = {};
  for (const [name, sql] of Object.entries(queries)) {
    const row = await db.one(sql);
    result[name] = Number(row.n);
  }
  return result;
}

/** Compares two summaries and returns every difference, key by key. */
export function compareSummaries(left, right) {
  const problems = [];
  for (const name of Object.keys(left)) {
    const a = left[name];
    const b = right[name];
    if (!b) {
      problems.push(`${name}: missing from the target`);
      continue;
    }
    if (a.sha256 !== b.sha256) problems.push(`${name}: sha256 differs (${a.rows} vs ${b.rows} rows)`);
    if (a.rows !== b.rows) problems.push(`${name}: row count ${a.rows} vs ${b.rows}`);
    if ("sum" in a && a.sum !== b.sum) problems.push(`${name}: sum ${a.sum} vs ${b.sum}`);
    if (a.minId !== b.minId || a.maxId !== b.maxId) problems.push(`${name}: id bounds ${a.minId}..${a.maxId} vs ${b.minId}..${b.maxId}`);
    for (const column of Object.keys(a.nulls || {})) {
      if ((a.nulls[column] || 0) !== (b.nulls?.[column] || 0)) {
        problems.push(`${name}.${column}: NULL count ${a.nulls[column]} vs ${b.nulls?.[column]}`);
      }
    }
  }
  return problems;
}

/**
 * Parses the INSERT statements of `wrangler d1 export` output. The export is
 * the only supported remote read (D1 has no JSON export), and it is written in
 * one stable shape: `INSERT INTO "table" VALUES(...);` with SQL literals.
 */
export function parseD1Export(sql) {
  const tables = {};
  let index = 0;
  const lower = sql.toLowerCase();
  while ((index = lower.indexOf("insert into", index)) !== -1) {
    let cursor = index + "insert into".length;
    const readIdentifier = () => {
      while (/\s/.test(sql[cursor])) cursor += 1;
      if (sql[cursor] === '"') {
        const end = sql.indexOf('"', cursor + 1);
        const name = sql.slice(cursor + 1, end);
        cursor = end + 1;
        return name;
      }
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(cursor));
      cursor += match[0].length;
      return match[0];
    };
    const table = readIdentifier();
    // Optional column list.
    let columns = null;
    while (/\s/.test(sql[cursor])) cursor += 1;
    if (sql[cursor] === "(") {
      const end = sql.indexOf(")", cursor);
      columns = sql
        .slice(cursor + 1, end)
        .split(",")
        .map((column) => column.trim().replace(/^"|"$/g, ""));
      cursor = end + 1;
    }
    while (/\s/.test(sql[cursor])) cursor += 1;
    if (lower.slice(cursor, cursor + 6) !== "values") {
      index = cursor;
      continue;
    }
    cursor += 6;
    for (;;) {
      while (/\s/.test(sql[cursor])) cursor += 1;
      if (sql[cursor] !== "(") break;
      const values = [];
      cursor += 1;
      for (;;) {
        while (/\s/.test(sql[cursor])) cursor += 1;
        if (sql[cursor] === "'") {
          let value = "";
          cursor += 1;
          for (;;) {
            if (sql[cursor] === "'" && sql[cursor + 1] === "'") {
              value += "'";
              cursor += 2;
            } else if (sql[cursor] === "'") {
              cursor += 1;
              break;
            } else {
              value += sql[cursor];
              cursor += 1;
            }
          }
          values.push(value);
        } else if (lower.startsWith("null", cursor)) {
          values.push(null);
          cursor += 4;
        } else {
          const match = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(sql.slice(cursor));
          if (!match) throw new Error(`unsupported literal near ${sql.slice(cursor, cursor + 20)}`);
          values.push(Number(match[0]));
          cursor += match[0].length;
        }
        while (/\s/.test(sql[cursor])) cursor += 1;
        if (sql[cursor] === ",") {
          cursor += 1;
          continue;
        }
        if (sql[cursor] === ")") {
          cursor += 1;
          break;
        }
        throw new Error(`unterminated tuple near ${sql.slice(cursor, cursor + 20)}`);
      }
      tables[table] ||= { columns, rows: [] };
      tables[table].rows.push(values);
      while (/\s/.test(sql[cursor])) cursor += 1;
      if (sql[cursor] === ",") {
        cursor += 1;
        continue;
      }
      if (sql[cursor] === ";") cursor += 1;
      break;
    }
    index = cursor;
  }
  return tables;
}

/** Turns parsed export rows into the canonical dump shape. */
export function dumpFromParsed(parsed, { bucket = null, exportedAt = new Date().toISOString() } = {}) {
  const tables = {};
  for (const spec of TABLES) {
    const columns = storageColumns(spec.name);
    const source = parsed[spec.name];
    if (!source) {
      tables[spec.name] = [];
      continue;
    }
    const order = source.columns || columns;
    const positions = columns.map((column) => order.indexOf(column));
    tables[spec.name] = source.rows.map((row) => {
      const record = {};
      columns.forEach((column, index) => {
        record[column] = positions[index] === -1 ? null : row[positions[index]];
      });
      return normaliseRow(spec, record);
    });
  }
  const state = parsed.sync_state;
  let syncState = null;
  if (state?.rows?.[0]) {
    const order = state.columns || SYNC_STATE_COLUMNS;
    const positions = SYNC_STATE_COLUMNS.map((column) => order.indexOf(column));
    syncState = SYNC_STATE_COLUMNS.map((column, index) => {
      const value = positions[index] === -1 ? null : state.rows[0][positions[index]];
      return SYNC_STATE_TIMESTAMPS.includes(column) ? toIso(value) : value ?? null;
    });
  }
  return {
    format: "document-browser-transfer/1",
    source: "d1",
    exportedAt,
    bucket,
    columns: Object.fromEntries(TABLES.map((spec) => [spec.name, storageColumns(spec.name)])),
    tables,
    syncState,
  };
}

// PostgreSQL access for the catalogue.
//
// One `Client` per request: Hyperdrive owns the connection pool, so a driver
// pool or a global client here would only create stale connections. The client
// is opened lazily, so `/api/health` and every S3-only path never touch the
// database, and it is closed in the Worker's finally block.
//
// Statements use `?` placeholders in this codebase and are renumbered to `$n`
// here. That keeps the catalogue SQL readable and removes a class of off-by-one
// parameter bugs. The
// translator only sees statements this repository writes, none of which contain
// a literal question mark (no `jsonb ?` operator is used).
//
// Hyperdrive counts statements, not rows, and Neon bills compute time, so the
// adapter also reports how many statements and how long a request spent in the
// database. The Worker logs that once per API request.

import pg from "pg";
import { ValidationError } from "./http.mjs";

const { Client, types } = pg;

// bigint is used for byte counts and pg_database_size. The catalogue is far
// below 2^53, so a Number keeps the JSON contract intact (pg would otherwise
// return strings and the frontend would format them as "—").
types.setTypeParser(20, (value) => Number(value));
// A calendar date is part of the API contract as `YYYY-MM-DD`; pg's default
// parser would turn it into a local-midnight Date and shift the day.
types.setTypeParser(1082, (value) => value);

const UNAVAILABLE_CODES = new Set([
  "08000",
  "08003",
  "08006",
  "08001",
  "08004",
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
]);

const BUSY_CODES = new Set(["40001", "40P01"]);

export class DatabaseNotConfiguredError extends Error {
  constructor(message = "The HYPERDRIVE binding is missing.") {
    super(message);
    this.name = "DatabaseNotConfiguredError";
    this.status = 503;
  }
}

export class DatabaseUnavailableError extends Error {
  constructor(message = "The catalogue database is unavailable; retry in a moment.") {
    super(message);
    this.name = "DatabaseUnavailableError";
    this.status = 503;
    this.retryAfterSeconds = 5;
  }
}

export class DatabaseBusyError extends Error {
  constructor(message = "The catalogue database is busy; retry in a moment.") {
    super(message);
    this.name = "DatabaseBusyError";
    this.status = 503;
    this.retryAfterSeconds = 2;
  }
}

/** True for a driver/network failure that should surface as a retryable 503. */
export function isDatabaseUnavailable(error) {
  return error instanceof DatabaseUnavailableError || UNAVAILABLE_CODES.has(String(error?.code || ""));
}

/** Renumbers `?` placeholders to Postgres `$n`. */
export function toPgParams(text) {
  let index = 0;
  return String(text).replace(/\?/g, () => `$${++index}`);
}

/** Maps a driver error onto the API's error vocabulary. */
export function translateError(error) {
  if (!error || error instanceof ValidationError) return error;
  if (error instanceof DatabaseUnavailableError || error instanceof DatabaseBusyError) return error;

  const code = String(error.code || "");
  if (code === "23503") return new ValidationError("A referenced record does not exist");
  if (code === "22P02" || code === "22007" || code === "22008") return new ValidationError("Invalid value for a database field");
  if (code === "22001") return new ValidationError("Value is too long");
  if (code === "23502") return new ValidationError("A required value is missing");
  if (BUSY_CODES.has(code)) return new DatabaseBusyError();
  if (UNAVAILABLE_CODES.has(code) || error.name === "TimeoutError") return new DatabaseUnavailableError();
  return error;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Creates a request-scoped database handle.
 *
 * `clientFactory` is the test seam: the PGlite-backed tests return a connected
 * `pg` client without a connection string, while production passes the
 * Hyperdrive connection string.
 */
export function createDb({ connectionString, clientFactory, statementTimeoutMs = 30_000, application_name = "document-browser" } = {}) {
  if (!connectionString && !clientFactory) throw new DatabaseNotConfiguredError();

  const stats = { statements: 0, ms: 0 };
  // A factory-owned client (the tests) belongs to the caller; only a client this
  // handle opened is closed with it.
  const ownsClient = !clientFactory;
  let client = null;
  let connecting = null;
  let closed = false;

  async function openClient() {
    if (clientFactory) {
      const created = await clientFactory();
      return { created, connect: false };
    }
    const created = new Client({
      connectionString,
      connectionTimeoutMillis: 10_000,
      statement_timeout: statementTimeoutMs,
      application_name,
    });
    return { created, connect: true };
  }

  async function connectOnce() {
    const { created, connect } = await openClient();
    try {
      if (connect) await created.connect();
    } catch (error) {
      try {
        await created.end();
      } catch {
        /* the connection never opened */
      }
      throw error;
    }
    return created;
  }

  async function connect() {
    if (client) return client;
    if (connecting) return connecting;
    connecting = (async () => {
      try {
        client = await connectOnce();
      } catch (error) {
        // Neon's free plan suspends compute after five idle minutes. The resume
        // is fast, so one short retry turns most cold-start refusals into a
        // successful request instead of a 503 the user has to repeat.
        if (isDatabaseUnavailable(error)) {
          await sleep(250);
          client = await connectOnce();
        } else {
          throw error;
        }
      }
      return client;
    })();
    try {
      return await connecting;
    } finally {
      connecting = null;
    }
  }

  async function run(text, params) {
    const active = await connect();
    const started = performance.now();
    try {
      return await active.query(toPgParams(text), params);
    } catch (error) {
      throw translateError(error);
    } finally {
      stats.statements += 1;
      stats.ms += performance.now() - started;
    }
  }

  const api = {
    async query(text, params = []) {
      const result = await run(text, params);
      return { rows: result.rows || [], rowCount: Number(result.rowCount ?? result.rows?.length ?? 0) };
    },
    async one(text, params = []) {
      const result = await run(text, params);
      return result.rows?.[0] ?? null;
    },
    async many(text, params = []) {
      const result = await run(text, params);
      return result.rows || [];
    },
    /**
     * Runs `fn` inside one transaction on the request's single connection.
     * Serialization failures and deadlocks are retried once: every transaction
     * in this app is safe to replay because none of them observe outside state.
     */
    async transaction(fn) {
      await connect();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await run("BEGIN", []);
        try {
          const result = await fn(api);
          await run("COMMIT", []);
          return result;
        } catch (error) {
          try {
            await run("ROLLBACK", []);
          } catch {
            /* the connection is already unusable; the original error wins */
          }
          const translated = translateError(error);
          if (translated instanceof DatabaseBusyError && attempt === 0) continue;
          throw translated;
        }
      }
      throw new DatabaseBusyError();
    },
    summary() {
      return { statements: stats.statements, ms: Math.round(stats.ms) };
    },
    async close() {
      if (!ownsClient || !client || closed) return;
      closed = true;
      try {
        await client.end();
      } catch {
        /* closing a broken connection must never mask a response */
      }
    },
  };

  return api;
}

// One place that turns the Hyperdrive binding into node-postgres options.
//
// Hyperdrive hands the Worker a complete connection string (host, port, user,
// password and database) and owns the pool in front of Neon. Nothing else is
// needed: no local pool, no TLS override, no search_path. `application_name`
// makes the Worker visible in `pg_stat_activity`, which the Hyperdrive e2e gate
// uses to prove the pool stays bounded and connections are reused.
//
// The string is validated here, so a malformed binding fails loudly as a 503
// instead of silently dialling somewhere unexpected.

export function createPgConfig(binding, { applicationName = "document-browser" } = {}) {
  const connectionString = typeof binding === "string" ? binding : binding?.connectionString;
  if (typeof connectionString !== "string" || connectionString.trim() === "") {
    const error = new Error("The HYPERDRIVE binding is missing or has no connectionString.");
    error.name = "DatabaseNotConfiguredError";
    error.status = 503;
    throw error;
  }

  try {
    new URL(connectionString);
  } catch {
    const error = new Error("The HYPERDRIVE connection string is not a valid URL.");
    error.name = "DatabaseNotConfiguredError";
    error.status = 503;
    throw error;
  }

  return { connectionString, application_name: applicationName };
}

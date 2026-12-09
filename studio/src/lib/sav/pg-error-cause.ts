/** SAV-217: the Postgres cause of a failed query (Drizzle wraps it in `error.cause`), reduced to its SQLSTATE and constraint
 * name. Never the message, the detail or the parameters: those can carry customer data. */
export function postgresErrorCause(error: unknown): { sqlState?: string; constraint?: string } {
  for (let current: unknown = error, depth = 0; current && typeof current === "object" && depth < 4; current = (current as { cause?: unknown }).cause, depth++) {
    // The postgres driver (pilote postgres) names it `constraint_name`; PGlite and node-postgres name it `constraint`.
    const { code, constraint_name, constraint: named } = current as { code?: unknown; constraint_name?: unknown; constraint?: unknown };
    const constraint = constraint_name ?? named;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code))
      return { sqlState: code, ...(typeof constraint === "string" && /^[a-z0-9_]{1,63}$/i.test(constraint) ? { constraint } : {}) };
  }
  return {};
}

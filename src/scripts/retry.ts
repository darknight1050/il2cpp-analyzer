// Transient failure handling for the long running maintenance scripts.
//
// A rebuild can run for a long time, and any blip - a database restart, a
// dropped TCP connection, a brief ElasticSearch outage - kills the operation
// that happened to be in flight. The pg pool opens a fresh connection for the
// next query, but the query that hit the failure is lost, so each batch gets
// its own bounded retry with exponential backoff.

const TRANSIENT: string[] = [
  // node-postgres
  "Connection terminated",
  "timeout exceeded when trying to connect",
  // MongoDB, still used as the source by migrateFromMongo.js.
  "MongoNetworkError",
  "MongoNotConnectedError",
  "MongoTopologyClosedError",
  "connection closed",
  "connection establishment was cancelled",
  "socket hang up",
  "Topology is closed",
  "server selection",
  "buffering timed out",
  "cursor id",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ConnectionError",
  "TimeoutError",
];

// PostgreSQL SQLSTATEs: class 08 is "connection exception", 57P01-57P03 are
// the server shutting down, crashing, or still starting up. Matched exactly
// against err.code rather than as substrings of the message.
const TRANSIENT_SQLSTATES = new Set<string>([
  "08000",
  "08001",
  "08003",
  "08006",
  "57P01",
  "57P02",
  "57P03",
]);

/** An error as thrown by the database drivers and the ES client. */
interface DriverError {
  name?: string;
  message?: string;
  code?: string;
}

export const isTransient = (error: unknown): boolean => {
  const err = error as DriverError | undefined;
  if (err?.code && TRANSIENT_SQLSTATES.has(err.code)) return true;
  const text = `${err?.name || ""} ${err?.message || ""} ${err?.code || ""}`;
  return TRANSIENT.some((needle) =>
    text.toLowerCase().includes(needle.toLowerCase()),
  );
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs fn, retrying transient failures with exponential backoff. Anything that
 * is not a recognised connectivity failure is rethrown immediately - a genuine
 * bug should surface, not be retried five times.
 *
 * @param label shown in the retry message
 */
export const withRetry = async <T>(
  label: string,
  fn: () => Promise<T>,
  { attempts = 6, baseDelayMs = 1000 } = {},
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts || !isTransient(err)) throw err;
      const delay = baseDelayMs * 2 ** (attempt - 1);
      console.warn(
        `  ${label} failed (${(err as Error).message}); retrying in ${delay}ms ` +
          `[attempt ${attempt}/${attempts - 1}]`,
      );
      await sleep(delay);
    }
  }
};


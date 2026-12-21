import knex, { type Knex } from "knex";
import config = require("../knexfile");

// One knex instance (and so one connection pool) per process, created on first
// use so that importing this module never needs a database.
let db: Knex | undefined;

export const getDb = (): Knex => {
    if (!db) {
        if (!config.connection) throw new Error("POSTGRES_URI is not set!");
        db = knex(config);
    }
    return db;
};

export const close = async (): Promise<void> => {
    if (!db) return;
    const d = db;
    db = undefined;
    await d.destroy();
};

/**
 * Applies any pending migrations from migrations/. Already applied ones are
 * recorded in the knex_migrations table and skipped, so on an up to date
 * database this is a single lookup. Knex takes a lock while it runs, so two
 * processes starting at once cannot both apply the same migration.
 *
 * @returns the names of the migrations applied now
 */
export const migrateLatest = async (): Promise<string[]> => {
    const [, applied] = await getDb().migrate.latest();
    return applied;
};

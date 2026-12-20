const knex = require("knex");
const config = require("../knexfile");

// One knex instance (and so one connection pool) per process, created on first
// use so that requiring this module never needs a database.
let db;

const getDb = () => {
    if (!db) {
        if (!config.connection) throw new Error("POSTGRES_URI is not set!");
        db = knex(config);
    }
    return db;
};

const close = async () => {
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
 */
const migrateLatest = async () => {
    const [, applied] = await getDb().migrate.latest();
    return applied;
};

module.exports = { getDb, close, migrateLatest };

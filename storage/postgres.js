const { Pool } = require("pg");

// PostgreSQL is the source of truth for crashes. ElasticSearch only mirrors
// the searchable subset (see elasticsearch.js) and can always be rebuilt from
// here with `npm run recreateIndex`.

let pool;

const getPool = () => {
    if (!pool) {
        const connectionString = process.env.POSTGRES_URI;
        if (!connectionString) throw new Error("POSTGRES_URI is not set!");
        pool = new Pool({
            connectionString,
            max: Number(process.env.POSTGRES_POOL_SIZE) || 10,
        });
        // An idle pooled connection that the server drops (restart, network
        // blip) emits 'error' on the pool. Without a listener node treats it as
        // an unhandled 'error' event and kills the whole process.
        pool.on("error", (e) =>
            console.error("PostgreSQL idle connection error: " + e.message)
        );
    }
    return pool;
};

// async so that a missing POSTGRES_URI becomes a rejected promise the caller can
// .catch(), not a synchronous throw while a module is still loading.
const query = async (text, params) => getPool().query(text, params);

const close = async () => {
    if (!pool) return;
    const p = pool;
    pool = undefined;
    await p.end();
};

// Compression: large text values are stored out of line (TOAST) and
// compressed. lz4 is much faster than the pglz default at a similar ratio.
//
// crash_id uses the "C" collation so that ordering is plain byte order. That is
// what the keyset pagination in the maintenance scripts relies on, it matches
// how MongoDB ordered string _ids, and it is cheaper to compare than a
// locale-aware collation.
//
// extra holds any fields an old MongoDB document carried that are not columns
// here (the mongoose schema was strict:false), so the migration is lossless.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS crashes (
    crash_id            text COLLATE "C" PRIMARY KEY,
    user_id             text NOT NULL,
    lib_il2cpp_build_id text,
    original            text COMPRESSION lz4 NOT NULL,
    upload_date         timestamptz NOT NULL,
    stacktrace          text COMPRESSION lz4,
    log                 text COMPRESSION lz4,
    game_version        text,
    mods                jsonb,
    backtrace           text COMPRESSION lz4,
    header              text,
    extra               jsonb
);
-- The retention job (deleteOld.js) selects by age.
CREATE INDEX IF NOT EXISTS crashes_upload_date_idx
    ON crashes (upload_date, crash_id);
CREATE INDEX IF NOT EXISTS crashes_user_id_idx ON crashes (user_id);
`;

/** Creates the crashes table and its indexes if they are missing. */
const ensureSchema = () => query(SCHEMA);

module.exports = { getPool, query, close, ensureSchema };

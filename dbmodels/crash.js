const { getDb } = require("../storage/postgres");

// Data access for the crashes table. Crashes are passed around as plain
// camelCase objects - the same shape the API has always returned:
//
//   { crashId, userId, libIl2CppBuildID, original, uploadDate, stacktrace,
//     log, gameVersion, mods: [{ name, version }], backtrace, header }

const TABLE = "crashes";

/** camelCase property -> column. */
const COLUMNS = {
    crashId: "crash_id",
    userId: "user_id",
    libIl2CppBuildID: "lib_il2cpp_build_id",
    original: "original",
    uploadDate: "upload_date",
    stacktrace: "stacktrace",
    log: "log",
    gameVersion: "game_version",
    mods: "mods",
    backtrace: "backtrace",
    header: "header",
};
const JSON_COLUMNS = new Set(["mods"]);
const ALL_COLUMNS = [...Object.values(COLUMNS), "extra"];

/** The columns ElasticSearch needs - everything but the bulky raw traces. */
const INDEX_COLUMNS = [
    "crash_id",
    "user_id",
    "upload_date",
    "log",
    "game_version",
    "mods",
    "backtrace",
    "header",
];

// PostgreSQL text and jsonb cannot hold U+0000, while MongoDB strings and
// uploaded logs can. Inserting one fails the whole statement with "invalid
// byte sequence", so NUL characters are dropped before they reach the driver.
const stripNul = (value) => {
    if (typeof value === "string") return value.replace(/\u0000/g, "");
    if (Array.isArray(value)) return value.map(stripNul);
    if (value && Object.getPrototypeOf(value) === Object.prototype) {
        const result = {};
        for (const [key, v] of Object.entries(value)) {
            result[stripNul(key)] = stripNul(v);
        }
        return result;
    }
    return value;
};

// The pg driver sends a JS array as a PostgreSQL array literal, not as JSON,
// and knex passes values straight through to it - so jsonb values are
// serialized explicitly.
const toJson = (value) =>
    value === undefined || value === null
        ? null
        : JSON.stringify(stripNul(value));

/** API shape -> row object for knex. */
const toRow = (crash) => {
    const row = {};
    for (const [key, column] of Object.entries(COLUMNS)) {
        const value = crash[key];
        row[column] = JSON_COLUMNS.has(column)
            ? toJson(value)
            : value === undefined
              ? null
              : stripNul(value);
    }
    row.extra =
        crash.extra && Object.keys(crash.extra).length > 0
            ? toJson(crash.extra)
            : null;
    return row;
};

/** Row -> API shape. Null columns are left out. */
const rowToCrash = (row) => {
    const crash = { ...(row.extra || {}) };
    for (const [key, column] of Object.entries(COLUMNS)) {
        const value = row[column];
        if (value !== null && value !== undefined) crash[key] = value;
    }
    return crash;
};

/**
 * Inserts crashes in one statement. Rows whose crash_id already exists are
 * skipped, so re-running an interrupted import is safe.
 *
 * @returns {Promise<number>} how many rows were actually inserted
 */
const insertCrashes = async (crashes) => {
    if (crashes.length === 0) return 0;
    const inserted = await getDb()(TABLE)
        .insert(crashes.map(toRow))
        .onConflict("crash_id")
        .ignore()
        .returning("crash_id");
    return inserted.length;
};

/** Inserts one crash. Throws (code 23505) if the id is already taken. */
const insertCrash = (crash) => getDb()(TABLE).insert(toRow(crash));

const findCrashById = async (crashId, { includeOriginal = false } = {}) => {
    const columns = includeOriginal
        ? ALL_COLUMNS
        : ALL_COLUMNS.filter((c) => c !== "original");
    const row = await getDb()(TABLE)
        .select(columns)
        .where("crash_id", String(crashId))
        .first();
    return row ? rowToCrash(row) : null;
};

const crashExists = async (crashId) =>
    (await getDb()(TABLE).select(1).where("crash_id", crashId).first()) !==
    undefined;

/**
 * One page of crashes ordered by id, for keyset pagination. Each page is a
 * separate short query, so nothing stays open while the caller works through
 * it - unlike a cursor, which would pin a connection and a snapshot for hours.
 *
 * @param {string|null} afterId exclusive lower bound, null to start
 * @param {number} limit
 * @param {object} [options]
 * @param {string[]} [options.columns] columns to read, defaults to all
 * @param {(query: import("knex").Knex.QueryBuilder) => void} [options.where]
 *   adds extra conditions to the query
 */
const findCrashesAfter = async (
    afterId,
    limit,
    { columns = ALL_COLUMNS, where } = {}
) => {
    const query = getDb()(TABLE).select(columns);
    // Wrapped in a group, so an orWhere inside cannot escape the id bound.
    if (where) query.where(where);
    if (afterId != null) query.where("crash_id", ">", afterId);
    const rows = await query.orderBy("crash_id").limit(limit);
    return rows.map(rowToCrash);
};

/** Updates the game version and the split stacktrace fields of one crash. */
const updateAnalysis = (crash) =>
    getDb()(TABLE)
        .where("crash_id", crash.crashId)
        .update({
            game_version: stripNul(crash.gameVersion ?? null),
            header: stripNul(crash.header ?? null),
            backtrace: stripNul(crash.backtrace ?? null),
        });

/**
 * Deletes up to `limit` crashes uploaded before `cutoff`, oldest first. One
 * statement selects and deletes, so nothing can change in between.
 *
 * @returns {Promise<{crashId: string, uploadDate: Date}[]>}
 */
const deleteCrashesBefore = async (cutoff, limit) => {
    const db = getDb();
    const oldest = db(TABLE)
        .select("crash_id")
        .where("upload_date", "<", cutoff)
        .orderBy(["upload_date", "crash_id"])
        .limit(limit);
    const rows = await db(TABLE)
        .whereIn("crash_id", oldest)
        .del()
        .returning(["crash_id", "upload_date"]);
    return rows.map(rowToCrash).sort((a, b) => a.uploadDate - b.uploadDate);
};

const countCrashes = async () => {
    const { n } = await getDb()(TABLE).count({ n: "*" }).first();
    // count() is a bigint, which pg returns as a string.
    return Number(n);
};

module.exports = {
    INDEX_COLUMNS,
    rowToCrash,
    insertCrash,
    insertCrashes,
    findCrashById,
    crashExists,
    findCrashesAfter,
    updateAnalysis,
    deleteCrashesBefore,
    countCrashes,
};

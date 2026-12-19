const { query } = require("../storage/postgres");

// Data access for the crashes table. Crashes are passed around as plain
// camelCase objects - the same shape the API has always returned:
//
//   { crashId, userId, libIl2CppBuildID, original, uploadDate, stacktrace,
//     log, gameVersion, mods: [{ name, version }], backtrace, header }

/** camelCase property -> column. Order matches the INSERT column list. */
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
const COLUMN_LIST = [...Object.values(COLUMNS), "extra"];

/** The columns ElasticSearch needs - everything but the bulky raw traces. */
const INDEX_COLUMNS =
    "crash_id, user_id, upload_date, log, game_version, mods, backtrace, header";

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

// node-postgres sends a JS array as a PostgreSQL array literal, not as JSON,
// so jsonb values are serialized explicitly.
const toJsonParam = (value) =>
    value === undefined || value === null
        ? null
        : JSON.stringify(stripNul(value));

const toParams = (crash) => {
    const params = [];
    for (const [key, column] of Object.entries(COLUMNS)) {
        const value = crash[key];
        if (JSON_COLUMNS.has(column)) params.push(toJsonParam(value));
        else params.push(value === undefined ? null : stripNul(value));
    }
    const extra =
        crash.extra && Object.keys(crash.extra).length > 0
            ? crash.extra
            : null;
    params.push(toJsonParam(extra));
    return params;
};

/** Turns a row back into the API shape. Null columns are left out. */
const rowToCrash = (row) => {
    const crash = { ...(row.extra || {}) };
    for (const [key, column] of Object.entries(COLUMNS)) {
        const value = row[column];
        if (value !== null && value !== undefined) crash[key] = value;
    }
    return crash;
};

const placeholders = (rowIndex, width) =>
    "(" +
    Array.from({ length: width }, (_, i) => "$" + (rowIndex * width + i + 1))
        .join(", ") +
    ")";

/**
 * Inserts crashes in one statement. Rows whose crash_id already exists are
 * skipped, so re-running an interrupted import is safe.
 *
 * @returns {Promise<number>} how many rows were actually inserted
 */
const insertCrashes = async (crashes) => {
    if (crashes.length === 0) return 0;
    const width = COLUMN_LIST.length;
    const values = crashes.map((_, i) => placeholders(i, width)).join(", ");
    const result = await query(
        `INSERT INTO crashes (${COLUMN_LIST.join(", ")}) VALUES ${values}
         ON CONFLICT (crash_id) DO NOTHING`,
        crashes.flatMap(toParams)
    );
    return result.rowCount;
};

/** Inserts one crash. Throws (code 23505) if the id is already taken. */
const insertCrash = (crash) =>
    query(
        `INSERT INTO crashes (${COLUMN_LIST.join(", ")})
         VALUES ${placeholders(0, COLUMN_LIST.length)}`,
        toParams(crash)
    );

const findCrashById = async (crashId, { includeOriginal = false } = {}) => {
    const columns = includeOriginal
        ? COLUMN_LIST.join(", ")
        : COLUMN_LIST.filter((c) => c !== "original").join(", ");
    const { rows } = await query(
        `SELECT ${columns} FROM crashes WHERE crash_id = $1`,
        [String(crashId)]
    );
    return rows.length > 0 ? rowToCrash(rows[0]) : null;
};

const crashExists = async (crashId) => {
    const { rowCount } = await query(
        "SELECT 1 FROM crashes WHERE crash_id = $1",
        [crashId]
    );
    return rowCount > 0;
};

/**
 * One page of crashes ordered by id, for keyset pagination. Each page is a
 * separate short query, so nothing stays open while the caller works through
 * it - unlike a cursor, which would pin a connection and a snapshot for hours.
 *
 * @param {string|null} afterId exclusive lower bound, null to start
 * @param {number} limit
 * @param {object} [options]
 * @param {string} [options.columns] SELECT list, defaults to every column
 * @param {string} [options.where] extra SQL condition, no parameters
 */
const findCrashesAfter = async (
    afterId,
    limit,
    { columns = COLUMN_LIST.join(", "), where = "TRUE" } = {}
) => {
    const { rows } = await query(
        `SELECT ${columns} FROM crashes
         WHERE (${where}) AND ($1::text IS NULL OR crash_id > $1)
         ORDER BY crash_id
         LIMIT $2`,
        [afterId, limit]
    );
    return rows.map(rowToCrash);
};

/** Updates the game version and the split stacktrace fields of one crash. */
const updateAnalysis = (crash) =>
    query(
        `UPDATE crashes SET game_version = $2, header = $3, backtrace = $4
         WHERE crash_id = $1`,
        [
            crash.crashId,
            stripNul(crash.gameVersion ?? null),
            stripNul(crash.header ?? null),
            stripNul(crash.backtrace ?? null),
        ]
    );

/**
 * Deletes up to `limit` crashes uploaded before `cutoff`, oldest first.
 *
 * @returns {Promise<{crashId: string, uploadDate: Date}[]>}
 */
const deleteCrashesBefore = async (cutoff, limit) => {
    const { rows } = await query(
        `DELETE FROM crashes WHERE crash_id IN (
             SELECT crash_id FROM crashes
             WHERE upload_date < $1
             ORDER BY upload_date, crash_id
             LIMIT $2)
         RETURNING crash_id, upload_date`,
        [cutoff, limit]
    );
    return rows
        .map(rowToCrash)
        .sort((a, b) => a.uploadDate - b.uploadDate);
};

const countCrashes = async () => {
    const { rows } = await query("SELECT count(*)::bigint AS n FROM crashes");
    return Number(rows[0].n);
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

import type { Knex } from "knex";
import { getDb } from "../storage/postgres";

// Data access for the crashes table. Crashes are passed around as plain
// camelCase objects - the same shape the API has always returned:
//
//   { crashId, userId, libIl2CppBuildID, original, uploadDate, stacktrace,
//     log, gameVersion, mods: [{ name, version }], backtrace, header }

const TABLE = "crashes";

export interface Mod {
    name: string;
    version: string;
}

/**
 * A crash in API shape. Every field but crashId is optional, because queries
 * may read only some columns.
 */
export interface Crash {
    crashId: string;
    userId?: string;
    libIl2CppBuildID?: string;
    original?: string;
    uploadDate?: Date;
    stacktrace?: string;
    log?: string;
    gameVersion?: string;
    mods?: Mod[];
    backtrace?: string;
    header?: string;
    /** Fields from old MongoDB documents that have no column. */
    extra?: Record<string, unknown>;
}

/** A row of the crashes table, as written (jsonb as JSON text) or read. */
interface CrashRow {
    crash_id: string;
    user_id: string | null;
    lib_il2cpp_build_id: string | null;
    original: string | null;
    upload_date: Date | null;
    stacktrace: string | null;
    log: string | null;
    game_version: string | null;
    mods: Mod[] | string | null;
    backtrace: string | null;
    header: string | null;
    extra: Record<string, unknown> | string | null;
}

type Column = keyof CrashRow;

const crashes = () => getDb()<CrashRow>(TABLE);

/** camelCase property -> column. */
const COLUMNS: Record<Exclude<keyof Crash, "extra">, Column> = {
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
const JSON_COLUMNS = new Set<Column>(["mods"]);
const ALL_COLUMNS: Column[] = [...Object.values(COLUMNS), "extra"];

/** The columns ElasticSearch needs - everything but the bulky raw traces. */
export const INDEX_COLUMNS: Column[] = [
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
const stripNul = <T>(value: T): T => {
    if (typeof value === "string")
        return value.replace(/\u0000/g, "") as T;
    if (Array.isArray(value)) return value.map(stripNul) as T;
    if (value && Object.getPrototypeOf(value) === Object.prototype) {
        const result: Record<string, unknown> = {};
        for (const [key, v] of Object.entries(value)) {
            result[stripNul(key)] = stripNul(v);
        }
        return result as T;
    }
    return value;
};

// The pg driver sends a JS array as a PostgreSQL array literal, not as JSON,
// and knex passes values straight through to it - so jsonb values are
// serialized explicitly.
const toJson = (value: unknown): string | null =>
    value === undefined || value === null
        ? null
        : JSON.stringify(stripNul(value));

/** API shape -> row object for knex. */
const toRow = (crash: Crash): CrashRow => {
    const row: Record<string, unknown> = {};
    for (const [key, column] of Object.entries(COLUMNS)) {
        const value = crash[key as keyof typeof COLUMNS];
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
    return row as unknown as CrashRow;
};

/** Row -> API shape. Null columns are left out. */
export const rowToCrash = (row: Partial<CrashRow>): Crash => {
    // Read rows have jsonb parsed, so extra is an object here.
    const crash: Record<string, unknown> = {
        ...((row.extra as Record<string, unknown> | null) || {}),
    };
    for (const [key, column] of Object.entries(COLUMNS)) {
        const value = row[column];
        if (value !== null && value !== undefined) crash[key] = value;
    }
    return crash as unknown as Crash;
};

/**
 * Inserts crashes in one statement. Rows whose crash_id already exists are
 * skipped, so re-running an interrupted import is safe.
 *
 * @returns {Promise<number>} how many rows were actually inserted
 */
export const insertCrashes = async (list: Crash[]): Promise<number> => {
    if (list.length === 0) return 0;
    const inserted = await crashes()
        .insert(list.map(toRow))
        .onConflict("crash_id")
        .ignore()
        .returning("crash_id");
    return inserted.length;
};

/** Inserts one crash. Throws (code 23505) if the id is already taken. */
export const insertCrash = async (crash: Crash): Promise<void> => {
    await crashes().insert(toRow(crash));
};

export const findCrashById = async (
    crashId: string,
    { includeOriginal = false } = {}
): Promise<Crash | null> => {
    const columns = includeOriginal
        ? ALL_COLUMNS
        : ALL_COLUMNS.filter((c) => c !== "original");
    const row = await crashes()
        .select(columns)
        .where("crash_id", String(crashId))
        .first();
    return row ? rowToCrash(row) : null;
};

export const crashExists = async (crashId: string): Promise<boolean> =>
    (await crashes().select("crash_id").where("crash_id", crashId).first()) !==
    undefined;

/**
 * One page of crashes ordered by id, for keyset pagination. Each page is a
 * separate short query, so nothing stays open while the caller works through
 * it - unlike a cursor, which would pin a connection and a snapshot for hours.
 *
 * @param afterId exclusive lower bound, null to start
 * @param options.columns columns to read, defaults to all
 * @param options.where adds extra conditions to the query
 */
export const findCrashesAfter = async (
    afterId: string | null,
    limit: number,
    {
        columns = ALL_COLUMNS,
        where,
    }: {
        columns?: Column[];
        where?: (query: Knex.QueryBuilder) => void;
    } = {}
): Promise<Crash[]> => {
    const query = crashes().select(columns);
    // Wrapped in a group, so an orWhere inside cannot escape the id bound.
    if (where) query.where(where);
    if (afterId != null) query.where("crash_id", ">", afterId);
    const rows: Partial<CrashRow>[] = await query
        .orderBy("crash_id")
        .limit(limit);
    return rows.map(rowToCrash);
};

/** Updates the game version and the split stacktrace fields of one crash. */
export const updateAnalysis = async (crash: Crash): Promise<void> => {
    await crashes()
        .where("crash_id", crash.crashId)
        .update({
            game_version: stripNul(crash.gameVersion ?? null),
            header: stripNul(crash.header ?? null),
            backtrace: stripNul(crash.backtrace ?? null),
        });
};

/**
 * Deletes up to `limit` crashes uploaded before `cutoff`, oldest first. One
 * statement selects and deletes, so nothing can change in between.
 *
 */
export const deleteCrashesBefore = async (
    cutoff: Date,
    limit: number
): Promise<Crash[]> => {
    const oldest = crashes()
        .select("crash_id")
        .where("upload_date", "<", cutoff)
        .orderBy(["upload_date", "crash_id"])
        .limit(limit);
    const rows: Partial<CrashRow>[] = await crashes()
        .whereIn("crash_id", oldest)
        .del()
        .returning(["crash_id", "upload_date"]);
    return rows
        .map(rowToCrash)
        .sort((a, b) => a.uploadDate!.getTime() - b.uploadDate!.getTime());
};

export const countCrashes = async (): Promise<number> => {
    const result = await crashes().count({ n: "*" }).first();
    const n = result?.n ?? 0;
    // count() is a bigint, which pg returns as a string.
    return Number(n);
};

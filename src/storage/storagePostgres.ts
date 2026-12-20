import type { estypes } from "@elastic/elasticsearch";
import {
    analyzeStacktrace,
    getBeatsaberVersionFromBuildId,
    getBeatsaberVersionFromStacktrace,
    splitStacktrace,
    type AnalyzedStacktrace,
} from "../analyzer";
import { migrateLatest } from "./postgres";
import * as Crash from "../dbmodels/crash";
import { ensureIndex, indexCrash, search } from "./elasticsearch";

/** Query parameters of /api/crashes. All arrive as strings. */
export interface CrashFilter {
    limit?: number | string;
    userId?: string;
    search?: string;
    /** 0 - All, 1 - Last 24h, 7 - Last week, 30 - Last month, 365 - Last year */
    date?: number | string;
    version?: string;
}

/** A search result: the crash fields the crash list shows. */
export interface CrashSummary {
    userId: string | undefined;
    crashId: string | undefined;
    uploadDate: string | Date | undefined;
    gameVersion: string | undefined;
}

/** The body of /api/upload, after validateUpload accepted it. */
export interface CrashUpload {
    userId: string;
    stacktrace: string;
    log?: string | number | boolean | null;
    libIl2CppBuildID?: string | number | boolean | null;
    gameVersion?: string | number | boolean | null;
    mods?: Record<string, unknown>[] | null;
}

// Applies pending migrations from migrations/. On an up to date database this
// only reads the knex_migrations table.
migrateLatest()
    .then((applied) =>
        console.log(
            "PostgreSQL schema ready." +
                (applied.length > 0 ? " Applied: " + applied.join(", ") : "")
        )
    )
    .catch((e) => console.log("PostgreSQL migration failed: " + e.message));

// Make sure the crash index exists with our mapping before the first search.
ensureIndex().catch((e) =>
    console.log("ElasticSearch index setup failed: " + e.message)
);

const defaultLimit = 200;

//https://stackoverflow.com/a/1349426
const randomID = (length: number): string => {
    let result = "";
    let characters =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let charactersLength = characters.length;
    for (let i = 0; i < length; i++) {
        result += characters.charAt(
            Math.floor(Math.random() * charactersLength)
        );
    }
    return result;
};

const getAvailableID = async (): Promise<string> => {
    let id;
    do {
        id = randomID(4);
    } while (await Crash.crashExists(id));
    return id;
};

export const getCrashes = async (
    filter: CrashFilter
): Promise<CrashSummary[]> => {
    let limit = filter.limit || defaultLimit;
    let userId = filter.userId;
    let searchQuery = filter.search;
    // `| 0` turns the query string into an integer (NaN and junk become 0).
    let dateLimit = Number(filter.date) | 0;
    let version = filter.version || "all";

    // Check all values for null
    let isNull = {
        limit: limit == defaultLimit,
        userId: userId === undefined || userId === "",
        searchQuery: searchQuery === undefined || searchQuery === "",
        dateLimit: dateLimit == 0,
        version: version === "all",
    };

    // Fix types from the query string
    if (typeof limit !== "number") {
        limit = parseInt(limit);
    }

    // Fix invalid values for date
    if (dateLimit > 365 || dateLimit < 0) {
        dateLimit = 0;
    }

    // Build search params
    let SearchParams: {
        size: number;
        sort: estypes.Sort;
        query: {
            bool: {
                must: estypes.QueryDslQueryContainer[];
                filter: estypes.QueryDslQueryContainer[];
            };
        };
    } = {
        size: limit,
        sort: [{ uploadDate: { order: "desc", mode: "max" } }],
        query: {
            bool: {
                must: [],
                filter: [],
            },
        },
    };

    if (!isNull.searchQuery) {
        SearchParams.query.bool.must.push({
            query_string: {
                fields: ["backtrace", "header", "mods.*", "log"],
                query: searchQuery!,
            },
        });
    }

    // Filter by user id
    if (!isNull.userId) {
        SearchParams.query.bool.filter.push({
            term: { userId: userId!.toLowerCase() },
        });
    }

    // Filter by game version
    if (!isNull.version) {
        SearchParams.query.bool.filter.push({
            term: { gameVersion: version.toLowerCase() },
        });
    }

    // Filter by date limit
    if (!isNull.dateLimit) {
        SearchParams.query.bool.filter.push({
            range: { uploadDate: { gte: "now-" + dateLimit + "d" } },
        });
    }

    // ES Search. The v8+ client returns the response body directly, so there
    // is no .body wrapper to unpack any more.
    let searchResult = await search(SearchParams);
    // Remove not needed fields from result and map fields from ElasticSearch to the API shape
    return searchResult.hits.hits.map((hit) => ({
        userId: hit._source?.userId,
        crashId: hit._id,
        uploadDate: hit._source?.uploadDate,
        gameVersion: hit._source?.gameVersion,
    }));
};

export const getCrash = (crashId: string, includeOriginal = false) =>
    Crash.findCrashById(crashId, { includeOriginal });

const storeCrash = async (crashId: string, crash: CrashUpload): Promise<void> => {
    // Get game version from the crash
    let gameVersion = typeof crash.gameVersion === "string"
        ? crash.gameVersion.trim() || undefined
        : undefined;
    if (gameVersion === undefined) {
        gameVersion = getBeatsaberVersionFromBuildId(
            asText(crash.libIl2CppBuildID, "libIl2CppBuildID")
        );
    }
    if (gameVersion === undefined) {
        // Try to get game version from stacktrace
        gameVersion = getBeatsaberVersionFromStacktrace(crash.stacktrace);
    }
    const analyzedStacktrace = await analyzeStacktrace(crash.stacktrace);

    let splitStack: AnalyzedStacktrace = {
        backtrace: undefined,
        header: undefined,
        stack: undefined,
        registers: undefined,
    };

    try {
        splitStack = splitStacktrace(analyzedStacktrace);
    } catch (e) {
        console.error("Failed to split stacktrace for crash " + crashId + "!");
        console.error(e);
    }
    let mods: Crash.Mod[] | undefined = [];
    if (crash.mods) {
        crash.mods.forEach((mod) => {
            if (
                mod.name &&
                typeof mod.name === "string" &&
                mod.name.length >= 0 &&
                mod.version &&
                typeof mod.version === "string" &&
                mod.version.length >= 0
            ) {
                // Only the two declared fields, as the mongoose sub-schema kept.
                mods!.push({ name: mod.name, version: mod.version });
            }
        });
    }
    if (mods.length === 0) mods = undefined;
    const document: Crash.Crash = {
        crashId: crashId,
        libIl2CppBuildID: asText(crash.libIl2CppBuildID, "libIl2CppBuildID"),
        userId: asText(crash.userId, "userId"),
        original: asText(crash.stacktrace, "stacktrace"),
        stacktrace: analyzedStacktrace,
        log: asText(crash.log, "log"),
        mods: mods,
        gameVersion: gameVersion,
        uploadDate: new Date(),
        header: splitStack.header,
        backtrace: splitStack.backtrace,
        // Don't save the stack and registers for now
        // stack: splitStack.stack,
        // registers: splitStack.registers,
    };
    await Crash.insertCrash(document);

    // Indexing failures must not fail the upload itself - PostgreSQL stays the
    // source of truth and the index can be rebuilt with `npm run recreateIndex`.
    indexCrash(document).catch((e) =>
        console.error(
            "Failed to index crash " + crashId + " in ElasticSearch: " + e.message
        )
    );
};

/** Values asText accepts: absent, or a primitive that converts to text. */
const isTextLike = (value: unknown): boolean =>
    value === undefined ||
    value === null ||
    ["string", "number", "boolean"].includes(typeof value);

/**
 * Coerces an upload field to text the way mongoose's String cast did: numbers
 * and booleans become strings. validateUpload has already rejected anything
 * else, so the throw only guards against a caller that skipped validation.
 */
const asText = (value: unknown, field: string): string | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value === "string") return value;
    if (isTextLike(value)) return String(value);
    throw new TypeError(`Field "${field}" must be a string`);
};

/**
 * Checks the field types of an upload before it is accepted. storeCrash runs
 * after the client already has its crash id, so anything it would fail on has
 * to be caught here - otherwise the client gets an id for a crash that is
 * never stored.
 *
 * @returns {string|undefined} an error message, or undefined if the upload is valid
 */
export const validateUpload = (crash: Record<string, unknown>): string | undefined => {
    if (typeof crash.userId !== "string") return "userId must be a string!";
    if (typeof crash.stacktrace !== "string")
        return "stacktrace must be a string!";
    for (const field of ["log", "libIl2CppBuildID", "gameVersion"]) {
        if (!isTextLike(crash[field])) return field + " must be a string!";
    }
    if (crash.mods !== undefined && crash.mods !== null) {
        if (
            !Array.isArray(crash.mods) ||
            crash.mods.some((mod: unknown) => mod === null || typeof mod !== "object")
        ) {
            return "mods must be an array of objects!";
        }
    }
    return undefined;
};

/** Validate the upload with validateUpload first. */
export const uploadCrashNoWait = async (crash: CrashUpload): Promise<string> => {
    const crashId = await getAvailableID();
    // The upload has already been answered when this runs, so a failure here
    // can only be logged. It must be caught: an unhandled rejection terminates
    // the node process.
    storeCrash(crashId, crash).catch((e) => {
        console.error("Failed to store crash " + crashId + "!");
        console.error(e);
    });
    return crashId;
};

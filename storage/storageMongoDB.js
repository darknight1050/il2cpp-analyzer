const {
        analyzeStacktrace,
        getBeatsaberVersionFromBuildId,
        getBeatsaberVersionFromStacktrace,
        splitStacktrace,
    } = require("../analyzer"),
    mongoose = require("mongoose"),
    Crash = require("../dbmodels/crash"),
    { ensureIndex, search } = require("./elasticsearch");

// autoIndex is off by default on purpose. Mongoose otherwise tries to build
// every declared index on connect, and on a large crashes collection that is a
// full collection scan triggered by nothing more than starting the app - it
// restarts on every deploy, every container restart and every maintenance
// script run. Create indexes deliberately instead (recompress.js also recreates
// them on the collection it writes), or set MONGO_AUTO_INDEX=true on a small or
// empty database where the build is cheap.
mongoose
    .connect(process.env.MONGODB_URI, {
        autoIndex: process.env.MONGO_AUTO_INDEX === "true",
    })
    .then(() => console.log("Mongoose connected."))
    .catch((e) => console.log(e));

// Make sure the crash index exists with our mapping before the first search.
ensureIndex().catch((e) =>
    console.log("ElasticSearch index setup failed: " + e.message)
);

const defaultLimit = 200;

//https://stackoverflow.com/a/1349426
const randomID = (length) => {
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

const getAvailableID = async (crash) => {
    let id;
    do {
        id = randomID(4);
    } while (await Crash.findById(id).exec());
    return id;
};

const getCrashes = async (filter) => {
    let limit = filter.limit || defaultLimit;
    let userId = filter.userId;
    let searchQuery = filter.search;
    let dateLimit = filter.date | 0; // 0 - All, 1 - Last 24h, 7 - Last week, 30 - Last month, 365 - Last year
    let version = filter.version || "all";

    // Check all values for null
    let isNull = {
        limit: limit == defaultLimit,
        userId: userId === undefined || userId === "",
        searchQuery: searchQuery === undefined || searchQuery === "",
        dateLimit: dateLimit == 0,
        version: version === "all",
    };

    // Fix types for mongoose
    if (typeof limit !== "number") {
        limit = parseInt(limit);
    }
    if (typeof dateLimit !== "number") {
        dateLimit = parseInt(dateLimit);
    }

    // Fix invalid values for date
    if (dateLimit > 365 || dateLimit < 0) {
        dateLimit = 0;
    }

    // Build search params
    let SearchParams = {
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
                query: searchQuery,
            },
        });
    }

    // Filter by user id
    if (!isNull.userId) {
        SearchParams.query.bool.filter.push({
            term: { userId: userId.toLowerCase() },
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
    let hits = searchResult.hits.hits;

    // Remove not needed fields from result and map fields from ElasticSearch to MongoDB
    hits = hits.map((hit) => ({
        userId: hit._source.userId,
        crashId: hit._id,
        uploadDate: hit._source.uploadDate,
        gameVersion: hit._source.gameVersion,
    }));

    return hits;
};

const getCrash = async (crashId, includeOriginal = false) => {
    let statement = Crash.findById(crashId);
    if (!includeOriginal) statement = statement.select("-original");
    return statement.exec();
};

const storeCrash = async (crashId, crash) => {
    // Get game version from the crash
    let gameVersion = typeof crash.gameVersion === "string"
        ? crash.gameVersion.trim() || undefined
        : undefined;
    if (gameVersion === undefined) {
        gameVersion = getBeatsaberVersionFromBuildId(crash.libIl2CppBuildID);
    }
    if (gameVersion === undefined) {
        // Try to get game version from stacktrace
        gameVersion = getBeatsaberVersionFromStacktrace(crash.stacktrace);
    }
    const analyzedStacktrace = await analyzeStacktrace(crash.stacktrace);

    /**
     * @type {AnalyzedStacktrace}
     */
    let splitStack = {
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
    let mods = [];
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
                mods.push(mod);
            }
        });
    }
    if (mods.length === 0) mods = undefined;
    new Crash({
        crashId: crashId,
        libIl2CppBuildID: crash.libIl2CppBuildID,
        userId: crash.userId,
        original: crash.stacktrace,
        stacktrace: analyzedStacktrace,
        log: crash.log,
        mods: mods,
        gameVersion: gameVersion,
        uploadDate: Date.now(),
        header: splitStack.header,
        backtrace: splitStack.backtrace,
        // Don't save the stack and registers for now
        // stack: splitStack.stack,
        // registers: splitStack.registers,
    }).save();
};

const uploadCrashNoWait = async (crash) => {
    const crashId = await getAvailableID();
    storeCrash(crashId, crash);
    return crashId;
};

module.exports = { getCrashes, getCrash, uploadCrashNoWait };

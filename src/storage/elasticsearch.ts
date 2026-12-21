import { Client, type estypes } from "@elastic/elasticsearch";
import type { Crash } from "../dbmodels/crash";

// The index name mongoosastic derived from the old MongoDB collection name.
export const INDEX = "crashes";

// The mapping the crash schema used to declare through mongoosastic's es_*
// options. Only these fields are mirrored into ElasticSearch - the bulky ones
// (original, stacktrace) live in PostgreSQL only, which is the source of truth.
//
// userId / mods keep a text + .keyword pair so that both the query_string
// search over "mods.*" and the `term` filter on the lowercased userId keep
// matching exactly as they did before. gameVersion is only ever hit by a
// `term` filter built from user input, so it gets a lowercase normalizer
// instead of being analyzed.
const SETTINGS: estypes.IndicesIndexSettings = {
    // DEFLATE instead of LZ4 for stored fields. Measured at ~71% of the default
    // index size on real crash data, with identical search behaviour; the cost
    // is slightly slower indexing, which does not matter for this workload.
    index: { codec: "best_compression" },
    analysis: {
        normalizer: {
            lowercase_normalizer: { type: "custom", filter: ["lowercase"] },
        },
    },
};

const textWithKeyword: estypes.MappingProperty = {
    type: "text",
    fields: { keyword: { type: "keyword", ignore_above: 256 } },
};

const MAPPINGS: estypes.MappingTypeMapping = {
    properties: {
        userId: textWithKeyword,
        uploadDate: { type: "date" },
        log: { type: "text" },
        gameVersion: { type: "keyword", normalizer: "lowercase_normalizer" },
        mods: {
            properties: {
                name: textWithKeyword,
                version: textWithKeyword,
            },
        },
        backtrace: { type: "text" },
        header: { type: "text" },
    },
};

let client: Client | undefined;

const getClient = (): Client => {
    if (!client) {
        const node = process.env.ELASTICSEARCH_URI;
        if (!node) throw new Error("ELASTICSEARCH_URI is not set!");
        client = new Client({
            node,
            // The v9 client defaults requestTimeout to null, meaning no
            // timeout at all: a request to a cluster that stops responding
            // hangs forever. That silently defeats the retry logic in the
            // maintenance scripts, because a hung request never throws and so
            // never gets retried. Bound it so a stall becomes a normal error.
            requestTimeout: 120000,
            // Let withRetry own retrying, with backoff, rather than having two
            // layers compounding each other's delays.
            maxRetries: 0,
        });
    }
    return client;
};

/** The subset of a crash that gets mirrored into ElasticSearch. */
const toDocument = (crash: Crash) => ({
    userId: crash.userId,
    uploadDate: crash.uploadDate,
    log: crash.log,
    gameVersion: crash.gameVersion,
    mods: crash.mods?.map((mod) => ({ name: mod.name, version: mod.version })),
    backtrace: crash.backtrace,
    header: crash.header,
});

/** Creates the index with our mapping if it isn't there yet. */
export const ensureIndex = async (): Promise<boolean> => {
    const es = getClient();
    if (await es.indices.exists({ index: INDEX })) return false;
    await es.indices.create({
        index: INDEX,
        settings: SETTINGS,
        mappings: MAPPINGS,
    });
    console.log(`Created ElasticSearch index "${INDEX}".`);
    return true;
};

/** Drops the index and recreates it empty. Used by the reindex script. */
export const recreateIndex = async (): Promise<void> => {
    const es = getClient();
    if (await es.indices.exists({ index: INDEX })) {
        await es.indices.delete({ index: INDEX });
        console.log(`Deleted ElasticSearch index "${INDEX}".`);
    }
    await ensureIndex();
};

export const indexCrash = (crash: Crash) =>
    getClient().index({
        index: INDEX,
        id: String(crash.crashId),
        document: toDocument(crash),
    });

// A single crash can carry a multi-MB backtrace (the upload endpoint accepts
// 32mb bodies), so a fixed document count is not enough to keep a bulk request
// under ElasticSearch's http.max_content_length - exceeding it fails the whole
// request with a 413. Batches are therefore capped by serialized size too.
const MAX_BULK_BYTES = 30 * 1024 * 1024;
const MAX_BULK_DOCS = 500;

/**
 * Bulk indexes crashes, splitting them into requests that stay under the size
 * limit. Documents ElasticSearch rejects are collected and reported rather
 * than aborting the run - one unindexable crash must not stop a whole reindex.
 * Transport level failures still throw, so a dead cluster fails loudly.
 *
 * @returns {Promise<{indexed: number, failed: {id: string, error: string}[]}>}
 */
export const bulkIndexCrashes = async (
    crashes: Crash[]
): Promise<{ indexed: number; failed: { id: string; error: string }[] }> => {
    const result: {
        indexed: number;
        failed: { id: string; error: string }[];
    } = { indexed: 0, failed: [] };
    let operations: (estypes.BulkOperationContainer | CrashDocument)[] = [];
    let bytes = 0;
    let docs = 0;

    const flush = async () => {
        if (operations.length === 0) return;
        const response = await getClient().bulk({ operations });
        operations = [];
        bytes = 0;
        docs = 0;
        for (const item of response.items) {
            if (item.index?.error) {
                result.failed.push({
                    id: String(item.index._id),
                    error:
                        item.index.error.reason ||
                        item.index.error.type ||
                        "unknown",
                });
            } else {
                result.indexed++;
            }
        }
    };

    for (const crash of crashes) {
        const action: estypes.BulkOperationContainer = {
            index: { _index: INDEX, _id: String(crash.crashId) },
        };
        const document = toDocument(crash);
        const size = Buffer.byteLength(JSON.stringify(document)) + 100;

        // Keep at least one document per request, even an oversized one, so it
        // gets reported as a failure instead of silently blocking the batch.
        if (docs > 0 && (bytes + size > MAX_BULK_BYTES || docs >= MAX_BULK_DOCS)) {
            await flush();
        }
        operations.push(action, document);
        bytes += size;
        docs++;
    }
    await flush();
    return result;
};

/** Bulk deletes crashes by id. Missing documents are not an error. */
export const bulkDeleteCrashes = async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return;
    const operations = ids.map((id) => ({
        delete: { _index: INDEX, _id: String(id) },
    }));
    await getClient().bulk({ refresh: true, operations });
};

/** The fields of a crash that are stored in the index. */
export type CrashDocument = ReturnType<typeof toDocument>;

/** Runs a search against the crash index. Returns the raw ES response. */
export const search = (params: Omit<estypes.SearchRequest, "index">) =>
    getClient().search<CrashDocument>({ index: INDEX, ...params });

export const refresh = () => getClient().indices.refresh({ index: INDEX });

export const close = (): Promise<void> =>
    client ? client.close() : Promise.resolve();

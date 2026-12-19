require("dotenv").config({
  path: require("path").join(__dirname, "../.env"),
  quiet: true,
});

const { findCrashesAfter, INDEX_COLUMNS } = require("../dbmodels/crash");
const { close: closeDb } = require("../storage/postgres");
const { withRetry } = require("./retry");
const { isInterrupted } = require("./interrupt");
const {
  recreateIndex: recreateEsIndex,
  bulkIndexCrashes,
  refresh,
  close,
} = require("../storage/elasticsearch");

const BATCH_SIZE = 500;

// Script to rebuild the ElasticSearch index from PostgreSQL, which is the
// source of truth. Drops the index first so it comes back with the current
// mapping - this is also the migration path when the mapping changes.
//
//   node scripts/recreateIndex.js              rebuild from scratch
//   node scripts/recreateIndex.js --resume ID  continue after ID, keeping the
//                                              existing index (ID is the last
//                                              one the previous run printed)
async function recreateIndex() {
  const resumeArg = process.argv.indexOf("--resume");
  const resumeFrom = resumeArg === -1 ? null : process.argv[resumeArg + 1];

  try {
    if (resumeFrom) {
      console.log(`Resuming after ${resumeFrom}; keeping the existing index.`);
    } else {
      await recreateEsIndex();
    }

    // Keyset pagination on crash_id: each page is its own short query, so
    // nothing is held open while a batch is indexed. Only the columns that go
    // into ElasticSearch are read - the raw traces are most of the data and
    // are never indexed.
    let lastId = resumeFrom;
    let indexed = 0;
    const failed = [];

    for (;;) {
      const batch = await withRetry("fetching batch from PostgreSQL", () =>
        findCrashesAfter(lastId, BATCH_SIZE, { columns: INDEX_COLUMNS }),
      );
      if (batch.length === 0) break;

      lastId = batch[batch.length - 1].crashId;
      const result = await withRetry("indexing batch into ElasticSearch", () =>
        bulkIndexCrashes(batch),
      );
      indexed += result.indexed;
      failed.push(...result.failed);
      // Printing the id makes an interrupted run resumable.
      console.log(`Indexed ${indexed} documents (through ${lastId}).`);

      if (isInterrupted()) {
        await refresh();
        console.log(
          `
Stopped after ${indexed} documents. Resume with:
` + `  node scripts/recreateIndex.js --resume ${lastId}`,
        );
        return;
      }
    }

    await refresh();
    console.log(`Done. Indexed ${indexed} documents.`);
    if (failed.length > 0) {
      // Report rather than fail silently: these crashes stay in PostgreSQL
      // but will not turn up in search until the cause is fixed.
      console.error(`${failed.length} document(s) could not be indexed:`);
      for (const f of failed.slice(0, 20)) {
        console.error(`  ${f.id}: ${f.error}`);
      }
      if (failed.length > 20) {
        console.error(`  ... and ${failed.length - 20} more`);
      }
      process.exitCode = 1;
    }
  } finally {
    await closeDb();
    await close();
  }
}
recreateIndex().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

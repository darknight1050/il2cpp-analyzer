require("dotenv").config({
  path: require("path").join(__dirname, "../.env"),
  quiet: true,
});

const { findCrashesAfter, updateAnalysis } = require("../dbmodels/crash");
const { close: closeDb } = require("../storage/postgres");
const { indexCrash, close } = require("../storage/elasticsearch");
const { withRetry } = require("./retry");
const { isInterrupted } = require("./interrupt");
const {
  getBeatsaberVersionFromStacktrace,
  loadVersions,
  splitStacktrace,
} = require("../analyzer");

// Script to reanalyze all the data in the database
async function analyze() {
  // Load the versions of older crashes
  await loadVersions();
  try {
    // Find all crashes with an empty game version or no split stacktrace.
    // Keyset pagination on crash_id, so no query stays open while a page is
    // analysed.
    const BATCH_SIZE = 200;
    const where = (query) =>
      query.whereNull("game_version").orWhereNull("header");

    let lastId = null;
    let count = 0;
    let saved = 0;

    for (;;) {
      const page = await withRetry("fetching batch from PostgreSQL", () =>
        findCrashesAfter(lastId, BATCH_SIZE, { where }),
      );
      if (page.length === 0) break;
      lastId = page[page.length - 1].crashId;

      for (const doc of page) {
        if (doc.original || doc.stacktrace) {
          //
          let changed = false;

          // Parse the game version
          let version = getBeatsaberVersionFromStacktrace(
            doc.original || doc.stacktrace,
          );

          if (!doc.gameVersion && version) {
            console.log(version);
            doc.gameVersion = version;
            changed = true;
          }

          // Split the stacktrace
          if (doc.stacktrace) {
            try {
              const splitStack = splitStacktrace(doc.stacktrace);

              doc.header = splitStack.header;
              doc.backtrace = splitStack.backtrace;
              // Don't save the stack and registers for now
              // doc.stack = splitStack.stack;
              // doc.registers = splitStack.registers;
              changed = true;
            } catch (e) {
              console.error(
                "Failed to split stacktrace for crash " + doc.crashId + "!",
              );
              console.error(e);
            }
          }

          if (changed) {
            await withRetry(`saving ${doc.crashId}`, () => updateAnalysis(doc));
            saved++;
            // The mongoose post-save hook used to reindex every saved crash;
            // the changed fields are searchable, so keep doing that.
            await indexCrash(doc).catch((e) =>
              console.error(
                `Failed to index crash ${doc.crashId} in ElasticSearch: ` +
                  e.message,
              ),
            );
          }
        }
        console.log(`Analyzed ${++count} crashes, saved ${saved}.`);
      }

      if (isInterrupted()) {
        // No resume id needed: analysed documents no longer match the filter,
        // so simply running the script again carries on where this left off.
        console.log(
          `
Stopped after ${count} crashes (${saved} saved). ` +
            `Re-run the script to continue with the rest.`,
        );
        return;
      }
    }
  } finally {
    await closeDb();
    await close();
  }
}
analyze().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

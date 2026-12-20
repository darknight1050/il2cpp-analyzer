require("dotenv").config({
  path: require("path").join(__dirname, "../.env"),
  quiet: true,
});

const { deleteCrashesBefore } = require("../dbmodels/crash");
const { close: closeDb } = require("../storage/postgres");
const { bulkDeleteCrashes, close } = require("../storage/elasticsearch");
const { isInterrupted } = require("./interrupt");

const cutoff = new Date(Date.now() - 150 * 24 * 60 * 60 * 1000);

async function deleteCrashes() {
  try {
    if (isInterrupted()) {
      console.log("Stopped before deleting anything.");
      return;
    }
    // One statement selects and deletes, so no crash can be uploaded or
    // removed between finding the old ids and deleting them.
    const deleted = await deleteCrashesBefore(cutoff, 100000);
    if (deleted.length === 0) return;

    console.log(`Deleted ${deleted.length} crashes.`);
    console.log(deleted[0].uploadDate);
    console.log(deleted[deleted.length - 1].uploadDate);

    const idsToDelete = deleted.map((d) => d.crashId);
    await bulkDeleteCrashes(idsToDelete);
    console.log(`Removed ${idsToDelete.length} crashes from ElasticSearch.`);
  } finally {
    await closeDb();
    await close();
  }
}
deleteCrashes().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

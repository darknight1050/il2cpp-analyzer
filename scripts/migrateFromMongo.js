require("dotenv").config({
  path: require("path").join(__dirname, "../.env"),
  quiet: true,
});

const { MongoClient } = require("mongodb");
const { insertCrashes, countCrashes } = require("../dbmodels/crash");
const { migrateLatest, close: closeDb } = require("../storage/postgres");
const { withRetry, isTransient } = require("./retry");
const { isInterrupted } = require("./interrupt");

// One-off copy of the MongoDB "crashes" collection into PostgreSQL.
//
//   node scripts/migrateFromMongo.js              copy everything
//   node scripts/migrateFromMongo.js --resume ID  continue after ID (the last
//                                                 one the previous run printed)
//
// Reads MONGODB_URI and writes to POSTGRES_URI. MongoDB is only read, never
// written. Crashes that already exist in PostgreSQL are skipped, so running it
// again - after an interruption, or to pick up crashes uploaded to the old
// deployment in the meantime - is safe.
//
// ElasticSearch does not need rebuilding afterwards: its documents are keyed by
// crash id, and the ids are copied unchanged.

const BATCH_SIZE = 200;

/** Fields that have their own column. Anything else goes into `extra`. */
const KNOWN = new Set([
  "_id",
  "__v",
  "crashId",
  "userId",
  "libIl2CppBuildID",
  "original",
  "uploadDate",
  "stacktrace",
  "log",
  "gameVersion",
  "mods",
  "backtrace",
  "header",
]);

const text = (value) =>
  value === undefined || value === null ? undefined : String(value);

const documentToCrash = (doc) => {
  const extra = {};
  for (const [key, value] of Object.entries(doc)) {
    if (!KNOWN.has(key)) extra[key] = value;
  }
  const uploadDate =
    doc.uploadDate === undefined || doc.uploadDate === null
      ? undefined
      : new Date(doc.uploadDate);
  return {
    crashId: String(doc._id),
    userId: text(doc.userId),
    libIl2CppBuildID: text(doc.libIl2CppBuildID),
    original: text(doc.original),
    // An unparseable date becomes null and is reported by the NOT NULL check.
    uploadDate: uploadDate && !isNaN(uploadDate) ? uploadDate : undefined,
    stacktrace: text(doc.stacktrace),
    log: text(doc.log),
    gameVersion: text(doc.gameVersion),
    mods: Array.isArray(doc.mods)
      ? doc.mods.map((mod) => ({ name: mod?.name, version: mod?.version }))
      : undefined,
    backtrace: text(doc.backtrace),
    header: text(doc.header),
    extra,
  };
};

// Knex puts the failed SQL statement in front of the PostgreSQL message
// ("insert into ... - null value in column ..."). Only the message is useful
// in the report.
const databaseMessage = (err) => {
  const separator = err.message.indexOf(" - ");
  return separator === -1 ? err.message : err.message.slice(separator + 3);
};

/**
 * Inserts a batch in one statement. If PostgreSQL rejects it - one bad row
 * fails the whole statement - falls back to row by row so the rest of the batch
 * still goes in and only the bad rows are reported.
 */
const insertBatch = async (crashes, failed) => {
  try {
    return await withRetry("writing batch to PostgreSQL", () =>
      insertCrashes(crashes),
    );
  } catch (err) {
    if (isTransient(err)) throw err;
  }
  let inserted = 0;
  for (const crash of crashes) {
    try {
      inserted += await withRetry(`writing ${crash.crashId}`, () =>
        insertCrashes([crash]),
      );
    } catch (err) {
      if (isTransient(err)) throw err;
      failed.push({ id: crash.crashId, error: databaseMessage(err) });
    }
  }
  return inserted;
};

async function migrate() {
  const resumeArg = process.argv.indexOf("--resume");
  const resumeFrom = resumeArg === -1 ? null : process.argv[resumeArg + 1];

  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set!");
  const mongo = new MongoClient(process.env.MONGODB_URI);
  try {
    await mongo.connect();
    const source = mongo.db().collection("crashes");
    await migrateLatest();

    const total = await source.estimatedDocumentCount();
    if (resumeFrom) console.log(`Resuming after ${resumeFrom}.`);

    let lastId = resumeFrom;
    let read = 0;
    let inserted = 0;
    const failed = [];

    for (;;) {
      // Paginated on _id rather than a cursor: MongoDB reaps cursors that sit
      // idle for 10 minutes, and a slow PostgreSQL write could exceed that.
      const filter = lastId == null ? {} : { _id: { $gt: lastId } };
      const batch = await withRetry("reading batch from MongoDB", () =>
        source.find(filter).sort({ _id: 1 }).limit(BATCH_SIZE).toArray(),
      );
      if (batch.length === 0) break;
      lastId = batch[batch.length - 1]._id;

      inserted += await insertBatch(batch.map(documentToCrash), failed);
      read += batch.length;
      console.log(
        `Read ${read}/~${total}, inserted ${inserted} (through ${lastId}).`,
      );

      if (isInterrupted()) {
        console.log(
          `
Stopped after ${read} documents. Resume with:
` + `  node scripts/migrateFromMongo.js --resume ${lastId}`,
        );
        return;
      }
    }

    const mongoCount = await source.countDocuments();
    const postgresCount = await countCrashes();
    console.log(
      `\nDone. Inserted ${inserted} crashes ` +
        `(${read - inserted - failed.length} were already present).` +
        `\nMongoDB: ${mongoCount} crashes, PostgreSQL: ${postgresCount} crashes.`,
    );

    if (failed.length > 0) {
      console.error(`\n${failed.length} crash(es) could not be copied:`);
      for (const f of failed.slice(0, 20)) {
        console.error(`  ${f.id}: ${f.error}`);
      }
      if (failed.length > 20) {
        console.error(`  ... and ${failed.length - 20} more`);
      }
      process.exitCode = 1;
    }
  } finally {
    await mongo.close();
    await closeDb();
  }
}
migrate().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

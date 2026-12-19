require("dotenv").config({
  path: require("path").join(__dirname, "../.env"),
  quiet: true,
});

const { query, close } = require("../storage/postgres");
// VACUUM runs as one long server side command, so it cannot be stopped part
// way - this at least makes Ctrl+C acknowledge rather than appear to hang.
require("./interrupt");

// Reclaims space left behind by deleted crashes (see deleteOld.js).
//
//   node scripts/compact.js         VACUUM: makes the space reusable for new
//                                   rows and refreshes planner statistics.
//                                   Runs alongside normal traffic.
//   node scripts/compact.js --full  VACUUM FULL: rewrites the table and gives
//                                   the space back to the operating system.
//                                   Holds an exclusive lock for the whole run -
//                                   uploads and crash views block until it is
//                                   done - and needs free disk for a full copy.
async function compact() {
  const full = process.argv.includes("--full");
  const sizeQuery =
    "SELECT pg_size_pretty(pg_total_relation_size('crashes')) AS size";
  try {
    const before = (await query(sizeQuery)).rows[0].size;
    console.log(`crashes before: ${before}`);
    await query(full ? "VACUUM (FULL, ANALYZE) crashes" : "VACUUM (ANALYZE) crashes");
    const after = (await query(sizeQuery)).rows[0].size;
    console.log(`crashes after:  ${after}`);
  } finally {
    await close();
  }
}
compact().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

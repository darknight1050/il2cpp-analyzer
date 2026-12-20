const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env"), quiet: true });

// Used by the app (storage/postgres.js) and by the knex CLI, e.g.
//   npx knex migrate:latest
//   npx knex migrate:status
module.exports = {
    client: "pg",
    connection: process.env.POSTGRES_URI,
    pool: { min: 0, max: Number(process.env.POSTGRES_POOL_SIZE) || 10 },
    migrations: {
        // Not db/: that name is ignored by git and docker (the old MongoDB data).
        directory: path.join(__dirname, "migrations"),
        tableName: "knex_migrations",
    },
};

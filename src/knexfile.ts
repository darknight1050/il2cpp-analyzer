import "./env";
import fs from "fs";
import path from "path";
import type { Knex } from "knex";

const migrationsDirectory = path.join(__dirname, "migrations");

/**
 * Loads migrations from ./migrations under one stable name per migration.
 *
 * Knex records each applied migration by its file name, extension included.
 * The same migration is a .ts file when running from source (tsx, yarn dev)
 * and a .js file when running the build (dist/), so with the default loader
 * each would see the other's record as a missing file and refuse to run.
 * Every migration is recorded as "<name>.js" instead, which also matches
 * databases set up before the code moved to TypeScript.
 */
class MigrationSource implements Knex.MigrationSource<string> {
    async getMigrations(): Promise<string[]> {
        const files = await fs.promises.readdir(migrationsDirectory);
        return files
            .filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith(".d.ts"))
            .sort();
    }

    getMigrationName(file: string): string {
        return path.basename(file, path.extname(file)) + ".js";
    }

    async getMigration(file: string): Promise<Knex.Migration> {
        return require(path.join(migrationsDirectory, file));
    }
}

// Used by the app (storage/postgres.ts) and by the knex CLI on the build:
//   yarn migrate
//   npx knex --knexfile dist/knexfile.js migrate:status
const config: Knex.Config = {
    client: "pg",
    connection: process.env.POSTGRES_URI,
    pool: { min: 0, max: Number(process.env.POSTGRES_POOL_SIZE) || 10 },
    migrations: {
        migrationSource: new MigrationSource(),
        tableName: "knex_migrations",
    },
};

// `export =` compiles to `module.exports = config`, which is what the knex CLI
// reads. (`export default` would put it under module.exports.default.)
export = config;

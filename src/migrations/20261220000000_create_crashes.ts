// The crashes table. PostgreSQL is the source of truth for crashes;
// ElasticSearch only mirrors the searchable subset (see storage/elasticsearch.js).
//
// - crash_id uses the "C" collation, so ordering is plain byte order. The
//   keyset pagination in the maintenance scripts relies on it, it matches how
//   MongoDB ordered string _ids, and it is cheaper than a locale collation.
// - The large text columns are compressed with lz4 when stored out of line
//   (TOAST). It is much faster than the pglz default at a similar ratio.
// - extra keeps fields an old MongoDB document carried that have no column
//   (the mongoose schema was strict:false), so the migration is lossless.
//
// Knex's schema builder has no option for a column collation or compression
// method, so those columns use specificType.

import type { Knex } from "knex";

export const up = (knex: Knex) =>
    knex.schema
        .createTable("crashes", (table) => {
            table.specificType("crash_id", 'text COLLATE "C"').primary();
            table.text("user_id").notNullable();
            table.text("lib_il2cpp_build_id");
            table.specificType("original", "text COMPRESSION lz4").notNullable();
            table.timestamp("upload_date", { useTz: true }).notNullable();
            table.specificType("stacktrace", "text COMPRESSION lz4");
            table.specificType("log", "text COMPRESSION lz4");
            table.text("game_version");
            table.jsonb("mods");
            table.specificType("backtrace", "text COMPRESSION lz4");
            table.text("header");
            table.jsonb("extra");
            // The retention job (deleteOld.js) selects by age.
            table.index(["upload_date", "crash_id"], "crashes_upload_date_idx");
            table.index(["user_id"], "crashes_user_id_idx");
        });

export const down = (knex: Knex) => knex.schema.dropTable("crashes");

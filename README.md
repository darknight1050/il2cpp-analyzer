# il2cpp-analyzer

## Search index overview

We are using string_query as a base, to learn more about the syntax, see:
https://www.elastic.co/guide/en/elasticsearch/reference/current/query-dsl-query-string-query.html

*We index only header and backtrace fields, because they are the most important ones. The rest of the fields are not important enough to be indexed, but they are still searchable.*

List of fields that are indexed in Elasticsearch search query:
- backtrace
- header
- mods.name
- mods.version
- log

Possible operators (have to be written in uppercase):
- AND
- OR
- NOT




### Query examples

Complex query: user has mods BetterSongSearch and Nya, ignore hook crashes, ignore crashes with no logs, ignore a particular crash memory address logged in the log (useful for when you already fixed a crash and want to ignore all logs related to it, just add the string unique to that crash as a NOT rule)
```bash
mods.name: "Nya" AND mods.name: BetterSongSearch AND NOT A64HookFunctionV  AND _exists_:log AND NOT log:000000000034a464
```

Search for crashes with your build id:
```bash
backtrace: b86ed6d1d47ebf4a2a19bd477781232a2d32a7dd
```

Search for crashes with your build id and a phrase in log:
```bash
backtrace: b86ed6d1d47ebf4a2a19bd477781232a2d32a7dd AND log: "neko para"
```


Simple query (will search for inexact match in all fields):
```bash
neko para
```


Simple query (will search for exact match in all fields):
```bash
"neko para"
```


Query by mod name:
```bash
mods.name: "Mod name"
```

Query by mod version (without the v):
```bash
mods.version: "1.0.0"
```

Query crashes with existing logs:
```bash
_exists_:log 
```

### What we index

Header example:
```
Version '2019.4.28f1 (1381962e9d08)', Build type 'Release', Scripting Backend 'il2cpp', CPU 'arm64-v8a'
Build fingerprint: 'oculus/hollywood/hollywood:10/QQ3A.200805.001/49882890235800150:user/release-keys'
Revision: '0'
ABI: 'arm64'
Timestamp: 2023-03-02 07:03:16-0500
pid: 19260, tid: 19323, name: UnityMain  >>> com.beatgames.beatsaber <<<
uid: 10161
signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x8
Cause: null pointer dereference
```

Backtrace example:
```
#00 pc 000000000004ba98  /data/data/com.beatgames.beatsaber/files/libcustom-types.so (Hook_LivenessState_TraverseGCDescriptor::hook_LivenessState_TraverseGCDescriptor(Il2CppObject*, void*)+996) (BuildId: b86ed6d1d47ebf4a2a19bd477781232a2d32a7dd)                               
                                           
#01 pc 0000000000050708  /data/data/com.beatgames.beatsaber/files/libcustom-types.so (Hooking::HookCatchWrapper<&(Hook_LivenessState_TraverseGCDescriptor::hook_LivenessState_TraverseGCDescriptor(Il2CppObject*, void*)), void (*)(Il2CppObject*, void*)>::wrapper(Il2CppObject*, void*)+16) (BuildId: b86ed6d1d47ebf4a2a19bd477781232a2d32a7dd)
#02 pc 00000000000503a0  /data/data/com.beatgames.beatsaber/files/libcustom-types.so (Hooking::HookCatchWrapper<&(Hook_LivenessState_TraverseGenericObject::hook_LivenessState_TraverseGenericObject(Il2CppObject*, void*)), void (*)(Il2CppObject*, void*)>::wrapper(Il2CppObject*, void*)+48) (BuildId: b86ed6d1d47ebf4a2a19bd477781232a2d32a7dd)
```

## Deployment 

Useful commands for deploying the project to a server.

### Database

Crashes are stored in PostgreSQL, in a single `crashes` table. The app uses
[Knex](https://knexjs.org) to access the database. Elasticsearch holds a
searchable copy of part of each crash; PostgreSQL is the source of truth.

The schema is defined by the Knex migrations in `src/migrations/`. The app
applies pending migrations on startup. To apply them by hand, or to see their
status:

```bash
docker compose run --rm app yarn migrate
docker compose run --rm app npx knex --knexfile dist/knexfile.js migrate:status
```

To change the schema, add a new file to `src/migrations/`. Start the name with
a timestamp (`YYYYMMDDHHMMSS_`) so that it sorts after the existing ones, and
export `up` and `down`. Do not edit a migration that a deployment has already
applied.

Knex records each migration as `<name>.js`, also when it runs from the `.ts`
source. Thus, the build and `yarn dev` can use the same database.

Open a SQL shell:

```bash
docker compose exec postgres psql -U analyzer analyzer
```

Back up and restore:

```bash
docker compose exec postgres pg_dump -U analyzer -Fc analyzer > analyzer.dump
docker compose exec -T postgres pg_restore -U analyzer -d analyzer --clean < analyzer.dump
```

### Migrating from MongoDB

Earlier versions stored crashes in MongoDB. To copy them into PostgreSQL:

1. Add the `POSTGRES_*` settings from `.env.example` to `.env`. Keep the
   `MONGO_*` settings as they are.
2. Stop the app, so that no new crashes go to MongoDB during the copy:
   `docker compose stop app`
3. Start PostgreSQL and the old MongoDB:
   `docker compose --profile migrate up -d postgres mongodb`
4. Copy the crashes:
   `docker compose run --rm --no-deps app yarn migrateFromMongo`
5. Start the stack: `docker compose up -d`

The copy only reads from MongoDB. You can stop it with Ctrl+C and continue it
with the `--resume <id>` command that it prints. If you run it again, it skips
crashes that are already in PostgreSQL. At the end it prints the crash count in
both databases and lists any crashes that it could not copy.

You do not need to rebuild the Elasticsearch index. Crash ids do not change.

When you no longer need the old data, stop MongoDB with
`docker compose --profile migrate down mongodb`, and then delete
`MONGO_DATA_PATH`.

### Maintenance scripts

The scripts are in `src/scripts/`. Run them in the app container with `yarn`,
for example `docker compose run --rm app yarn deleteOld`.

| Script | What it does |
| --- | --- |
| `reanalyze` | Fills in the game version and the split stacktrace for crashes that do not have them. |
| `recreateIndex` | Rebuilds the Elasticsearch index from PostgreSQL. `--resume <id>` continues a stopped run. |
| `deleteOld` | Deletes crashes older than 150 days from PostgreSQL and Elasticsearch. |
| `compact` | Runs `VACUUM` on the crashes table. `--full` also returns the space to the operating system, but blocks the table while it runs. |
| `migrateFromMongo` | Copies crashes from MongoDB into PostgreSQL. See above. |

## Development

The code is TypeScript in `src/`. The build compiles it to `dist/`.

| Command | What it does |
| --- | --- |
| `yarn dev` | Runs the app from `src/` and restarts it when a file changes. |
| `yarn build` | Compiles `src/` to `dist/`. |
| `yarn start` | Runs the app from `dist/`. |
| `yarn typecheck` | Type checks `src/` and `test/`. |
| `yarn test` | Runs the Jest tests. |

In development, run a script from the source with `yarn tsx src/scripts/<name>.ts`.
The Docker image runs `yarn build` in a build stage, so a type error fails the
image build.

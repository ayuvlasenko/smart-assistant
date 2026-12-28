# Migrations

This directory holds the MongoDB migrations of the server: one file for every change of stored data or of an index. `migrate-mongo` runs them with `../migrate-mongo-config.js`, in CI before a deploy and in the tests for every test database.

- [Constraints](#constraints)
- [Writing a migration](#writing-a-migration)
- [A migration runs before the pods that need it](#a-migration-runs-before-the-pods-that-need-it)
- [Files](#files)

## Constraints

The code of `migrate-mongo` 14.0.7 sets these:

- `up` runs the files that the changelog collection does not list, in the order of their names, and writes a file into the changelog after its `up` ends.
- The changelog knows a file by its name. With `useFileHash: false` a change of a file that already ran runs nothing.
- `up` refuses to start while the lock collection holds a document, with `Could not migrate up, a lock is in place.` It adds a document when it starts and removes it when it ends, also after a migration that threw. The look and the insert are two calls, and nothing makes the document unique.
- A TTL index on the lock collection removes a lock `lockTtl` seconds after it was made.
- It reads only the files of the directory that end with `migrationFileExtension`, `.js` here.

Kubernetes sets one more: it stops a Job that runs longer than `activeDeadlineSeconds`, and a stopped process removes no lock.

## Writing a migration

```bash
pnpm --filter server migrate:create <what-it-does>   # A new file with the time in its name
pnpm --filter server migrate:status                  # Which files ran in the database of DATABASE_URL
pnpm --filter server migrate:up                      # Run the files that did not
pnpm --filter server migrate:down                    # Undo the file that ran last
```

A file exports `up` and `down`, each with the database:

```js
export async function up(db) {
    await db
        .collection("settings")
        .updateMany({ createdAt: { $exists: false } }, [
            { $set: { createdAt: "$updatedAt" } },
        ]);
}

export async function down(db) {
    await db
        .collection("settings")
        .updateMany({}, { $unset: { createdAt: "" } });
}
```

`20261122120000-add-settings-created-at.js` is this file.

- Write a migration that the code before it survives: that code still runs when the migration ends, see [the edge cases](#a-migration-runs-before-the-pods-that-need-it). When it cannot, say in the commit message what the old code does meanwhile.
- Add a new file for a correction. A change of a file that already ran never reaches a database where it ran.
- Add a new index in a migration and nowhere else: the tests then have the index too.

## A migration runs before the pods that need it

**Problem.** New code reads data in a new shape or needs a new index. A pod that starts before the migration ends reads the old data. All previews share one dev database, so a migration of one branch changes the data of every other preview.

**Idea.** CI runs the migrations as a Job of their own, from the image of the commit, and starts the new pods only after the Job ends. A lock in the database refuses a run that starts while another one works.

**Data.**

```text
migrations         { "fileName": "20261122130000-add-ledger-indexes.js", "appliedAt": …, "migrationBlock": 1796150000000 }
migrations_lock    { "createdAt": … }
```

`migrations` is the changelog, `changelogCollectionName`, and `migrations_lock` is the lock, `lockCollectionName`. The Job is `migration-<resource>`, a hook of the Helm release `smart-assistant-<resource>`: `main` for production in the namespace `smart-assistant`, and `pr-<number>` for a preview in `smart-assistant-preview`.

**Walk-through.** A push to the branch of pull request 31.

1. The `build` job of `.github/workflows/ci.yaml` builds the image of the commit.
2. The `deploy` job runs `helm upgrade --install` on the chart in `deploy/`. The Job is its `pre-install` and `pre-upgrade` hook, so Helm runs it before it touches anything else.
3. The Job runs `migrate-mongo up -f migrate-mongo-config.js` in the server image, with the secrets of the resource, so `DATABASE_URL` is the one that the pods get.
4. `migrate-mongo` adds the lock, runs the new files in the order of their names, writes each into `migrations` and removes the lock.
5. Helm waits for the Job, removes it and only then starts the new pods.

**Edge cases.**

- The old pods work with the migrated data from step 4 until the new pods replace them. The other previews work with it until their branches get the migration, and a migration of a branch that never merges stays in the dev database.
- `up` makes its list of new files before it looks for the lock. So a run that makes the list while another run works, and looks for the lock after that run has removed it, runs the same files again.
- Two runs that start in the same moment both find no lock and both run the new files: the lock does not stop them. The Jobs of two previews on the dev database can meet that way, and each new file then runs twice at the same time.
- A migration that throws removes the lock. The Job tries again, up to `backoffLimit` times, and then Helm stops, the `deploy` job fails and the old pods stay. The failed Job stays too, until the next deploy replaces it.
- `lockTtl` in `migrate-mongo-config.js` equals `migration.activeDeadlineSeconds` in `deploy/values.yaml`, 300 s. A Job that Kubernetes stops leaves its lock, and the TTL index removes it. With a shorter `lockTtl` the lock of a migration that still runs goes away, and the run of another preview starts beside it. With a longer one a stopped Job blocks every run for longer.
- CI skips a draft pull request, so nothing migrates for it. For a pull request that is closed by the time the `deploy` job runs, the job removes the preview instead.
- `buildTestMongo` in `src/test/mongo.ts` runs every migration on a new test database, with `lockTtl: 0`, which turns the lock off. So a migration that fails breaks the tests, and a test database has the indexes of production.
- `migrate-mongo-config.js` throws when `DATABASE_URL` names no database in its path.

## Files

| File                                                   | Owns                                        | Section                                                                                         |
| ------------------------------------------------------ | ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `<timestamp>-<what-it-does>.js`                        | One change of stored data or of an index    | [Writing a migration](#writing-a-migration)                                                     |
| `../migrate-mongo-config.js`                           | The collections, the lock and the database  | [A migration runs before the pods that need it](#a-migration-runs-before-the-pods-that-need-it) |
| `../../../deploy/templates/migration-job.yaml`         | The migration Job                           | [A migration runs before the pods that need it](#a-migration-runs-before-the-pods-that-need-it) |
| `../../../.github/workflows/ci.yaml`, the `deploy` job | Running the Job before the deploy           | [A migration runs before the pods that need it](#a-migration-runs-before-the-pods-that-need-it) |
| `../src/test/mongo.ts`                                 | Running every migration for a test database | [A migration runs before the pods that need it](#a-migration-runs-before-the-pods-that-need-it) |

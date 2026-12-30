# AGENTS.md

Working rules for anyone, human or tool, who changes this repository. Read `CONTRIBUTING.md` for the process.

## Layout

- `apps/api`: Hono HTTP API and background workers (`SHOUTORY_ROLE=api|worker|all`); admin commands in `apps/api/src/cli/`.
- `apps/web`: the single-page web app.
- `packages/core`: contracts and domain rules. No I/O.
- `packages/db`: Drizzle schema, hand-written SQL migrations, row security and tenant context.
- `packages/ai`: the one road to a customer's AI provider: the models offered and the text call.
- `packages/provider-sdk`: the contract a network adapter is written against.
- `packages/providers`: one adapter for each network.
- `packages/provider-registry`: the list of adapters the server loads.
- `packages/cli`: the `shoutory-cli` command line client.
- `packages/testkit`: repository-wide contract tests (`test/contract/`) and invariants (`test/invariants/`).
- `scripts`: the check command and its helpers.
- `docs/self-host` and `docs/providers`: the pages for operators and for adapter authors.
- `e2e`: Playwright specs in `specs/`, helpers in `support/`, data in `fixtures/`.
- `perf`: the load and speed scripts the measure workflow runs; `docs/perf/baseline.md` holds the numbers they last produced.
- `docker`: the production image, the compose file and the database role setup.
- `docs/developers`: the pages for people and tools that call the API.
- `integrations`: plugins for AI apps, the n8n, Zapier and Make apps and the GitHub Action.
- `packages/sdk-node` and `packages/sdk-python`: the client libraries of the public API.

Dependencies point one way: `core` is imported by `db` and `api`; `core` imports nothing from the other packages. Cloud-only
code never lands in this repository, and this repository never branches on a cloud flag.

## Commands

- `pnpm verify`: the whole check, which CI runs on every change. It takes long, so it is not run whole while working. It
  needs Python 3.11 or later; `SHOUTORY_PYTHON` names it when `python` on the path is not it.
- Before every commit, run the steps your change can break with `pnpm verify --only <step>`, and the test files you
  changed or reach, by name: `pnpm exec vitest run --project <unit|web|integration> <file> ...`.
- `pnpm verify --quick`: the fast checks and the database catalogue tests, for use while working; it does not replace
  `pnpm verify`. It needs the local database variables of the README exported; without Docker it leaves out, by name,
  the two contract test files that run containers. On a clean tree it writes a receipt.
- `pnpm verify --files <test files>`: runs the named test files whole and writes a receipt for each.
- `pnpm verify --only <step>`: one step of the check, to rerun only what failed (for example after a network error in the
  vulnerability lookup, never the whole command).
- Starting the `ci` workflow by hand with `early-run` leaves out the browser jobs for an earlier answer. The run and
  its last job are named "early run, not the gate"; only a full run reports the status `ci`.
- The `measure` workflow (`.github/workflows/measure.yml`) is started by hand from GitHub Actions; it builds the production
  image, runs the `perf` scripts against it and uploads the raw files. It never runs on a push or a pull request.
- `eval "$(node scripts/test-db.mjs up)"` starts the database of the integration tests and exports its variables;
  `node scripts/test-db.mjs down` removes it.
- `pnpm test:focus <directory>`: tests of one package by directory name (`core`, `db`, `api`).
- `node --test "packages/testkit/test/contract/*.test.mjs"`: the contract tests.
- `node scripts/sdk-generate.mjs`: writes the SDKs' types and methods from `apps/api/openapi/v1.json`; run it after the
  document changes.
- `node scripts/catalog-diff.mjs <ref>`: builds one database from the migration files of a git ref and one from this
  checkout, and prints every difference of their catalogs and seed rows (exit 0 equal, 1 differ, 2 error). Needs the
  local database and `pnpm exec tsc -b` first; a change to the schema shows up as exactly its intended difference.
  With `--policies` the policies of the definer role are compared as one line per table, command and purpose, and the
  checkout must hold one policy per table and command. With `--summary <file>` the report is also appended to that file as
  Markdown (the CI workflow passes the run summary and treats exit 1 as a result, not a failure).
- `node scripts/definer-behaviour-diff.mjs <ref>`: builds the same two databases, plants the same rows in both, and compares
  what the definer role reaches or how its writes end for every purpose, table and command (exit 0 equal, 1 differ,
  2 error); it lists the tables that took no generic row. Same prerequisites as the catalog diff.
- `node scripts/take-visual-baselines.mjs <run-id> [--screen <screen-name> ...]`: after a CI run started with `update-visual-snapshots`,
  copies each visual shard's new screenshots from its own artifact into `e2e/specs/rtl-visual.spec.ts-snapshots/`. Never
  copy the artifacts by hand: each also holds the other shards' stale pictures. With `--dry <folder outside the repo>` it only
  downloads the new and changed pictures into that folder, so they can be looked at before any baseline is committed.

## Rules

- TypeScript strict; no `any`; parse every input with Zod at the boundary.
- Functions stay under 50 lines; no `console` and no `Math.random` in `src`; never swallow an error with an empty or
  blanket `catch`.
- One concept per file; no barrel files; no abstraction that has a single implementation.
- Every tenant table has row security enabled and forced. Set the tenant only through `withTenant`.
- Comments are few: write one only where the code cannot say why, in plain words, never an internal tracking id.
- Migrations are forward-only SQL in `packages/db/migrations/NNNN_name.sql`; an applied migration is never edited,
  except a comment-only revision listed with its old and new checksums in the migration runner.
- Every outbound request goes through `egressFetch`. Secrets never appear in logs, errors, URLs or test fixtures.
- Time comes in as an input; zone arithmetic goes through the Temporal helper.
- Tailwind logical properties only (no `left` or `right`); user-visible text goes through Lingui.
- Tests: written first, one level per behaviour, table-driven for repeated cases, never skipped or retried.
- Dependencies: exact pins, at least 14 days old (younger only when the release matters to this product and was examined
  and found safe), an evaluation card in `docs/dependencies.md`.
- Commits: `type(scope): imperative summary`, one behaviour each.

# Dependencies

One evaluation card per runtime dependency, added in the same change that adds the dependency. Development tools are
pinned in `package.json` and need no card.

Each card records: the package and its exact pin, what it is used for, its licence, the date it was published (at least
14 days before adoption, or younger when it matters to this product and was examined and found safe), maintainers and
known advisories, and the alternatives that were rejected.

## yaml 2.9.1

- Used for: parsing the workflow, ruleset and template files in the contract tests (a testkit development dependency).
- Licence: ISC. Published 2026-09-11, more than 14 days before adoption. It has no runtime dependencies.
- Advisories: none recorded at adoption (to be re-read at each upgrade).
- Rejected: a hand-written parser (parsers are infrastructure we do not reinvent); `js-yaml` (YAML 1.1 defaults turn the `on:` key of a
  workflow into a boolean).

## drizzle-orm 0.45.4

- Used for: the typed query builder and table metadata in `packages/db`. Migrations are hand-written SQL files; the library
  never creates or alters the schema.
- Licence: Apache-2.0. Published 2026-10-08, more than 14 days before adoption.
- Advisories: a SQL-injection advisory (CVE-2026-39356, 2026-04-06) is fixed in this line; `pnpm audit --audit-level=high`
  reported none at adoption (to be re-read at each upgrade).
- Rejected: Kysely (kept as the fallback: repositories hide the builder); Prisma (its migration and row-level-security model
  does not fit hand-written SQL migrations).

## pg 8.23.1

- Used for: the PostgreSQL client behind the migration runner, the start-up check and the test database harness.
  `apps/api` uses it in `jobs/install.ts`, for the owner's check of the queue rows before the queue library
  upgrades its schema and for giving the worker its rights back when that upgrade fails.
- Licence: MIT. Published 2026-09-30, more than 14 days before adoption. Its native binding (`pg-native`) is an optional
  peer that is not installed.
- Advisories: `pnpm audit --audit-level=high` reported none at adoption (to be re-read at each upgrade).
- Rejected: `postgres` (postgres.js) and `@neondatabase/serverless` (Drizzle's `node-postgres` driver is the one tested with the
  advisory-lock and `set_config` patterns this project needs); a hand-written wire client (infrastructure we do not reinvent).

## @types/pg 8.23.1

- Used for: the type declarations of `pg` under strict TypeScript (a development dependency of `packages/db`,
  and of `apps/api` for the client in `jobs/install.ts`).
- Licence: MIT. Published 2026-08-17, more than 14 days before adoption. Types only, no runtime code.
- Advisories: none reported by `pnpm audit --audit-level=high` at adoption.
- Rejected: hand-written declarations (they drift from the library).

## zod 4.6.7

- Used for: parsing the tenant context in `withTenant` at the boundary (`packages/db`); the same library validates every
  other boundary of the project.
- Licence: MIT. Published 2026-10-12 (registry `time` field), more than 14 days before adoption. It has no runtime
  dependencies.
- Advisories: none reported by `pnpm audit --audit-level=high` at adoption (to be re-read at each upgrade).
- Rejected: Valibot (one schema library across the project); hand-written validation (parsers are infrastructure we do not
  reinvent).

## csv-parse 7.0.3

- Used for: reading the CSV file of the bulk import in `packages/core` (quoted fields, embedded line breaks, a record size
  bound, strict column counts), after the server has decoded the bytes as UTF-8 itself.
- Licence: MIT. Published 2026-09-25, more than 14 days before adoption. It has no runtime dependencies and no install
  script.
- Advisories: none reported by `pnpm audit --audit-level=high` at adoption (to be re-read at each upgrade). Open issues
  that reproduce on this version touch options and encodings the importer does not use.
- Rejected: papaparse 5.7.1 (its error handling is lenient by default and the importer must refuse a malformed file whole);
  a hand-written parser (parsers are infrastructure we do not reinvent).

## sax 1.6.1

- Used for: tokenizing RSS and Atom documents in `packages/core`. Our own code maps the events to feed items; the tokenizer
  runs in strict mode with the named entities of HTML that feeds use, reports a DOCTYPE as an event (which the reader
  turns into a refusal, so a document never defines an entity), and fetches nothing. The HTML entity table applies because
  `strictEntities` is not set (https://github.com/isaacs/sax-js/blob/main/lib/sax.js, `sax.ENTITIES`). It takes a string, so the reader decodes the bytes itself.
- Licence: BlueOak-1.0.0, on the allowlist. Published 2026-07-24, more than 14 days before adoption. It has no runtime
  dependencies and no install script (its `postversion` and `postpublish` scripts run only for its maintainers).
- Advisories: none reported at adoption (to be re-read at each upgrade). The package ships no types, so the few members
  the reader uses are declared in `packages/core/src/rss/sax.d.ts`.
- Rejected: fast-xml-parser (builds a whole object tree and has had entity-expansion advisories); rss-parser (fetches by
  itself and follows redirects outside the egress policy); a hand-written XML parser (parsers are infrastructure we do not
  reinvent).

## pino 10.4.0

- Used for: the structured JSON logger of `apps/api`. Every line passes one scrubber (`hooks.logMethod` and
  `formatters.bindings`) before Pino writes it; Pino's own `redact` is not used because its paths cover one level per `*`.
- Licence: MIT. Published 2026-10-02, more than 14 days before adoption.
- Advisories: none reported by `pnpm audit --audit-level=high` at adoption (to be re-read at each upgrade).
- Rejected: winston and bunyan (slower, no hook before serialization); `console` (banned in `src` by Biome); a hand-written
  logger (infrastructure we do not reinvent).

Opt-in tracing in `apps/api` uses the seven OpenTelemetry packages below. They start only when
`OTEL_EXPORTER_OTLP_ENDPOINT` is non-empty. Each is Apache-2.0, was published more than 14 days before adoption, and
had no advisory in `pnpm audit --audit-level=high` at adoption (re-read at each upgrade).

## @opentelemetry/api 1.10.0

- Used for: the tracer API types and the global tracer registration the telemetry tests read.
- Rejected: none; every other package here requires it as a peer.

## @opentelemetry/sdk-node 0.303.0

- Used for: starting the SDK with explicit span processors and instrumentations. It brings `api-config` and `sdk-config`
  0.303.0 (Apache-2.0).
- Licence: Apache-2.0. This package and the other OpenTelemetry packages below were published 2026-12-16, more than 14
  days before adoption.
- Advisories (read 2026-12-31): GHSA-773w-m6cf-ww8g names `@opentelemetry/core` up to 3.1.2; the one installed copy is
  3.2.0.
- Rejected: its auto-configured exporter (it exports to a default address when no endpoint is set), so the SDK is never
  started without an endpoint; a vendor agent (a second egress path).

## @opentelemetry/sdk-trace 3.2.0

- Used for: the span processor contract and `BatchSpanProcessor`; the processor that strips query strings and userinfo from
  URL attributes wraps it.
- Rejected: `sdk-trace-base`, which is deprecated and whose peer range excludes api 1.10.0.

## @opentelemetry/exporter-trace-otlp-http 0.303.0

- Used for: sending spans to the operator's collector over Node `http`/`https`. `protobufjs`, which it pulls in, has a
  postinstall that only checks a version; it is not allowed to run (`pnpm-workspace.yaml`).
- Rejected: the gRPC and protobuf exporters (more dependencies for the same job).

## @opentelemetry/instrumentation 0.303.0

- Used for: its `hook.mjs`, which the telemetry preload registers so the HTTP instrumentation can patch `node:http` in an
  ES-module build (the base package of the instrumentations above; it brings `import-in-the-middle` 3.5.3).
- Licence: Apache-2.0. Published 2026-12-16, more than 14 days before adoption, on the same release train as
  `instrumentation-http` 0.303.0.
- Rejected: a hand-written loader hook (infrastructure we do not reinvent).

## @opentelemetry/instrumentation-http 0.303.0

- Used for: spans for incoming and outgoing Node `http` requests.
- Rejected: `auto-instrumentations-node` (a large bundle; instrumentations are listed explicitly).

## @opentelemetry/instrumentation-pg 0.80.0

- Used for: spans for PostgreSQL queries.
- Rejected: `auto-instrumentations-node`, as above.

## @opentelemetry/instrumentation-undici 0.37.0

- Used for: spans for outgoing `fetch` and undici requests.
- Rejected: `auto-instrumentations-node`, as above.

## undici 8.14.1

- Used for: the egress client in `packages/provider-sdk` (an `Agent` with a custom connect-time `lookup` that pins the connection
  to a checked address, per-host keep-alive, `request` with manual redirects). Node bundles undici but exports no `Agent`, so the
  npm package is needed.
- Licence: MIT. Published 2026-12-04, more than 14 days before adoption. It has no runtime dependencies.
- Advisories: none reported by `pnpm audit --audit-level=high` at adoption. It fixes GHSA-w33r-f3gw-3gch; before 8.14 an
  abort did not end a request still waiting for its connection.
- Rejected: `node:http(s).Agent` with a custom lookup (the fallback; undici gives per-origin pools and timeouts with less code).

## hono 4.13.28

- Used for: the HTTP framework of `apps/api` (routing, `bodyLimit`, `secureHeaders`, `streamSSE`, `getConnInfo` through the
  node adapter).
- Licence: MIT. Published 2026-12-22, taken on 2026-12-26, under 14 days old: a HEAD request on a route that answers with a
  stream (a stored download, the live-update stream) left that stream open, and this is the first 4.x release that cancels it.
  It has no runtime dependencies, no install scripts and one npm maintainer.
- Examined before the install: every source change from 4.13.26 and whether this code reaches it; the published package
  against that of 4.13.26 (each changed built file has its source change in the tag, except two `require` lines of the unused
  CSS helper that swapped places); the provenance (same repository and release workflow); the issues opened since its release.
- Advisories: none covers 4.13.28 in the project's own list, the GitHub database or osv.dev (read 2026-12-26). The 4.x line
  gets security fixes only, until the end of April 2027. Optional middleware with past advisories (JWT, serveStatic, CORS,
  ALB adapter) is banned by an import rule.
- Rejected: Fastify (kept as the fallback); Express (no typed validation layer).

## @hono/node-server 2.1.13

- Used for: serving the Hono app on Node (`serve`) and reading the socket peer address (`getConnInfo`).
- Licence: MIT. Published 2026-12-15, taken on 2026-12-26, under 14 days old: it fixes advisories in how this server
  reads a request, and 2.1.6 could send an error's text, or an empty success, for an answer it could not send. It has no
  runtime dependencies.
- A path with `%2e` dot segments is now refused with 400.
- Advisories: the project's list (https://github.com/honojs/node-server/security/advisories, read 2026-12-26) has
  GHSA-9p9w-j23h-x3px, GHSA-2qhq-466j-6xf6, GHSA-2vv2-chgx-hvvc and GHSA-fc93-c74h-77mv fixed by 2.1.13. Its
  `serve-static` export is not used.
- Rejected: a hand-written `node:http` adapter (infrastructure we do not reinvent).

## @hono/zod-openapi 1.6.4

- Used for: declaring each route with its Zod schemas (`createRoute`, `openapi`) so validation and the OpenAPI document
  come from one definition. Its transitive `@hono/zod-validator` is never imported directly.
- Licence: MIT. Published 2026-12-04, more than 14 days before adoption. Runtime dependencies: `openapi3-ts`,
  `@asteasolutions/zod-to-openapi`, `@hono/zod-validator`.
- Advisories: none published for the `honojs/middleware` repository from 2026-12-01 to 2026-12-26.
- Rejected: hand-written route validation (parsers are infrastructure we do not reinvent).

## zod (apps/api)

- `apps/api` now declares `zod` 4.6.7 too: its route schemas are `z.strictObject`. The card above holds the evaluation.

## jsonc-parser 3.3.1

- Used for: `shoutory-cli mcp connect` (`packages/cli`) reads and edits the JSON settings files of AI clients, which may
  hold comments and trailing commas, changing only the lines of its own entry.
- Licence: MIT. Published 2024-06-24, more than 14 days before adoption. No runtime dependencies. Maintained by
  Microsoft, repository `microsoft/node-jsonc-parser`.
- Advisories: none listed for this version by OSV on 2026-12-23.
- Rejected: parsing with `JSON.parse` and writing the file again (refuses comments and rewrites every line).

## smol-toml 1.9.1

- Used for: `shoutory-cli mcp connect` (`packages/cli`) reads Codex's `config.toml` before and after it edits its own
  table, so a change that would touch anything else is refused.
- Licence: BSD-3-Clause. Published 2026-10-09, more than 14 days before adoption. No runtime dependencies; Node 18 or
  newer. One npm maintainer (`cyyynthia`), repository `squirrelchat/smol-toml`.
- Advisories: GHSA-v3rj-xjv7-4jmq, GHSA-7w5x-hrqm-74c2 and GHSA-r4xh-jqrq-34v2 are fixed by 1.9.0 or earlier.
- Rejected: hand-written TOML parsing (parsers are infrastructure we do not reinvent).

## zod (packages/cli)

- `@shoutory/cli` declares `zod` 4.6.7 too: every server answer, the stored credential and client config files are
  parsed with a schema. The card above holds the evaluation.

## zod (apps/web)

- `apps/web` declares `zod` 4.6.7 too: the api client parses every answer with a schema. It also imports the error codes
  of `@shoutory/core` (a workspace package, web to core is the allowed direction). The card above holds the evaluation.

## better-auth 1.7.30

- Used for: email and password sign-up and sign-in, database sessions, email verification, password reset and change,
  and the second factor (the `better-auth/plugins/two-factor` entry: TOTP, backup codes in the `encrypted` mode),
  and sign-in by a mailed link (the `better-auth/plugins/magic-link` entry: its token store is bound to the browser's
  nonce, its own routes are disabled and it is called in process only), and sign-in with Google or GitHub (the library's
  social providers, called in process; account linking only through a verified email on both sides, no provider token
  kept, and the library's own social routes disabled), behind our own route mount in
  `apps/api/src/auth/`. The email OTP endpoints of the second-factor plugin are disabled. Our adapter
  wrapper stores session tokens as digests, and its built-in rate limit and telemetry are off. The breached-password
  plugin is not used: it fails closed, so `apps/api/src/auth/hibp.ts` is ours.
- Licence: MIT. Published 2026-12-07, more than 14 days before adoption. Since 1.7.21 the library logs what a sign-up
  mail callback throws and answers success; `apps/api/src/auth/signup-gate.ts` carries the failure back so the sign-up
  still answers an error. Its runtime
  dependencies (package.json of the pin) are `@better-auth/utils`, `@better-fetch/fetch`, `@noble/ciphers`, `@noble/hashes`, `better-call`, `defu`, `jose`,
  `kysely`, `nanostores` and `zod`, and the `@better-auth/*` packages of the same pin (`core`, `telemetry` and the
  `drizzle`, `kysely`, `memory`, `mongo` and `prisma` adapters). We import `better-auth/minimal`, which does not load Kysely.
- Advisories: the repository's whole list (https://github.com/better-auth/better-auth/security/advisories, 49 entries,
  the newest of 2026-11-03, read 2026-12-26) holds none whose affected range reaches 1.7.30. The pin holds the
  GHSA-9hm7-xhfp-cx58 fix (in since 1.7.16). Re-read at each upgrade.
- Rejected: Auth.js (maintenance mode), Lucia (deprecated), a self-written session layer (authentication and sessions are
  infrastructure we do not reinvent).

## jose 6.3.1

- Used for: checking the id token of a company sign-in (`apps/api/src/auth/sso/`): `createRemoteJWKSet` with the
  `customFetch` option over the egress client, and `jwtVerify` with the injected clock and an asymmetric algorithm
  allowlist. It is imported nowhere else and is a direct dependency of `apps/api` at the exact pin the register names;
  the same release is already installed under `better-auth`.
- Licence: MIT. Published 2026-12-08, more than 14 days before adoption. No runtime dependencies.
- Rejected: the Better-Auth sign-in plugins (the SSO package loads a SAML stack and fetches keys outside the egress
  client; the generic OAuth plugin fetches discovery and keys with the global `fetch`) and a hand-written JWT check
  (cryptography is not reinvented).
- Advisories: none published for the `panva/jose` repository from 2026-12-01 to 2026-12-26.

## Common-password list (data, packages/core)

- Used for: the "bundled common-password list" of the password policy (`packages/core/src/password/`). It is data, not
  a package: the 10,000 entries of SecLists `Passwords/Common-Credentials/10k-most-common.txt`, read from the
  repository's default branch on 2026-11-18 (73,026 bytes, 10,001 lines, no upper-case or non-ASCII entry), embedded as
  one string in `common-passwords.ts` by a one-off conversion that adds nothing. It drops one entry, a provider
  name, because no core file may carry one.
- Licence: MIT, "Copyright (c) 2018 Daniel Miessler", verified by reading
  https://raw.githubusercontent.com/danielmiessler/SecLists/master/LICENSE on 2026-11-18. The full notice is in the
  header of `common-passwords.ts`, as the licence requires of every copy. The list is not a runtime dependency and
  downloads nothing.
- Rejected: the NCSC 100k list (the licence of its origin could not be verified) and a run-time download (the project forbids run-time downloads).
  The breached-password range check covers the breadth the 10,000 entries do not.

## @better-auth/core 1.7.30

- Used for: one import, `queueAfterTransactionHook` from `@better-auth/core/context`, which runs the sign-up mail
  enqueue after the transaction commits. It is already installed as a dependency of `better-auth` at the same release;
  `apps/api` declares it exactly (1.7.30, the register pin) so that import is direct.
- Licence: MIT. Published 2026-12-07 with `better-auth`, more than 14 days before adoption. Advisories: as `better-auth`.
- Rejected: reaching it through `better-auth` re-exports (the entry used is not re-exported) and a hand-written
  after-commit queue (infrastructure we do not reinvent).

## @better-auth/oauth-provider 1.7.30

- Used for: the authorization server of the public API and the MCP endpoint (`apps/api/src/auth/oauth-provider/`):
  authorization code with PKCE `S256`, the token endpoint, refresh-token rotation with reuse detection, consent per
  reference, revocation, and the resource-indicator checks. It runs with `disableJwtPlugin: true`, so access tokens are
  opaque and stored as hashes; the `jwt` plugin is not installed. Every request to a resource is checked by our own hash
  lookup, never by a signature. Its routes join our route mount and the closed path list.
- Licence: MIT (the package's `license` field and `LICENSE.md`, read 2026-12-20). Published 2026-12-07 with
  `better-auth`, more than 14 days before adoption. Runtime dependencies: `jose` (already pinned above) and `zod`.
  Peer dependencies: `better-auth`, `@better-auth/core`, `@better-auth/utils`, `better-call` and `@better-fetch/fetch`, all
  at the versions already in the lockfile.
- Rejected: a hand-written authorization server (authentication is infrastructure we do not reinvent), and the `jwt`
  plugin (a signature alone would not show a revocation or a removed member).
- Advisories: none of the repository's whole list (read 2026-12-26) reaches this package at 1.7.30; its affected ranges
  all end below 1.7.

## @better-auth/cimd 1.7.30

- Used for: resolving a client whose `client_id` is an HTTPS address (`apps/api/src/auth/oauth-provider/cimd.ts`): it asks
  our fetch for the client's metadata document and registers the client from it. Every outbound call runs through our
  `egressFetch`, never the package's own fetch, and our checks on the document run before the client is stored.
- Licence: MIT (the package's `license` field, read 2026-12-20). Published 2026-12-07 with `better-auth`, more than 14
  days before adoption. Peer dependencies: the `better-auth` packages already in the lockfile.
- Rejected: a hand-written metadata-document client (the document rules and the cache belong to the library), and leaving
  the package's default fetch in place (it would bypass the egress policy).
- Advisories: the repository's whole list (read 2026-12-26) names no affected range for this package.

## pg-boss 12.41.0

- Used for: the job queue's wake-ups and schedules in `apps/api/src/jobs/` (the worker role). The operation ledger, not the
  queue, holds the truth; jobs carry ids only. `shoutory migrate` installs its schema as the owner role, and the worker
  starts it with `migrate: false` as the `shoutory_worker` role.
- Licence: MIT. Published 2026-12-04, more than 14 days before adoption. Its runtime dependencies are `cron-parser`,
  `rrule-temporal`, `serialize-error` (all MIT) and `pg` (already pinned at 8.23.1); `@opentelemetry/api` is a peer
  that `apps/api` already declares. The lockfile takes `cron-parser` 5.10.7 (published 2026-11-25) and `rrule-temporal`
  2.3.1 (published 2026-12-04, without provenance); neither has an install script, nor has pg-boss.
- Advisories: 12.41.0 fixes GHSA-hv8m-hv26-jwwv (a role that could write `bam` had its commands run by the owner's
  migration), and 12.40.1 fixed GHSA-p8x9-v595-qp53 (SQL injection through `createQueue` options) (the project's list,
  read 2026-12-26). `pnpm audit --audit-level=high` reported none. Re-read at each upgrade.
- What the worker role may do on the `pgboss` schema (`apps/api/src/jobs/install.ts`): read every table; write `job`,
  `schedule` and `instance`; delete from `job_dependency`; add a queue, and update only the columns the library's upkeep
  sets in `queue` and `version`. It may not write `bam`, `subscription`, `warning` or `queue_stats`, nor change a queue's
  table, and a table a later release adds gets nothing until it is listed. Because it can add a queue,
  `shoutory migrate` goes on only when no queue is partitioned or names a table other than the shared one.
- Rejected: a hand-written queue engine (infrastructure we do not reinvent).

## nodemailer 10.6.11

- Used for: the SMTP transport of the mail sender in `apps/api/src/jobs/mail-sender.ts`. SMTP is the only built-in
  transport; the operator brings any SMTP server through `SHOUTORY_SMTP_URL`.
- Licence: MIT-0 (`package.json` of the tarball says `MIT-0`; its `LICENSE` file is the MIT grant without the attribution
  clause). It has no runtime dependencies and ships its own type declarations, so no `@types` package is added.
- Published 2026-12-22 and taken on 2026-12-28, under 14 days, for its address-parsing fixes; the exclude line ends
  2027-01-05. Examined: the provenance attestation npm serves for it names `github.com/nodemailer/nodemailer`, the
  workflow `.github/workflows/release.yaml` and commit `3b92d1d60f42ae90170d3fa8e93b182e07e921e4`, which is the commit of
  the tag `v10.6.11`, and its digest is the locked integrity. Same publisher and provenance as 10.6.6, no install script,
  no dependency. The packed files of both releases were compared: no new child process, evaluated code, file or network
  call; one new host, the `Sequenzy` service preset, which we do not use. The changelog entries 10.6.7 to 10.6.11 were
  read; the address parser now names no mailbox for an ambiguous address. The forms of the operator's sender address
  send the same envelope and `From` line as under 10.6.6 (`mail-sender.test.ts`).
- Egress: the SMTP connection is an operator-configured outbound call that does not go through `egressFetch`; it is an
  operator egress exception that the egress policy lists.
- Advisories (read 2026-12-28): six still name 10.6.11, each fixed only in a later major, and none is reached.
  GHSA-7pv9-32cg-2c45 needs a hostile connection URL, and ours is the operator's own. GHSA-66j7-cqp9-q65m needs a
  `service` preset, and we pass a URL. GHSA-hx48-g5f7-gf47 and GHSA-cmwp-c7pw-77gh need a prototype pollution elsewhere
  in the application, and the second also the file and URL restriction flags, which we do not set because every
  attachment is bytes. GHSA-3p5m-c923-8vwg needs attachments fetched from an `href` with TLS options. GHSA-6jq5-7362-344c
  needs a hostile SMTP server's challenge: ours is the operator's, over TLS unless the URL says `requireTLS=false`.
  Move to 11.x as its own change.
- Rejected: a hand-written SMTP client and MIME composer (infrastructure we do not reinvent).

## @aws-sdk/client-s3 3.1189.0

- Used for: the optional S3-compatible storage driver in `apps/api/src/storage/s3-driver.ts` (put, get and delete of whole
  objects). Multipart upload is not used here and would need its own card.
- Licence: Apache-2.0. Published 2026-12-10, more than 14 days before adoption. No provenance attestation, so the packed
  files of the old and new releases were compared before the upgrade. Its install scripts: none (no package in its tree
  needs a build script, so `strictDepBuilds` stays satisfied).
- Egress: the SDK keeps its own HTTP handler; the operator-chosen endpoint is checked at start-up (http or https, no
  userinfo, no metadata or link-local host) until the egress policy lists S3 as an operator exception.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: `@aws-sdk/lib-storage` (multipart is not needed for the objects this driver writes); a hand-written SigV4 client
  (signing is infrastructure we do not reinvent); the MinIO client (its server is archived).

## @aws-sdk/s3-request-presigner 3.1189.0

- Used for: the presigned upload URLs of the S3 driver (`createS3Presigner` in `apps/api/src/storage/s3-driver.ts`), so a
  browser sends a file straight to the bucket and the API never reads its bytes. It is pinned to the version of
  `@aws-sdk/client-s3`.
- Licence: Apache-2.0. Published 2026-12-10, more than 14 days before adoption. No provenance attestation; its packed
  files were compared like the client's. Its install scripts: none (the install ran under `strictDepBuilds` with no build
  script added).
- Egress: it opens no connection; it only signs a URL for the operator's public endpoint (`SHOUTORY_S3_PUBLIC_ENDPOINT`,
  checked at start-up like the endpoint).
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: hand-written SigV4 query signing (signing is infrastructure we do not reinvent).

## react 19.3.1

- Used for: the user interface of `apps/web`.
- Licence: MIT. Published 2026-10-14, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: Preact and Solid (the accessible component library and the editor and calendar libraries chosen for the web app
  are built for React).

## react-dom 19.3.1

- Used for: rendering the React tree into the page (`apps/web/src/main.tsx`). It is pinned to the same version as `react`.
  In `apps/api` it is a development dependency only: `scripts/build-mail-html.mjs` renders the mail templates with
  `react-dom/server` into the committed `src/mail/html.generated.ts`, so the running API never loads React.
- Licence: MIT. Published 2026-10-14, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: server rendering (the web app is a same-origin static build, no SSR).

## react-router 8.5.4

- Used for: client routing in data mode (`createBrowserRouter`) in `apps/web/src/app.tsx`. Only the library packages are
  used; the framework tooling (`@react-router/dev`) is banned by lint.
- Licence: MIT. Published 2026-12-09, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: TanStack Router (a second routing model beside the pinned data-router loaders and actions); a hand-written
  router (infrastructure we do not reinvent).

## @tailwindcss/vite 4.3.5

- Used for: compiling Tailwind CSS in the Vite build of `apps/web` (a development dependency; the compiled CSS ships).
- Licence: MIT. Published 2026-11-06, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: `@tailwindcss/postcss` (one more config file for no gain); CSS-in-JS runtimes (the logical-utility lint is built
  on Tailwind class names).

## @vitejs/plugin-react 6.3.1

- Used for: the JSX transform and Fast Refresh in the Vite build of `apps/web` (a development dependency).
- Licence: MIT. Published 2026-12-02, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: `@vitejs/plugin-react-swc` (a native compiler binary for no need of ours).

## react-aria-components 1.23.0

- Used for: the accessible behaviour of the UI kit in `apps/web/src/ui` (button, text field, toast region). Components are
  styled with Tailwind; the library brings keyboard, focus and ARIA handling.
- Licence: Apache-2.0. Published 2026-12-02, more than 14 days before adoption. Its install scripts: none. No provenance
  attestation, so the packed files of the old and new releases were compared before the upgrade: no install script, new
  host or dynamic code.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Toast: the library exports its toast only with an `UNSTABLE_` prefix (`UNSTABLE_ToastRegion`, `UNSTABLE_ToastQueue`,
  `UNSTABLE_Toast`, `UNSTABLE_ToastList`, `UNSTABLE_ToastContent`). Any upgrade of this package re-checks those exports
  and the toast tests before it merges.
- Rejected: shadcn and Radix (React Aria is the chosen accessible component library); hand-written widgets (accessibility behaviour is infrastructure we
  do not reinvent).

## @fullcalendar/react 7.1.5

- Used for: the month, week, day and list views of the calendar screen in `apps/web/src/features/calendar`. Views come from
  its subpaths (`daygrid`, `timegrid`, `list`), the layout from `skeleton.css` and the look from its `classic` theme subpath,
  whose `--fc-classic-*` variables our stylesheet sets from the design tokens. Its `interaction` subpath is used for
  dragging a post to another day or time (`eventDrop`, `eventAllow`) and for a click on an empty cell (`dateClick`); a
  post is never resized, and the keyboard path stays move mode.
- Licence: MIT (the package and its two dependencies, `@fullcalendar/core` and `@full-ui/headless-calendar`, the only
  `@fullcalendar` and `@full-ui` entries of the lockfile; a contract test refuses any other). Published 2026-11-12, more than
  14 days before adoption. Its install scripts: none. Peer `temporal-polyfill` is already pinned.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: the premium scheduler packages (commercial licence); a hand-written calendar grid (the month and week layout with
  keyboard and zone handling is infrastructure we do not reinvent).

## @types/react 19.3.3

- Used for: the type declarations of `react` under strict TypeScript in `apps/web` (a development dependency). Types only, no
  runtime code.
- Licence: MIT. Published 2026-11-25, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it.
- Rejected: hand-written declarations (they drift from the library).

## @types/react-dom 19.3.0

- Used for: the type declarations of `react-dom` (`createRoot`) in `apps/web` (a development dependency). Types only, no
  runtime code.
- Licence: MIT. Published 2026-09-09, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it.
- Rejected: hand-written declarations (they drift from the library).

## tailwindcss 4.3.5

- Used for: the utility classes and the `@theme` token mechanism of `apps/web` (`src/index.css`); only logical utilities are
  allowed (a contract test refuses the physical ones). A development dependency; the compiled CSS ships.
- Licence: MIT. Published 2026-11-06, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: hand-written utility CSS (the token and logical-utility rules are built on Tailwind's names).

## @fontsource-variable/bricolage-grotesque 5.3.1

- Used for: the Latin display and heading face of `apps/web`, self-hosted as WOFF2 files that Vite bundles and the server
  serves from the same origin (no font CDN). The variable weight axis covers 200 to 800 in one file per script subset.
- Licence: OFL-1.1 (the SIL Open Font License; the package carries the licence text). Published 2026-12-06, more than 14 days
  before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: a font CDN (the web app makes no runtime call to a third-party host for fonts); vendoring the files by hand (the package keeps the licence and
  the subsets in step with each release).

## @fontsource/ibm-plex-mono 5.3.2

- Used for: the face of keys, ids and code in `apps/web` (`kbd`, `code`, `samp`, `pre`), self-hosted as a WOFF2 file that
  Vite bundles and the server serves from the same origin. Weight 400, Latin subset only: that is all the screens use.
- Licence: OFL-1.1 (the SIL Open Font License; the package carries the licence text). Published 2026-12-06, more than 14
  days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: the operating system's monospace face (it differs by platform, which moves every screenshot), a font CDN, and
  every weight and subset of the package (files no screen uses).

## @fontsource/ibm-plex-sans 5.3.1

- Used for: the Latin body and interface face of `apps/web` (weights 400, 500 and 600, Latin subset only).
- Licence: OFL-1.1 (the SIL Open Font License; the package carries the licence text). Published 2026-12-06, more than 14 days
  before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: a font CDN; Inter (the design uses IBM Plex Sans).

## @fontsource/ibm-plex-sans-arabic 5.3.1

- Used for: the Arabic face of `apps/web` for body, interface and headings (weights 400, 500, 600 and 700, Arabic subset only).
- Licence: OFL-1.1 (the SIL Open Font License; the package carries the licence text). Published 2026-12-06, more than 14 days
  before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: Cairo (the design uses IBM Plex Sans Arabic); a font CDN.

## happy-dom 21.0.4

- Used for: the DOM of the web unit tests (`vitest` environment `happy-dom`); a development dependency, never shipped.
- Licence: MIT. Published 2026-10-20, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: jsdom (heavier, and its extra dependencies add install weight for the same tests).

## @lingui/core 6.13.0

- Used for: the message catalogs and the `i18n` instance of `apps/web` (`src/i18n/i18n.ts`); ICU messages with Arabic's six
  plural forms. Every message carries an explicit dotted id.
- Licence: MIT. Published 2026-12-11, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: react-i18next and FormatJS (Lingui compiles catalogs at build time and has the macro transform the web app uses).

## @lingui/react 6.13.0

- Used for: `I18nProvider` and the `Trans` component (through its macro) in `apps/web`. Pinned to the same version as
  `@lingui/core`.
- Licence: MIT. Published 2026-12-11, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: a hand-written provider (infrastructure we do not reinvent).

## @lingui/cli 6.13.0

- Used for: reading `lingui.config.mjs` and compiling the PO catalogs for the Vite plugin (a development dependency, a peer
  of `@lingui/vite-plugin`), and `lingui check missing` in `pnpm verify`, which fails on a text without a translation.
  Catalog extraction is not run: the PO files are written by hand with explicit ids.
- Licence: MIT. Published 2026-12-11, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: compiled catalogs committed to the repository (nothing generated is committed).

## @lingui/format-po 6.13.0

- Used for: the PO catalog format named in `lingui.config.mjs` (a development dependency). PO is the format translators' tools
  read.
- Licence: MIT. Published 2026-12-11, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: JSON catalogs (fewer translator tools read them).

## @lingui/vite-plugin 6.13.0

- Used for: compiling the PO catalogs when they are imported and transforming the Lingui macros with its native transform, so
  no Babel step is needed (a development dependency).
- Licence: MIT. Published 2026-12-11, more than 14 days before adoption. Its install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: the Babel and SWC macro routes (extra plugin pins for the same transform).

## uqr 0.1.3

- Used for: turning the two-factor setup address into the QR matrix in `apps/web`, which the page draws as an inline SVG
  path. The address holds the secret, so it is encoded in the browser and never sent to a QR service.
- Licence: MIT. Published 2026-04-03, more than 14 days before adoption. No dependencies. Its install scripts: none (its
  `scripts` block holds build, lint and test commands only).
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: `react-qr-code` (pulls `prop-types` and `qrcode-generator`), `qrcode` (three dependencies, last release
  2024-08), `qrcode-generator` (556 KB).

## lucide-react 1.94.0

- Used for: the icons of `apps/web`, drawn as inline SVG and named by meaning in `src/ui/icon.tsx`, one import an icon so
  that only those are built in.
- Licence: ISC. Published 2026-12-17, 15 days old at adoption. No dependencies (React is a peer). Its install scripts:
  none (its `scripts` block holds build, test and type-check commands only).
- Advisories: it brings no dependency of its own. Re-read at each upgrade.
- Rejected: Tabler (MIT; as good, a larger set than needed), drawing each icon by hand (many paths to keep alike).

## cldr-dates-full 49.0.0 (with its peers cldr-numbers-full and cldr-core 49.0.0)

- Used for: the build-time generator of the time-zone city list (`apps/web/scripts/generate-zones.mjs`), which reads the
  English and Arabic exemplar cities and writes `apps/web/src/zones/cities.json` (a development dependency; nothing of it
  ships). The browser's `Intl` does not expose city names. The peers are installed by pnpm because the package asks for them
  (the lockfile pins both at 49.0.0); the generator reads only the two `timeZoneNames.json` files.
- Licence: Unicode-3.0 (OSI-approved, permissive, no copyleft; added to the licence allowlist). The generated file
  carries the Unicode copyright and licence notice the licence asks for. Published 2026-10-22, more than 14 days before
  adoption.
- Install scripts: none in any of the three (their `package.json` files have no `scripts` block and no dependencies).
- Advisories: `pnpm audit --audit-level=high` reported none after adding them. Re-read at each upgrade.
- Rejected: IANA last segments in English only (an Arabic page would show English cities), a hand-written list of about 80
  cities (drifts from CLDR and the server's zone list).

## @playwright/test 1.66.0

- Used for: the end-to-end specs in `e2e/` (a root development dependency; nothing of it ships). It drives one Chromium
  against the production image started from the self-host compose file. Its fake clock answers
  `Intl.DateTimeFormat().format(0)` with the epoch and not with the clock's time (1.65 was the first line that did).
- Licence: Apache-2.0. Published 2026-12-10, more than 14 days before adoption. The package has no install script; the
  browser is fetched only by `playwright install chromium`, at a revision the pinned package fixes, from the Playwright
  download hosts. It runs in CI and on a developer machine, never in the image; the stack it tests is built by compose
  from the digest-pinned base images of the Dockerfile.
- Advisories: none recorded at adoption (to be re-read at each upgrade).
- Rejected: the Playwright container image (the browser would need the app's network namespace to keep `localhost` for the
  `__Host-` cookies), and a hand-written browser driver.

## @better-auth/utils 0.5.2

- Used for: the end-to-end second-factor helper (`e2e/support/totp.ts`): `createOTP` from `@better-auth/utils/otp` and
  `base32` from `@better-auth/utils/base32` turn the secret the setup screen shows as text into the current code (a root
  development dependency; nothing of it ships). It is the library the server's own `better-auth` pin builds its codes
  with, and it is already installed at this version as a dependency of that pin.
- Licence: MIT. Published 2026-12-04, more than 14 days before adoption.
- Advisories: none published for the `better-auth/utils` repository since 2026-12-01 (read 2026-12-26).
- Rejected: hand-written TOTP (no hand-written crypto), `otpauth` and `otplib` (a second implementation beside the one
  the server uses, with more dependencies).

## @axe-core/playwright 4.14.1

- Used for: the screen quality specs in `e2e/` (a root development dependency; nothing of it ships). It runs the axe
  rules in the page Playwright drives, over every screen in both languages and both themes, and the specs require zero
  violations.
- Licence: MPL-2.0 (on the licence allowlist). Published 2026-11-24, more than 14 days before adoption. It depends on
  `axe-core` at `~4.14.1` (published 2026-11-16) and has a peer on `playwright-core`, which `@playwright/test` brings.
- Install scripts: none.
- Advisories: none recorded at adoption (to be re-read at each upgrade).
- Rejected: a hand-written rule set (the rules are infrastructure we do not reinvent) and a separate command-line
  scanner (it would not run inside the logged-in browser the specs already drive).

## @stryker-mutator/core 10.1.1

- Used for: the scheduled mutation run over the authorization and counting modules (a root development dependency; nothing of
  it ships and no commit runs it). A survived mutant shows a test that cannot fail against a realistic defect.
- Licence: Apache-2.0. Published 2026-10-23, more than 14 days before adoption. Transitive data licence: `caniuse-lite`
  (CC-BY-4.0, browser-support data, reached through Babel and listed once Stryker joined) is on the licence allowlist.
- Install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none at adoption. Two transitive packages are held at fixed versions
  by overrides in `pnpm-workspace.yaml` (`qs` 6.17.2 under `typed-rest-client`, published 2026-12-10, and `minimatch`
  11.0.13, published 2026-12-12); each is removed when Stryker ships the fixed version. Three reports still name
  `minimatch` 11.0.13 (read 2026-12-28), fixed in releases under 14 days old then: GHSA-x3pc-7mcg-p4r2 (11.0.14),
  GHSA-69rp-mmxg-f33g (11.0.23, and it names the locked `@isaacs/nonrecursive-glob-match` 1.1.0 too) and
  GHSA-p9q2-3w37-w9wr (11.0.25). Each needs a hostile pattern or hostile file names; here Stryker reads only the
  patterns and files of this repository, and nothing of it ships.
- Rejected: running the suite once per mutant through a command (it cannot map tests to mutants, so a run takes hours); a
  hosted mutation service (it would receive the source).

## @stryker-mutator/vitest-runner 10.1.1

- Used for: running the unit tests of the mutated modules for each mutant (a root development dependency; a peer of
  `@stryker-mutator/core` at the same version and of `vitest`). It maps each mutant to the tests that cover it.
- Licence: Apache-2.0. Published 2026-10-23, more than 14 days before adoption.
- Install scripts: none.
- Advisories: `pnpm audit --audit-level=high` reported none at adoption (to be re-read at each upgrade).
- Rejected: the `command` runner (it reruns the whole suite per mutant); the TypeScript checker plugin (not needed: the run
  uses vitest only).

## sharp 0.35.6

- Used for: decoding an uploaded image in a child process (`apps/api/src/jobs/media/`), stripping every kind of metadata
  and writing the `stripped` and `thumb` derivatives. It runs with a pixel limit, no cache and one thread, never in the
  server process.
- Licence: Apache-2.0. Its prebuilt libvips comes in platform packages (`@img/sharp-libvips-*` "LGPL-3.0-or-later",
  `@img/sharp-<platform>` "Apache-2.0" or "Apache-2.0 AND LGPL-3.0-or-later"): unmodified and dynamically loaded.
  `packages/testkit/licence-allowlist.json` names these packages (`allowedPackages`), never
  LGPL at large. Published 2026-11-28 with libvips packages 1.3.5, more than 14 days before adoption.
- Install scripts: none. The package has only a `build` script and no platform package has any (registry documents read
  2026-11-23); the install ran under `strictDepBuilds` with no build script allowed.
- Egress: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: `jimp` (pure JavaScript, no pixel limit through libvips and far slower); `imagemagick` and `graphicsmagick`
  binaries (a separate native install and a larger attack surface); a hand-written decoder.

## file-type 22.3.0

- Used for: naming the type of an uploaded file from its first 4100 bytes (`fileTypeFromBuffer`), so that the claimed
  type of a file is never trusted.
- Licence: MIT. Published 2026-10-29, more than 14 days before adoption. ESM only. Its install scripts: none.
- Egress: none.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Rejected: the client's `Content-Type` and the file extension (both are chosen by the sender); `mmmagic` and `libmagic`
  bindings (native modules).

## FFmpeg 9.0.3 (ffprobe and ffmpeg, stream copy only)

- Used for: `ffprobe` and `ffmpeg` in the production image (`/usr/local/bin`). `ffprobe` reads the size, duration and
  codec of an uploaded video; `ffmpeg` then copies its first picture and first sound, without re-encoding, into the same
  container with no container, stream or chapter metadata (`-map_metadata -1`, `-fflags +bitexact`), so a location or
  device tag never reaches a provider. Built from source in the `ffmpeg` stage of `docker/Dockerfile` and copied into
  both runtime targets; no distro package.
- Source: `ffmpeg-9.0.3.tar.xz`, released 2026-11-28 (more than 14 days before adoption), 12,088,292 bytes, sha256
  `ca9648b3add91f598ae8fecdddc18d8e58adc210efff22fd14a3ed39664aa7da`. The sha256 is what is trusted, not the place it
  came from. The stage tries three places in order, over https only, and checks what arrives: ffmpeg.org
  (`https://ffmpeg.org/releases/`), Buildroot's mirror (`https://sources.buildroot.net/ffmpeg/`) and Fedora's lookaside
  cache (`https://src.fedoraproject.org/repo/pkgs/rpms/ffmpeg/`, addressed by the sha512 in Fedora's `sources` file,
  read 2026-12-26). A source that fails or gives other bytes is left for the next; if none gives the pinned file the
  build stops.
- Signature: checked once, at pin time (2026-12-26), with `gpg --verify` of `ffmpeg-9.0.3.tar.xz.asc` against
  `ffmpeg-devel.asc` from ffmpeg.org: a good signature made 2026-11-28 by the key with fingerprint
  `FCF9 86EA 15E6 E293 A564 4F10 B432 2F04 D676 58D8`, the fingerprint https://ffmpeg.org/download.html names (read
  2026-12-26). Limit: the key, the page and the tarball all come from ffmpeg.org, so this shows the tarball matches the
  key the site names, not that the key is the maintainers'. The `.pq.asc` post-quantum signatures the page also
  lists were not checked. The build verifies only the sha256.
- Licence: LGPL-2.1-or-later, as built: no `--enable-gpl`, no `--enable-nonfree`, no external libraries. The
  image test reads `-buildconf` of both binaries and fails on either option. The source the image was built from is
  attached to each release, before any image is tagged.
- Configure line: `--disable-everything --disable-autodetect --disable-network --disable-doc --disable-ffplay
  --disable-x86asm --enable-protocol=file --enable-demuxer=mov,matroska --enable-muxer=mp4,mov,webm`. No encoders,
  decoders or parsers: width, height, duration and codec name were present for h264, hevc and vp9 fixtures without them
  (a parser adds only profile and level), and a stream copy decodes nothing. The `ffmpeg` program pulls in the few
  filters and bitstream filters its own build rules select. `--disable-x86asm` avoids a nasm install; neither tool uses
  assembly here. `-protocols` of both lists only `file`. The image smoke test plants a location in a QuickTime movie and
  an mp4, runs the shipped copy, and fails if ffprobe or the copy's bytes still show it or the picture changed.
  `--disable-autodetect` also leaves out zlib, so a QuickTime file with a compressed `moov` cannot be probed and is to
  be rejected as unreadable.
- Source offer: the source is the unmodified upstream tarball above, so the URLs, the sha256 and the configure
  line are the whole offer; they are in `docker/Dockerfile` at the tag of each release. Libraries are linked
  statically into the binary; it links only glibc (`libc`, `libm`) dynamically.
- Size and build: stripped on amd64, `ffmpeg` 3.89 MB and `ffprobe` 3.66 MB (measured on 9.0.2, 2026-11-25).
  The stage builds in a few minutes cold and about 1 second cached (12 cores).
- Build packages (VERIFY): `gcc`, `make`, `libc6-dev`, `xz-utils`, `curl` and `ca-certificates` come from Debian 13's
  package index at build time and are not pinned, because they are never shipped and a pin would break at each Debian
  security rebuild. Seen 2026-11-23: gcc 4:14.2.0-1 (GCC 14.2.0-19); seen 2026-12-26: make 4.4.1-2, libc6-dev
  2.41-12+deb13u6, xz-utils 5.8.1-1+deb13u2, curl 8.14.1-2+deb13u7, ca-certificates 20250419+deb13u1. Verify by reading
  the version lines of a fresh stage build. A `libc6-dev` newer than the glibc of the distroless runtime would stop the
  binary from starting there; the image smoke test runs it in the runtime image and fails on that.
- Egress: none; the binary has no network protocol.
- Upgrade: a manual, reviewed bump of the version, the sha256, the sha512 in Fedora's address and this card;
  Renovate has no rule for the tarball. A new release is adopted only after 14 days.
- Rejected: Debian's `ffmpeg` and `ffmpeg-static` (GPL builds, an unpinned codec set); a network-capable probe (every
  input is a local file).

## temporal-polyfill 1.0.9

- Used for: the global `Temporal` in `apps/web` for browsers that lack it, so the composer computes the same moment in
  the post zone and in the member's own zone with the same time module the server uses. It is loaded only when the
  browser has no `Temporal`. The calendar library needs it as a peer (`^1.0.7`). The server keeps
  Node's native `Temporal`.
- Licence: MIT. Published 2026-11-29, more than 14 days before adoption. Dependencies: `temporal-spec` 1.0.1 (types)
  and `temporal-utils` 1.0.5 (MIT, published 2026-11-29). Install scripts: none for either (their `scripts` blocks hold
  build, lint and test commands only). No provenance attestation, so the packed files of the old and new releases were
  compared before the upgrade: no install script, new host or dynamic code.
- Advisories: `pnpm audit --audit-level=high` reported none after adding it. Re-read at each upgrade.
- Checked at adoption (1.0.8): it reads the same offsets as Node's native `Temporal` and `Intl` for every zone of the
  scheduling vector table, and answers `getTimeZoneTransition` like the native one.
- Rejected: `luxon`, `moment-timezone` and `date-fns-tz` (a second zone engine that would disagree with the server in
  gaps and folds), and hand-written offset arithmetic.

## size-limit 14.3.0 and @size-limit/file 14.3.0

- Used for: the `size-budget` check, which reads the web build and fails when the entry script, all scripts or all
  stylesheets pass a fixed gzip limit (root development dependencies; nothing of them is shipped).
- Licence: MIT for both. Published 2026-10-22, more than 14 days before adoption. `size-limit` depends on `lilconfig`
  3.1.4 (MIT) and `nanospinner` 1.2.2 (MIT, published 2024-12-09, one dependency: `picocolors`); `@size-limit/file` has none.
  The package manager's release-age and licence checks passed on install.
- Advisories: none read at adoption (to be re-read at each upgrade).
- Rejected: a hand-written gzip script (a second place for the glob and limit rules, and infrastructure is not reinvented).
  Only the file plugin is used, because the check reads the files the build already wrote.

## web-vitals 6.2.3

- Used for: the measurement run of web vitals (LCP, INP and CLS) in a real browser. The package's browser build is read from
  `node_modules` and injected into the page by Playwright; it is never fetched from a CDN, never part of the app and never
  shipped (a root development dependency).
- Licence: Apache-2.0, on the allowlist. Published 2026-10-05, more than 14 days before adoption. It has no dependencies.
- Advisories: none read at adoption (to be re-read at each upgrade).
- Rejected: reading the browser's performance entries by hand (the package applies the rules the web.dev thresholds are
  defined with, such as the hidden-page and back-forward-cache cases); Lighthouse (a second tool for a lab score with its own
  throttling model).

## @modelcontextprotocol/server 2.5.0

- Used for: the `/mcp` endpoint of the API: the per-request Streamable HTTP handler (`createMcpHandler`), the tool registry and
  the protocol envelope of the 2026-07-28 revision with the 2025-11-25 stateless leg. Server only; it holds no state between
  requests and opens no stream.
- Licence: Apache-2.0, on the allowlist. Published 2026-12-08, more than 14 days before adoption. Its dependencies are `zod`
  (already pinned), `@modelcontextprotocol/core` of the same version and `@opentelemetry/api` `~1.9.0`, which installs
  1.9.1 (Apache-2.0, published 2026-03-25) beside the 1.10.0 we declare. The library's telemetry is off unless asked for.
- Advisories: none published for the `modelcontextprotocol/typescript-sdk` repository from 2026-12-01 to 2026-12-26.
- Rejected: `@modelcontextprotocol/sdk` 1.x (no 2026-07-28 envelope and no per-request handler); a hand-written JSON-RPC and
  Streamable HTTP layer (protocol code is infrastructure we do not reinvent).

## @modelcontextprotocol/client 2.5.0

- Used for: the browser journey in which an agent connects to `/mcp` as a real client would. Development dependency of the
  root package only; nothing of it ships.
- Licence: Apache-2.0, on the allowlist. Published 2026-12-08, more than 14 days before adoption, and the same version as
  the server; 2.6.0 was 10 days old and was not taken. Changes since 2.4.0 are all opt-in. Its dependencies are `zod`,
  `jose`, `cross-spawn`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `@modelcontextprotocol/core` of the same
  version (one copy installed) and `@opentelemetry/api` `~1.9.0`, already installed.
- Provenance: the registry's SLSA v1 attestation names `modelcontextprotocol/typescript-sdk`, workflow `release.yml` on
  `main`, commit `afbf9de8303246c7af7a60fa5baa5c85fe6e20db`.
- Advisories: every published advisory of the client is fixed by 2.3.0 (read 2026-12-27).
- Rejected: hand-written protocol and authorization requests in the test, which would prove our own reading of the
  protocol and not what a client does.

## k6 2.4.0 (a container image, not an npm package)

- Used for: the breakpoint scenarios of the measurement run. It runs as the image `grafana/k6` pinned by digest in the
  image table of `scripts/verify.mjs` and pulled by `measure.yml`; it is never installed, bundled or shipped, as with the
  scanner images, so the npm licence allowlist does not apply to it.
- Licence: AGPL-3.0. Because the image is only run as a separate process in CI against the app, the app and its code are not
  combined with it.
- Published: v2.4.0 on 2026-11-12, more than 14 days before adoption.
- Rejected: a hand-written load generator (the arrival-rate scheduling is the part a load test has to get right, and
  infrastructure is not reinvented). Other load tools were not evaluated.

## Caddy 2.11.9 (a container image, not an npm package)

- Used for: the load balancer in front of two copies of the API in the stress measurements. It runs as the image
  `caddy:2.11.9-alpine` pinned by digest in `perf/measure/compose.stress.yml`; it is never installed, bundled or shipped.
- Licence: Apache-2.0.
- Published: the image was pushed on 2026-11-13, more than 14 days before adoption.
- Rejected: a hand-written proxy (infrastructure is not reinvented). Other balancers were not evaluated.

## Toxiproxy 2.13.0 (a container image, not an npm package)

- Used for: the network faults (reset, delay, silence, closed link) between the app and its database, a provider, the mail
  server and the storage in the stress measurements. It runs as the image `ghcr.io/shopify/toxiproxy:2.13.0` pinned by
  digest in `perf/measure/compose.faults.yml`; it is never installed, bundled or shipped.
- Licence: MIT.
- Published: the image was built on 2026-10-14, more than 14 days before adoption.
- Rejected: a hand-written proxy (infrastructure is not reinvented). Other fault proxies were not evaluated.

## pyright 1.1.414

- Used for: the strict type check of the Python client and its flow program (a root development dependency; never
  shipped). It runs on Node with its bundled type stubs and needs no Python.
- Licence: MIT. Published 2026-09-09, more than 14 days before adoption. Its only dependency is the optional `fsevents`.
- Advisories: none read at adoption (to be re-read at each upgrade).
- Rejected: mypy (a second toolchain installed with pip, with its own pins and hashes); no check (the package ships
  `py.typed`, so its types are part of what callers get).

## oasdiff 1.44.0 (a container image, not an npm package)

- Used for: comparing the public API document with the one of the last release (`scripts/api-compat.mjs`). A check only:
  the image is pinned by digest, runs with no network and is never part of the product.
- Licence: Apache-2.0. Published 2026-12-13, 14 days before adoption.
- Advisories: four moderate ones are listed (2026-06-01 to 2026-11-25), about external references, git revisions and
  uploading a comparison. The check passes two local files with external references off and uses none of the other two.
- Rejected: a comparison of our own (finding what breaks a client is what the tool is for); `openapi-diff` (a package
  tree to pin for the same answer).

## fast-check 4.11.0

- Used for: property tests of zone resolution, text counting and the ledger's moves, which draw many inputs and print
  the seed that failed. A development dependency of `core` and `testkit` only; nothing of it is shipped.
- Licence: MIT. Published 2026-11-21, more than 14 days before adoption; 4.11.1 and 5.0 were younger. It depends on
  `pure-rand` 8.4.2 (MIT, published 2026-07-10) and nothing else.
- Advisories: the vulnerability scan of the lock file reads both.
- Rejected: tables alone (a person picks the rows, so they miss the inputs nobody thought of); a generator of our own.

## ai 7.1.7

- Used for: the one text call to a customer's AI provider, in `packages/ai/src/vercel-adapter.ts`, the only file that
  imports it or an `@ai-sdk` package. Server only, about 24 MB installed with the rest of the set; no install script.
- Licence: Apache-2.0. More than 14 days old at adoption (2026-12-30): the workspace's minimum release age took it.
- How it is held: it reads keys and addresses from the environment, retries, downloads file addresses itself, records
  telemetry and prints warnings unless told otherwise. The adapter always passes the key, the address and the `fetch`,
  sets no retry, telemetry off and warnings off, takes files as bytes only, and turns every error into its own, because
  the library's error holds the request and the answer. `packages/ai/test/contract/providers.test.ts` checks the calls.
- Advisories: the ones listed for `vercel/ai` name harness packages only; `pnpm audit --prod` reported none at adoption.
- Rejected: each provider's own SDK (four clients and four error shapes to hold); requests of our own for the text call.

## @ai-sdk/openai 4.0.136

- Used for: the request and answer shapes of OpenAI, in `packages/ai`.
- Licence: Apache-2.0. More than 14 days old at adoption.
- Advisories: none recorded at adoption (to be re-read at each upgrade).
- Rejected: OpenAI's own SDK (another client and error shape to hold).

## @ai-sdk/anthropic 4.0.121

- Used for: the request and answer shapes of Anthropic, in `packages/ai`.
- Licence: Apache-2.0. More than 14 days old at adoption.
- Advisories: none recorded at adoption (to be re-read at each upgrade).
- Rejected: Anthropic's own SDK (another client and error shape to hold).

## @ai-sdk/openai-compatible 3.0.106

- Used for: the request and answer shapes of the two providers that speak OpenAI's shape and of a customer's own server,
  in `packages/ai`.
- Licence: Apache-2.0. More than 14 days old at adoption.
- Advisories: none recorded at adoption (to be re-read at each upgrade).
- Rejected: the vendor packages for those two providers (two more trees for the same call).

## The dependencies of those four

- `@ai-sdk/gateway` 4.0.169, `@ai-sdk/provider` 4.0.41, `@ai-sdk/provider-utils` 5.0.93 (all Apache-2.0, published
  2026-12-15), `@vercel/oidc` 3.2.0 and `@workflow/serde` 4.1.0 (Apache-2.0), `eventsource-parser` 3.1.1 and
  `@standard-schema/spec` 1.1.0 (MIT), `json-schema` 0.4.0 (AFL-2.1 or BSD-3-Clause; taken as BSD-3-Clause). All more
  than 14 days old at adoption.
- The gateway client is installed and never used: the adapter passes a model object, so no name is resolved through it.
- Advisories: `provider-utils` GHSA-866g-f22w-33x8 is closed from 5.0.1; `pnpm audit --prod` reported none at adoption.

## flit_core 4.2.0 (a Python package, not an npm package)

- Used for: building the wheel and the source archive of the Python client. Pinned with its hashes in
  `packages/sdk-python/requirements.txt`, which the vulnerability scan reads; never shipped inside the package.
- Licence: BSD-3-Clause. Published 2026-10-27, more than 14 days before adoption. It has no dependencies.
- Advisories: none listed by the package index at adoption (to be re-read at each upgrade).
- Rejected: `build` with a back end (three more tools to pin, while `flit_core` builds both files through its own build
  interface); setuptools (far larger than a pure-Python package needs).

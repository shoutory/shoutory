# Shoutory

Shoutory is a self-hostable social media scheduling and publishing tool for teams and agencies. It plans, approves,
schedules and publishes posts to several networks, and records every external effect so a post is never published
twice and an unclear outcome is never reported as success.

This repository is the open core, licensed under AGPL-3.0-only.

## Quick start

You need Docker with Compose 2.24 or later, and Git. These lines are for Linux and a shell such as bash:

```sh
git clone https://github.com/shoutory/shoutory.git
cd shoutory
docker build -f docker/Dockerfile --build-arg SHOUTORY_RELEASE_CHANNEL=stable --build-arg SHOUTORY_SOURCE_COMMIT="$(git rev-parse HEAD)" -t shoutory .
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -w /work shoutory init http://localhost:3000
echo SHOUTORY_IMAGE=shoutory >> docker/.env
docker compose -f docker/compose.yml up -d --wait
docker compose -f docker/compose.yml run --rm shoutory admin link
```

Open the link the last line prints within an hour, and set your name, address and password. That account is the admin of
this installation; running the last line again with `--email <address>` is how an admin who lost the password gets back in.

- In Git Bash on Windows, start the `init` line with `MSYS_NO_PATHCONV=1 ` (then a space, then `docker run`). Without
  it Git Bash rewrites `/work` into a Windows path, and Docker answers that the working directory is invalid.
- `init` writes `docker/.env` and `docker/keys.env` with new random passwords and keys. Keep a safe copy of
  `keys.env`: the stored secrets cannot be read without it. It never overwrites either file.
- Open the app with Chrome, Edge or Firefox on the same computer. Safari, and any other computer, need HTTPS: put a
  reverse proxy with TLS in front, give `init` that address, and see [Self-hosting](#self-hosting).
- A database volume left from an earlier try keeps its old passwords, which the new files do not match. When there is
  nothing to keep, `docker compose -f docker/compose.yml down --volumes` removes it.
- Without a mail server you can still [invite people by link](#without-a-mail-server). Password sign-up and the other
  mail actions say that mail is not set up; set `SHOUTORY_SMTP_URL` and `SHOUTORY_MAIL_FROM` in `docker/.env` and run
  the `up` line again to turn them on.
- A hosting panel with a console inside the app's container, and no Compose, runs the command as
  `/nodejs/bin/node /app/apps/api/dist/main.js admin link`.

**Last step, once the server has a public address: check it from outside.** Have something that runs elsewhere, such as
an uptime monitor (a hosted one, or one you run on another machine), ask for `https://<your address>/readyz` every few
minutes, and set it so that it mails you or rings your phone when it fails. `/readyz` answers 200 when the app can do
its own work, and an error while a database migration is missing, the database cannot be reached or is a restored copy,
or a key is not loaded. A stopped worker on another container does not show there: [`/statusz`](#running-the-api) does.

The rest of this page is for people who work on the code, and the reference for running it.

## Requirements

- Node.js 26.15.1 (see `.nvmrc`)
- pnpm 12.29.0 (the `packageManager` field selects it: a pnpm already installed downloads that version itself)
- Python 3.11 or later for `pnpm verify`; `SHOUTORY_PYTHON` names it when `python` on the path is not it

## Getting started

```sh
pnpm install --frozen-lockfile
pnpm verify
```

`pnpm verify` is the one check command. It runs the type check, lint, dead-code check, unit, integration and contract
tests, the check that no language lacks a translation, and the repository guard, and prints the files each step ran.
`pnpm verify --quick` runs the type check, lint, dead-code check, missing-translation check, invariants, repository
contract tests, repository guard, the unit tests of changed small packages and the database catalogue tests. It needs the
variables of the [local database](#local-database) exported; it does not replace the full run. Without Docker it leaves
out the two contract test files that run containers, by name, and CI runs them.

On a clean tree it adds a receipt (the tree and its result) to `.artifacts/receipts.jsonl`. `pnpm verify --files <test
files>` runs the named files whole and records each. Without Docker, a change to what a left-out file checks keeps
`--quick` red until that file has its own green receipt.

CI runs the same checks, each as its own step under the name `pnpm verify --only` takes. The one required status, `ci`,
is green only when every check passed, and its run summary names each red check as job/check. A release, a package
publish and the nightly image are built only from a commit whose `ci` run is green.

## Local database

The integration tests and `shoutory migrate` need PostgreSQL 18 with the database roles of `docker/postgres/init.sql`. In
a POSIX shell (Git Bash on Windows):

```sh
eval "$(node scripts/test-db.mjs up)"   # starts the database and exports the variables the tests read
node scripts/test-db.mjs down           # removes it with its data
```

Its passwords are low-entropy development values; never reuse a real password. These development database values are for
the container and the tests only; the API refuses them at start-up. A test run without a reachable database fails; it
never skips.

### Local S3 simulator

The S3 driver's tests run against the Versity S3 gateway, a small Apache-2.0 server. Start it with the keys the tests carry
(throwaway values) and a temporary folder for its data, then export its address:

```sh
MSYS_NO_PATHCONV=1 docker run -d --name shoutory-s3 -p 127.0.0.1:7070:7070 --tmpfs /data \
  versity/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158 \
  --access shoutory-s3-access-1 --secret shoutory-s3-secret-1 posix /data

export SHOUTORY_TEST_S3_URL=http://127.0.0.1:7070
```

An unsigned request to it is answered 403, which is how to tell it is up. A test run without `SHOUTORY_TEST_S3_URL` fails; it
never skips. `pnpm verify` does not start containers. Remove it with `docker rm -f shoutory-s3`.

`docker/compose.yml` starts the same PostgreSQL bound to `127.0.0.1` only. It takes every credential from the
environment and refuses to start when one is unset, so export a password for each role
(`SHOUTORY_DATABASE_PASSWORD_OWNER`, `_APP`, `_WORKER`, `_AUTH`, `_READONLY`) and a superuser password first, then run
`docker compose -f docker/compose.yml up -d`:

```sh
export SHOUTORY_POSTGRES_PASSWORD=postgres-dev-password
```

## Self-hosting

The same file also runs Shoutory: `docker compose -f docker/compose.yml up -d` starts PostgreSQL, applies the migrations
once (`migrate`), then starts the app on `127.0.0.1:3000` and, beside it, as many workers (`worker`) as
`SHOUTORY_WORKERS` says, none by default. It sets PostgreSQL's `max_connections` to 200, or to
`SHOUTORY_MAX_CONNECTIONS`; an install made before it did so has its PostgreSQL container made again at the next `up`,
a short stop, once. Both settings go in `docker/.env`; [growing](docs/self-host/scaling.md#growing) says when to change
them. It reads the image from `SHOUTORY_IMAGE` (default
`ghcr.io/shoutory/shoutory:stable`) and refuses to start until every variable in [Configuration](#configuration) it names
is set. To build the image yourself instead of pulling it, run
`docker build -f docker/Dockerfile --build-arg SHOUTORY_RELEASE_CHANNEL=stable --build-arg SHOUTORY_SOURCE_COMMIT="$(git rev-parse HEAD)" -t shoutory .`
and set `SHOUTORY_IMAGE=shoutory`. The commit is what the About page links as the source of a build of your own.
Behind a reverse proxy, set `SHOUTORY_TRUSTED_PROXIES` to the proxy's address as the container sees it (a CIDR range, for
example the compose network's); while it is empty no `X-Forwarded-For` is believed and every request appears to come from
the proxy. The optional settings (`SHOUTORY_MAIL_MARKETING_FROM`, `SHOUTORY_MAIL_DKIM_SELECTOR`, `SHOUTORY_STORAGE_DRIVER`
and the `SHOUTORY_S3_*` ones) reach the app when they are set where you run compose. The listen port and address are fixed
by the published `127.0.0.1:3000` port, so `SHOUTORY_PORT` and `SHOUTORY_HOST` are not passed.
The container runs as a non-root user with a read-only filesystem, keeps uploads in the `/data` volume and the records
a restore needs in the `/ledger` volume, and `pnpm verify --only image-smoke` (needs Docker) checks the built image end
to end. It also fails on a known vulnerability scored 7.0 or above, or not scored at all; one that is accepted for a time
is listed in `docker/image-exceptions.json` as `{"id": "…", "reason": "…", "until": "YYYY-MM-DD"}`.

### Updating PostgreSQL

The compose file pins PostgreSQL 18.7. Take the new compose file first. An install on an earlier 18.x gets 18.7 at the
next `up`, with no dump or restore.

18.7 fixes faults that could leave a GIN index without some rows. Shoutory has one GIN index. It serves the search by tag
in the media library. A fresh install needs nothing. After an update, rebuild the index once. This can run while the app
is in use:

```sh
docker compose -f docker/compose.yml exec postgres psql -U postgres -d shoutory -c 'REINDEX INDEX CONCURRENTLY app.media_assets_tags_idx'
```

### Without a mail server

- Invite someone as usual: the app shows the invitation's link once, for you to copy or send through your own chat or
  mail. Whoever opens it chooses a name and a password and joins.
- You can open your own link too, and would then hold the account of that address. Give a link only to the person it
  names.
- Someone who forgot their password gets a one-hour link from an instance admin, on the Users page. It sets a new
  password and keeps the second factor.
- Once you set up mail, an account made from an invitation link cannot sign in, and its API keys and connected apps
  stop, until its person asks for a link on the sign-in page. The link lets them choose the password again, and they
  keep what they belong to. Their keys, connected apps, second factor and the review links they copied are ended then.
- After such a take-over, look at the pending invitations and the audit log for what was done in that name before.
- A client's approval link can be copied too. An Owner turns on "The team may copy approval links and send them" on
  the share links page, and a member who manages the client page then shows a link and sends it. It opens once, on one
  device, and lasts 14 days.
- Whoever holds a copied link acts as the client. Each approval through it names the member who made the link, and that
  member cannot use it to approve work of theirs that needs another person.
- One member may make links for two contacts, so a step that needs two approvals can be met through them. The record
  then names that member twice.
- Turning the switch off stops every copied link at once. So does the maker losing the right or being suspended. Mailed
  links are not touched.

On `SIGTERM` the app finishes the posts it is sending before it ends, for up to 110 seconds, so that none is left for
a person to check. The compose file gives it 120 seconds. Anywhere else, give the container as long: on Kubernetes set
`terminationGracePeriodSeconds: 120`, on Amazon ECS `stopTimeout: 120`, with plain Docker `docker stop --time 120`.

The compose healthcheck calls `/readyz`. To watch the installation from outside, set `SHOUTORY_STATUS_TOKEN` and have
your monitor read `/statusz` with it, which answers 503 when something is wrong: a stopped worker shows there and nowhere
else ([Running the API](#running-the-api)).
`SHOUTORY_WORKER_HEALTH_PORT` matters only where the worker runs as a container of its own.

The image carries `ffprobe` and `ffmpeg` (LGPL-2.1-or-later, no GPL or nonfree options) in `/usr/local/bin`. They are
built from the unmodified FFmpeg 9.0.3 source in the `ffmpeg` stage of [`docker/Dockerfile`](docker/Dockerfile), which
holds the tarball URL, its sha256 and the configure line; the build has no encoder or decoder, reads and writes local
files only and has no network protocol. The same source is attached to each release. The image sets `SHOUTORY_FFPROBE_PATH` and `SHOUTORY_FFMPEG_PATH` to them, and
the compose file leaves both as the image set them, so videos are accepted on a compose install too; to turn video off
there, set both to an empty value in a compose override file. An
uploaded mp4, QuickTime or webm video is probed for its size, duration and codec (15 seconds at most), then copied
without re-encoding into the same container with its first picture and first sound only and no metadata (no location,
no device or encoder tags; 10 minutes at most). A video recorded on its side is stored at the size it is shown. The
video becomes ready only with that copy, and the copy is what a provider receives; [`docs/dependencies.md`](docs/dependencies.md)
records the signature check and the build packages. When upgrading: a video made ready before the copy existed has none,
so a post cannot use it and a scheduled post that holds it stays scheduled until the video is uploaded again.

The worker handles uploaded media one file at a time, apart from its other work, and gives each file up to 30 minutes
while it keeps its claim on it. Within that time it copies the original from storage and writes what it derives back, so a
5 GiB video needs about 17 MiB/s between the worker and storage. With driver `s3` a file above 64 MiB is written in parts
of 16 MiB, so the worker holds at most about 150 MiB of it in memory whatever its size.

### Database connections

Each process opens fixed pools, so PostgreSQL's `max_connections` (check it with `SHOW max_connections`; the default is 100,
of which 3 are reserved for superusers) must cover their sum. Role `api` holds 21: the app pool (10), the auth pool (10) and
the live-updates listener (1). Role `worker` holds 54: its pool (40), the auth pool (10) and the queue client (4). Role `all`
holds 75, both together. Add up to 2 for a `shoutory migrate` run (the migration runner, then the queue install), one at a
time for `audit verify` and `secrets check` (their pool holds at most 10), and your backup and monitoring clients. Several processes against one server add up, so raise `max_connections` before you scale out (the compose file
sets 200: [growing](docs/self-host/scaling.md#growing)). There is no pool-size variable; the sizes follow the providers'
declared concurrency.

A connection is held only while a transaction runs, and every session starts with a statement timeout of 30 seconds, an
idle-in-transaction timeout of 60 seconds and JIT off (a short query can spend far longer compiling than running). A session
the server ends for the second reason leaves
`terminating connection due to idle-in-transaction timeout` in the PostgreSQL log, and its request fails after the
transaction rolls back. A caller that waits more than 5 seconds for a free pool connection, or finds the server at
`max_connections` (SQLSTATE `53300`), gets 503.

Behind PgBouncer in transaction mode, set `ignore_startup_parameters = options`: the sessions send their timeouts and the
JIT setting as a startup option, which PgBouncer otherwise refuses. PgBouncer then ignores that option (its documentation says
unknown parameters inside `options` are "ignored"), so the two timeouts do not apply and JIT stays at the server's setting.
Set all three on the roles instead, with `ALTER ROLE shoutory_app SET idle_in_transaction_session_timeout = '60s'`,
`ALTER ROLE shoutory_app SET statement_timeout = '30s'` and `ALTER ROLE shoutory_app SET jit = off`, and the same three for
`shoutory_worker` and `shoutory_auth`. The live-updates listener and `shoutory migrate` hold a session across transactions
(`LISTEN`, an advisory lock), so point them at PostgreSQL directly.

### Suspending an account

Suspending an account stops its sign-ins, API keys and connected apps at once, but posts it had already scheduled still go
out; to stop a workspace's posts as well, archive the workspace.

### When something is wrong

Publishing that stands still, a lost key, uploads that fail and a bad release:
[docs/self-host/runbooks.md](docs/self-host/runbooks.md).

### Backup and restore

Keep all of these: the database, the files, the ledger, both settings files, the release, the reverse proxy's settings,
Compose override files, the `tls` folder, the DNS records and the cron job. What each is, what is lost without it, how
to back up, restore and move to another server:
[docs/self-host/backup-restore.md](docs/self-host/backup-restore.md).

### Release channels

Releases are cut by hand: a maintainer runs the `release` workflow on `main` (or `beta`), which opens the release pull
request; merging it tags the release. No release pull request opens after an ordinary merge. Every GitHub release is
marked as a prerelease until launch; the version numbers stay plain semver.

Release images are published to `ghcr.io/shoutory/shoutory` for `linux/amd64` and `linux/arm64`. A stable release `1.2.3` is
tagged `1.2.3`, `1.2`, `1` (the major tag is left out while the major is 0) and `stable`; a beta release `1.3.0-beta.2`
is tagged `1.3.0-beta.2` and `beta` and never moves `stable`; the build of `main` is tagged `nightly` and
`nightly-YYYYMMDD`. Each release image also has a `-debug` variant under the exact tag plus `-debug` (for example
`1.2.3-debug`, and `beta-debug` for the beta channel), which adds a shell for support. Release images are signed with
cosign and carry an SBOM and a build provenance attestation; check one with
`cosign verify --certificate-identity https://github.com/shoutory/shoutory/.github/workflows/release.yml@refs/tags/v1.2.3
--certificate-oidc-issuer https://token.actions.githubusercontent.com ghcr.io/shoutory/shoutory@<digest>`. The nightly
image is not signed, is built for `linux/amd64` only, and is not built again while `main` has not moved.

A release's notes are made from the commits on `main`. What an operator must know before updating appears there under
"BREAKING CHANGES", from the `BREAKING CHANGE:` footer of the commit that made it so. Read it, and take a
[backup](docs/self-host/backup-restore.md), before you update.

After a release, whoever made it empties `apps/api/openapi/accepted-breaks.txt` down to its header: a line that matches
no change fails the check.

## Configuration

The process refuses to start when a secret is missing, empty, shorter than its floor, all zero, or equal to an example
value shown in this file. No secret has a default, and the error names the variable, never its value. The process also
requires `TZ=UTC`.

| Variable                                                                    | Holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHOUTORY_ACTIVE_KEY_ID`                                                    | The id of the key that seals new secrets: 1-32 characters from `a-z`, `0-9` and `-`                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SHOUTORY_KEK_<ID>`                                                         | A key-encryption key: base64 of exactly 32 random bytes; the id in uppercase with `-` as `_`                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SHOUTORY_HMAC_PEPPER`                                                      | The pepper for API-key and token digests: at least 32 bytes                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SHOUTORY_HMAC_PEPPER_PREVIOUS`                                             | Peppers used before, separated by commas: what was made under one still works. `shoutory secrets check` names one that is still needed                                                                                                                                                                                                                                                                                                                                                                      |
| `SHOUTORY_AUDIT_SIGNING_KEY`, `SHOUTORY_AUDIT_SIGNING_KEY_ID`               | Optional, no default. The Ed25519 key that signs each closed audit day: base64 of a PKCS#8 DER key, with its id (1-32 characters from `a-z`, `0-9` and `-`). The start refuses a key of the wrong size, an all-zero key, or one that repeats the pepper, the session secret or a key-encryption key. Without it audit days stay "unsigned"                                                                                                                                                                  |
| `SHOUTORY_AUDIT_PUBLIC_KEY_<ID>`                                            | A public key that audit heads are verified against: base64 of an SPKI DER key, the id in uppercase with `-` as `_`. The signing key's own public half is always known; keep the public keys of retired signing keys here so old days still verify                                                                                                                                                                                                                                                           |
| `SHOUTORY_SESSION_SECRET`                                                   | The session and two-factor secret: at least 32 bytes                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SHOUTORY_SMTP_URL`                                                         | The mail server, `smtp://` (STARTTLS required; add `?requireTLS=false` for a loopback relay with no TLS) or `smtps://`, with its credentials; set it and `SHOUTORY_MAIL_FROM` together or neither                                                                                                                                                                                                                                                                                                           |
| `SHOUTORY_MAIL_FROM`                                                        | The sender of transactional mail (`user@domain` or `Name <user@domain>`); set it with `SHOUTORY_SMTP_URL` or not at all                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHOUTORY_MAIL_MARKETING_FROM`                                              | The sender of marketing mail; optional, and it must differ from `SHOUTORY_MAIL_FROM`: marketing mail is refused without it                                                                                                                                                                                                                                                                                                                                                                                  |
| `SHOUTORY_MAIL_DKIM_SELECTOR`                                               | The DKIM selector `shoutory mail check` looks up; required for an organization's own sender address to verify                                                                                                                                                                                                                                                                                                                                                                                               |
| `SHOUTORY_RELEASE_CHANNEL`                                                  | The release channel of this build, `stable` (default), `beta` or `nightly`; the image sets it, and the admin screen shows it                                                                                                                                                                                                                                                                                                                                                                                |
| `SHOUTORY_DATABASE_URL_OWNER`, `_APP`, `_WORKER`, `_AUTH`                   | One connection URL per database role; a process reads only its own: `api` app and auth, `worker` worker alone, `all` app, auth and worker. The owner URL is read by `migrate`, `audit verify` and `workspace` or `organization set-owner` only (run all but `migrate` with `-e SHOUTORY_DATABASE_URL_OWNER`)                                                                                                                                                                                                |
| `SHOUTORY_DATABASE_PASSWORD_OWNER`, `_APP`, `_WORKER`, `_AUTH`, `_READONLY` | The password each database role is created with; only the PostgreSQL container reads them, the app does not                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SHOUTORY_PUBLIC_ORIGIN`                                                    | The exact origin the web app is served from (`https://host[:port]`, no path, query or userinfo); no default; a worker may omit it                                                                                                                                                                                                                                                                                                                                                                           |
| `SHOUTORY_WEB_ROOT`                                                         | The absolute folder of the built web app; unset serves no web. Its `index.html` must hold exactly one inline script                                                                                                                                                                                                                                                                                                                                                                                         |
| `SHOUTORY_PORT`                                                             | The port the API listens on, 1-65535; default 3000                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SHOUTORY_TRUSTED_PROXIES`                                                  | Comma-separated CIDR ranges of the reverse proxies whose `X-Forwarded-For` is believed; empty (the default) trusts none                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHOUTORY_EGRESS_ALLOW_CIDRS`                                               | Comma-separated CIDR ranges of private addresses that user-supplied URLs may reach (self-host only); metadata and link-local ranges are always refused and a listed one stops the start; empty (the default) allows none. A name is asked of the name server, so a line in `/etc/hosts` no longer overrides a name DNS knows; with a range listed, a name DNS does not know is still looked up by the system, `/etc/hosts` included                                                                         |
| `SHOUTORY_AI_LOCAL_SERVERS`                                                 | Comma-separated exact origins of your own model servers (scheme, host, port, as in `http://ollama:11434`); anything else stops the start. A server an organization adds with exactly such an origin may use that port and `http`, and its address must then lie inside `SHOUTORY_EGRESS_ALLOW_CIDRS`; metadata and link-local addresses stay refused, and `http` to a public address is refused. Only AI calls are affected. Empty (the default) lists none                                                 |
| `SHOUTORY_HOST`                                                             | The IPv4 or IPv6 address to listen on; unset (the default) listens on all interfaces                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SHOUTORY_ROLE`                                                             | `api` (HTTP only), `worker` (background jobs, no API) or `all` (both, default)                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SHOUTORY_WORKER_HEALTH_PORT`                                               | The port a process with the role `worker` answers `/healthz` and `/readyz` on, 1-65535; default 3001. Compose publishes it nowhere                                                                                                                                                                                                                                                                                                                                                                          |
| `SHOUTORY_INSTANCE_NAME`                                                    | Optional. What this copy of the server is called where the copies are listed; the host's name by default, cut at 128 characters                                                                                                                                                                                                                                                                                                                                                                             |
| `SHOUTORY_STATUS_TOKEN`                                                     | Optional, no default: at least 32 bytes. With it, `GET /statusz` answers a caller that sends it as `Authorization: Bearer <token>`; without it there is no such address. It must differ from every other secret                                                                                                                                                                                                                                                                                             |
| `SHOUTORY_STORAGE_DRIVER`                                                   | `fs` (the filesystem, default) or `s3` (an S3-compatible server; its settings below are then all required)                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SHOUTORY_DATA_DIR`                                                         | The absolute folder the `fs` driver stores objects in; default `/data`; it must exist and be writable (`shoutory storage check`)                                                                                                                                                                                                                                                                                                                                                                            |
| `SHOUTORY_LEDGER_DIR`                                                       | With driver `fs`: the absolute folder of the records a restore needs (the erasure ledger); default `/ledger`. It must exist, be writable, be shared by the `api` and the `worker`, and stay out of the media backup                                                                                                                                                                                                                                                                                         |
| `SHOUTORY_S3_ENDPOINT`                                                      | With driver `s3`: the S3-compatible endpoint, `http` or `https`, no userinfo, no metadata or link-local address                                                                                                                                                                                                                                                                                                                                                                                             |
| `SHOUTORY_S3_PUBLIC_ENDPOINT`                                               | With driver `s3`: the address browsers upload to through presigned URLs, with the same rules as the endpoint; default the endpoint itself. Set it when the server reaches the bucket at an internal address                                                                                                                                                                                                                                                                                                 |
| `SHOUTORY_MEDIA_SCAN`                                                       | `off` (default) or `warn`: with `warn` each uploaded image or video is scanned by your own ClamAV (`clamd`) and a finding or a failed scan is logged; the upload goes on either way                                                                                                                                                                                                                                                                                                                         |
| `SHOUTORY_CLAMAV_HOST`, `SHOUTORY_CLAMAV_PORT`                              | With `warn`: the `clamd` TCP address (host required; port default 3310, 1-65535). `clamd` has no authentication, so keep it on a private network                                                                                                                                                                                                                                                                                                                                                            |
| `SHOUTORY_FFPROBE_PATH`, `SHOUTORY_FFMPEG_PATH`                             | The absolute paths of the `ffprobe` that reads uploaded videos and the `ffmpeg` that copies them without metadata; the image sets them to `/usr/local/bin/ffprobe` and `/usr/local/bin/ffmpeg`. Set both or neither: one without the other stops the start. Both unset (the default outside the image) or empty turns video off, so empty values turn it off over the image's setting: a video upload is rejected as an unsupported type. A path that is not a working executable stops the worker at start |
| `SHOUTORY_SCRATCH_DIR`                                                      | The absolute folder, on disk and not in memory, where the worker copies an upload while it checks it, with any storage driver; default `/data/scratch`. A run needs free space of twice the upload's size plus 256 MiB there, or it waits and retries; copies left by a crash are removed when the worker starts                                                                                                                                                                                            |
| `SHOUTORY_MEDIA_WORKSPACE_MAX_BYTES`                                        | The most bytes one workspace may store, in whole bytes; unset is no cap. It counts stored originals, their resized copies, the sizes of uploads not yet finished and deleted files not yet removed from storage. An upload or import that would pass it answers 422 `storage_full`, and, so the cap holds, an upload longer than the size given at register answers 422 `too_large`                                                                                                                         |
| `SHOUTORY_S3_REGION`, `SHOUTORY_S3_BUCKET`                                  | With driver `s3`: the region and the bucket, which must already exist (the server never creates one)                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SHOUTORY_S3_ACCESS_KEY_ID`, `SHOUTORY_S3_SECRET_ACCESS_KEY`                | With driver `s3`: the access key pair; secrets, never logged and never part of an answer                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SHOUTORY_S3_FORCE_PATH_STYLE`                                              | With driver `s3`: `true` for servers that need path-style addressing; default `false`                                                                                                                                                                                                                                                                                                                                                                                                                       |

With driver `fs` (the default), a browser has no bucket to upload to: register answers the API's own route,
`PUT /api/v1/workspaces/{workspace_id}/media/{media_id}/original`, which takes the raw bytes as
`application/octet-stream` with their `Content-Length` (at most 64 MiB, no chunked bodies) within 15 minutes of
registering. A reverse proxy in front of the app must pass such a body through unbuffered and allow it that size.
The sha256 and size declared at register are not checked at the PUT: complete records those of the stored bytes. A PUT of
other bytes to an upload that already holds some is refused, so a wrong file needs a new register. A slow upload is cut
by the server's request timeout (300 seconds by default).

With driver `fs`, a file above 64 MiB (up to 5 GiB) goes through the app in parts of 16 MiB. Register answers
`{ id, part_size }`, `POST .../media/{media_id}/parts` answers the app's own URL for each part, and each part is sent with
`PUT .../media/{media_id}/parts/{number}` as `application/octet-stream` with the length the declared file gives it (a part may
be sent again). Complete checks that every part is there, copies them in order into the original and stores it only when its
sha256 is the declared one; a wrong digest stores nothing and keeps the parts for a retry. The copy reads and writes the whole
file, so complete on a large file takes as long as the disk needs for that; a reverse proxy must allow it that time. The
parts and the copy need disk room: up to the cap of pending uploads times 5 GiB of parts, plus one more copy of the file
being assembled. When the disk reports less free space than the declared file, complete answers 503 before it writes anything,
logs a warning and keeps the parts, so the same complete works once there is room. The
worker role removes part files and temporary leftovers of writes that died once they are older than 7 days (a nightly job
over `SHOUTORY_DATA_DIR`, so the worker must see the same folder as the `api`), and the empty `parts` folder of a finished
upload with them.

With driver `s3`, browsers upload straight to the bucket through a presigned URL, so the bucket's CORS rule must allow
the app's origin to `PUT` with the request headers `Content-Type`, `If-None-Match` and `x-amz-checksum-sha256` (and
`Content-Length`, which browsers send themselves). Without them the browser's preflight is refused and the upload never
starts. [The S3 steps](docs/self-host/scaling.md#files-on-s3) hold a rule to paste.

With driver `s3`, a file above 64 MiB (up to 5 GiB) goes to the bucket in parts of 16 MiB and never through the app. Register
answers `{ id, part_size }` instead of an upload URL; the browser then asks `POST /api/v1/workspaces/{workspace_id}/media/{media_id}/parts`
with `{ "parts": [{ "number": 1, "sha256": "<hex of that part>" }] }` (at most 20 parts a call, numbered from 1) and gets a
URL for each, valid for 15 minutes, that accepts exactly that part's length and sha256. Asking again for a part re-signs it,
so an upload can be resumed. Complete lists the parts the bucket holds (never a list from the browser), refuses a total that
is not the declared size, and refuses to replace an existing original (the bucket must support `If-None-Match` on completing an
upload). A file above 5 GiB is refused with 422. The bucket
checks each part's sha256, not the whole file, so the digest declared at register is proved by the worker, which hashes the
original: bytes that differ end the upload as `corrupt`. A file of 64 MiB or less is proved by the `x-amz-checksum-sha256`
the bucket returns on `HeadObject`, so a server that does not return it fails those uploads with `no_checksum`
([HeadObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html)); the checksum of a multipart object
may be a composite of its parts, which is why the worker proves those. Until then another member's upload of the same bytes is answered as
a duplicate of it, and registers again if it is rejected. S3 keeps the parts of an upload that is never completed until it is
aborted, so give the bucket a lifecycle rule that aborts incomplete multipart uploads after 7 days
(`AbortIncompleteMultipartUpload`, `DaysAfterInitiation` 7); the app aborts the uploads it refuses itself. Save this as
`rule.json` and apply it (the key needs permission to write the bucket's lifecycle configuration, which the app's own key
does not need). Applying a file replaces every rule the bucket has, so if you keep old versions, use the file in the
[backup guide](docs/self-host/backup-restore.md#with-s3-compatible-storage), which holds both rules:

```json
{
  "Rules": [
    {
      "ID": "shoutory-abort-incomplete-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    }
  ]
}
```

```sh
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> --lifecycle-configuration file://rule.json
```

`shoutory storage check` reads the bucket's rules (it never writes one) and warns when none does this.

In the app, the Media screen lists the library by date, name or size, takes uploads (a file sent there is kept), plays
videos and sets a picture's default alt text, which a new post that adds the picture copies. A workspace that shares with
clients sets its colours and logo under Client branding; the logo is a PNG or JPEG of at most 256 KiB and 1024 pixels on
each side.

A member who may edit the library, or a key or app with `drafts:create`, can also import one image or video by URL: `POST /api/v1/workspaces/{workspace_id}/media/import`
with `{ "url": "https://…", "file_name": "optional" }` answers `201 { id }`. The server fetches the URL itself, through the
same network policy as every outbound request: https on port 443 only, no user name or password in the URL, no private,
loopback, link-local or metadata address (a redirect is checked the same way, at most 3), unless the operator allows a range
with `SHOUTORY_EGRESS_ALLOW_CIDRS`. A file is at most 64 MiB (a larger one goes up as an upload in parts), the whole fetch takes
at most 60 seconds, and an encoded response is refused. The type is the one the bytes have, whatever the host says, and only
an image or a video is kept; the asset is named after the last part of the path (never the query) unless a name is given, and
remembers only the origin of the URL. A refusal answers 422 with one reason. `address_not_allowed` means the
policy refused the URL or a redirect of it before any request was made (a private range is reachable only when the operator
lists it in `SHOUTORY_EGRESS_ALLOW_CIDRS`, and a cloud instance never allows one); `fetch_failed` means the request went out and
failed or the host answered anything but 200, of whatever kind, so the route cannot be used to probe a network; `too_large`
means the file is over 64 MiB; `storage_full` means the workspace would pass `SHOUTORY_MEDIA_WORKSPACE_MAX_BYTES`; and `unsupported_type` means a 200 whose bytes are not an image or a video, or that is encoded.
These are three different answers: refused, failed, and answered but not media. The same
bytes imported twice answer the first asset. An import holds its file in memory while it runs, so a server process runs at
most 2 at once and answers 429 with `Retry-After` beyond that (with several instances the limit is 2 for each of them).
Keys and apps hold at most one of the two, so a program cannot keep a person from importing.

A member who may edit posts can import up to 500 posts from one CSV file (`PUT …/imports`, `GET …/imports/template.csv` for the
columns; its example row names the first connected channel of the workspace for a caller who may view channels). Besides the text and the time, a row may carry `link` (kept at the end of the text), `title`, `alt_text`
(left empty, each file takes its default from the library),
`first_comment` and `media_urls`: up to ten public links, fetched by the `worker` role under the same network policy as a
media import, at most once each, and 2 GiB for the whole file. `POST …/imports/{id}/validate` only starts the work; the job
then moves from `fetching` to `validated` (a fetch that has not ended after two hours ends with `media_fetch_failed` on the
rows that waited), and `GET …/imports/{id}` shows its state. A row with no written date takes the next free slot of the one
queue that holds all its channels, a proposal a person may overwrite by writing a time; `PATCH …/imports/{id}/rows/{row_no}`
with `If-Match` edits a row and checks it again. `POST …/imports/{id}/commit` with `{ "mode": "schedule" | "drafts" }` and an
`Idempotency-Key` makes the posts, fifty rows at a time, and a redelivery or a resume makes each post once. No link, host or
address is kept on a row: a row names only a fixed reason. The app builds the file of the rows with problems in the
browser from `GET …/imports/{id}/rows?only=invalid`, in the language of the screen, one sentence for each reason. A `setting.<key>` column sets a
setting the channel's provider declares: `GET …/providers` lists each declared setting with its type, default and, for a
text setting, the values it takes. A cell is read as the declared type: `true` or `false` in any case for a yes-or-no
setting, a whole number for a number setting; a value of another type or outside the list is refused as `settings_type`.

A completed upload is checked, stripped of its metadata and resized by the `worker` role (so also by `all`), which
therefore needs the same storage settings as the `api`: with driver `fs`, the same `SHOUTORY_DATA_DIR` (mount the one
volume in both containers), and with driver `s3`, the same endpoint, bucket and keys. A worker whose storage cannot be
opened does not start. An image the worker cannot process in three tries is rejected as `processing_failed`. A post takes only
ready media that fits its channel's limits: a medium still processing, rejected or over a limit is refused when the
draft is saved (422 `media_unavailable`, with the refused limit in `details.rule`; for `too_many` and `too_large` the details
also carry the `channel_id` and the `limit`). A still picture over a channel's size or dimension limit is not refused: the
channel is sent a smaller copy, made after the post is scheduled. A post whose copy has already failed is refused at
schedule and publish time (422 `media_unavailable` with the `channel_id` and `media_id`), and one whose copy fails later is
recorded as `missed` with `media_copy_failed` at its due time. A scheduled post whose media are not all ready when it
falls due stays scheduled and is taken once they are; if they are still not ready when the workspace's late window ends,
the target is recorded as missed. A HEIC photo is refused when it is uploaded or imported (`heic_unsupported`).

A network that refuses a post for its rate limit, or cannot be reached to take it, does not use up the post's attempts:
the worker waits and sends again until the late window ends, and the target is then recorded as `missed` with
`provider_not_accepting`. Every other failure counts as before.

A worker that stops while it prepares a post has sent nothing: the post is due again within a minute. The third time this
happens to one post, it is recorded as `failed` with `worker_stopped`, so that a post that ends its worker cannot end it
without end. A worker that is stopped cleanly counts nothing.

A link card is read by `POST …/link-card` with `{ "url": … }` (the `posts.edit` permission, or the `drafts:create` scope
for a key). The server fetches that page and its picture, an outbound request under the same network policy as a media
import, and answers the card or `null`. A workspace may read one card at a time and 30 in ten minutes; over either, the
answer is 429 with `Retry-After`.

Generate real values with `openssl rand -base64 32`. The values below are examples only and are refused at start-up, as is
a pepper, session secret or key that repeats another one's value. With compose, `SHOUTORY_ACTIVE_KEY_ID` and every
`SHOUTORY_KEK_<ID>` go in `docker/keys.env` (one `NAME=value` per line, git-ignored), so any number of keys reaches the app;
the file needs Docker Compose 2.24 or later, and compose refuses to start without it. The optional audit signing key
(`SHOUTORY_AUDIT_SIGNING_KEY` with its `_KEY_ID`) and the `SHOUTORY_AUDIT_PUBLIC_KEY_<ID>` entries go in the same file; make a
key with `openssl genpkey -algorithm ed25519 -outform DER | base64 -w0` and its public half with
`openssl pkey -inform DER -pubout -outform DER | base64 -w0`.

A build that wraps the core in its own entry (`main` and `runProcess` of `@shoutory/api` take a composition) can supply the
key ring itself: its `keys` loader is called once at start, with the environment and the instance's operator egress
policy, and returns the ring. The loader replaces the `SHOUTORY_KEK_<ID>` variables, so the process refuses to start when
one is set beside it, and when the ring's active key id is not among its key ids. The server, the worker and
`secrets check` and `secrets reseal` all take their ring from it; `migrate` needs none and never calls it. The self-host
image has no loader and reads the variables above.

To rotate a key:

1. Add the new `SHOUTORY_KEK_<ID>`, point `SHOUTORY_ACTIVE_KEY_ID` at it, keep the old key, and recreate the app
   (`docker compose -f docker/compose.yml up -d`; a plain restart does not read the keys file again).
2. Run `shoutory secrets reseal` as the worker role (with compose:
   `docker compose -f docker/compose.yml run --rm shoutory secrets reseal`). It seals email links, channel tokens and
   instance app secrets again under the active key and prints how many it moved. A channel token whose refresh is running,
   or whose last refresh ended with an unknown outcome, is counted as `busy` and left alone: run the command again after
   that channel refreshed or was reconnected. A row it cannot open is counted by its key id and the command exits 1.
3. Run `shoutory secrets check` the same way. It exits 0 only when every sealed row is under the active key; sign-in flows
   in progress still hold the old key until they expire within minutes.
4. Keep the old key for 35 days more, until the last backup taken before the reseal has aged out, then remove it.

```sh
export SHOUTORY_ACTIVE_KEY_ID=example
export SHOUTORY_KEK_EXAMPLE=c2hvdXRvcnktZXhhbXBsZS1rZWstMDEyMzQ1Njc4OSE=
export SHOUTORY_HMAC_PEPPER=example-pepper-do-not-use-in-production-0001
export SHOUTORY_SESSION_SECRET=example-session-secret-do-not-use-in-production-0001
```

### Running the API

`pnpm build` compiles every package, then `node apps/api/dist/main.js` starts the server for the configured role. It checks the
time zone, the configuration and the applied migrations before it listens.

`shoutory migrate` applies the migrations and installs the job queue's schema as the owner role; run it again after a
job queue upgrade. A `worker` or `all` process then runs the scheduled upkeep, a 30-second heartbeat and the outbox relay
as the worker role.

Three addresses say how an installation is, each for its own reader:

- `/healthz`: the process runs. It asks nothing else.
- `/readyz`: this process can do its own work, so a load balancer may send it requests. It is not ready while a migration
  is missing, the database cannot be reached or is older than the storage, a key is not loaded or, for a process that
  runs the worker, the job queue is not installed. What another process leaves undone does not change it, and a storage
  that stops answering does not either, [while the database stays the same](docs/self-host/scaling.md#causes-what-needs-you).
- `/statusz`: for your monitoring, with `SHOUTORY_STATUS_TOKEN`. It lists every cause there is now, such as
  `no_worker` or `storage_low`, and names no workspace or person. It answers 503 when there is a cause, or when one could
  not be checked and is listed under `unavailable`, and 200 otherwise, with the same body, so a monitor may read the
  status code alone. An `api_version_ending` warning alone is listed with a 200. [The causes, their limits and the first step for each](docs/self-host/scaling.md#causes-what-needs-you).

A process with the role `worker` alone answers the first two on `SHOUTORY_WORKER_HEALTH_PORT`; the API answers all three.

`pnpm build` also builds the web application (`apps/web`) into `apps/web/dist/client`; `pnpm --filter @shoutory/web exec vite`
serves it for development.

### Live updates

The calendar receives state changes as a server-sent event stream at `/api/v1/workspaces/{workspace_id}/events`. Each
process keeps one extra database connection that listens on the channel `shoutory_events`; it is not part of the pool, so a
process uses one more connection than its pool size. If that connection is lost it is made again with a growing delay, and
a read every 5 seconds covers the gap, so a change shows at most that much later.

A reverse proxy in front of the app must not buffer the stream or time it out early. The app sends `X-Accel-Buffering: no`,
which nginx honours; for other proxies turn response buffering off for this path and keep the read timeout above 30
seconds, because the app writes a comment every 15 seconds to keep the connection open. A stream is closed after one hour
and the browser connects again on its own.

The limits are per instance, not per cluster: 5 open streams for each person in each workspace, 10 for each person across
all workspaces, and 1000 in the process. A stream beyond them is answered 429 with `Retry-After`, so with several
instances the per-person limits are multiplied by the number of instances. A stream that stops reading is closed once 512
events wait for it; its client reconnects and receives what it missed. Once a minute the log carries one `event_stream_lag`
line with the longest delay between a change and its delivery, the events delivered and the open streams. On shutdown the
process ends every stream first, then stops accepting requests.

### RSS feeds

A feed's new items become draft posts, or go into the queue you choose for it, up to the feed's daily cap; an item that
cannot be queued stays a draft. Each instance reads at most 10 due feeds a minute, five at a time, so with many
feeds a read can start later than its interval. A late read is postponed, never lost. A feed address can carry a token, so
members who cannot edit see it without its query.

### Identity checks

Sensitive actions (changing the password or the second factor, member changes, instance settings) ask for a fresh identity
check, valid for ten minutes: the password, or a code of the authenticator app for an account with two-step verification on.
A password check made later replaces the code check as the newest one, so such an account is asked for a code again. A
recovery code signs in but records no identity check, so a person without the authenticator app signs in with a recovery
code and cannot manage the second factor until they have a code of the app again.

A change to the second factor is also told by mail, with no link in it: when the factor is added or removed, when new
recovery codes are made and when a recovery code signs someone in. The mail needs the instance's mail sending to be set
up, and it follows the person's profile language (English when none is set). It is never shown in the notification bell.

Changing `SHOUTORY_SESSION_SECRET` signs every person out at once, and every second-factor enrolment stops working,
because the secret that sealed it can no longer open it: each person must enrol the authenticator app again. Rotate it only after a leak, and tell people first.

The second factor stays asked for until it is turned off, so the operator runs this for each enrolled person, on the
server:

```
docker compose run --rm shoutory account second-factor off --email <address>
```

It turns off that person's two-step verification, removes their recovery codes, ends every session of theirs, mails them
and writes an audit row. They sign in as before and enrol again from their profile. It refuses an address with no
account and an account with no two-step verification, and changes nothing then.

### Sign in with Google or GitHub

Neither provider is on until the operator saves its credentials: an instance admin opens Admin, Provider apps, and enters
the client ID and client secret of an app registered with that provider. The redirect addresses to register are
`<SHOUTORY_PUBLIC_ORIGIN>/api/auth/callback/google` and `<SHOUTORY_PUBLIC_ORIGIN>/api/auth/callback/github` (the screen
shows them). For GitHub register an OAuth App, not a GitHub App, and request the `user:email` permission only. The secret
is sealed under the active key, never shown again and moved by `shoutory secrets reseal`; clearing it switches the provider
off. A change takes effect on the instance that served it at once and on others within 30 seconds.

A provider signs a person in only with an email address it vouches for (Google's verified flag; GitHub's primary and
verified address). A provider identity is attached to an existing account only when both emails are verified and equal;
an unverified local account is never linked or signed in this way. A new person can sign up with a provider only where
sign-up is open or they were invited. The provider's access tokens are not kept. An account with two-step verification
still asks for its code after the provider returns. Linking and removing a provider ask for an identity check, and the last
way to sign in cannot be removed; a person who signed up with a provider has no password and sets one through the password
reset email to pass an identity check.

### Company sign-in (OpenID Connect)

An Owner of an organization opens Members, Company sign-in, and enters the issuer address, client ID and client secret of an
OpenID Connect app registered with the company's identity provider. The redirect address to register is
`<SHOUTORY_PUBLIC_ORIGIN>/api/auth/callback/sso`. The secret is sealed under the active key, never shown again and moved by
`shoutory secrets reseal`. Only people the provider signs in with a verified email on a verified company domain can use it.

A domain is verified by publishing the text record shown on the panel at `_shoutory-challenge.<domain>`; the instance looks
at each verified domain again every 30 days and the domain stops counting when the record is gone. Requiring company sign-in
for a domain refuses passwords, email links and the social providers for its addresses, and needs at least one emergency
Owner (at most two, who keep their password and two-step code for the day the provider is down). Group mappings give a role
but never Owner. A company session ends at the organization's session lifetime, or earlier when the provider refuses to
renew it.

Egress: the provider's documents, keys and token endpoint are fetched over https on port 443 only, and never follow a
redirect. An identity provider on a private address (an on-premises one) is reachable only when the operator lists its range
in `SHOUTORY_EGRESS_ALLOW_CIDRS`; a cloud instance never allows one.

### AI keys and model servers

A customer brings their own key of OpenAI, Anthropic, Groq, DeepSeek or an OpenAI-compatible server. Whoever may manage a
workspace's settings opens Agents and AI and adds the workspace's keys there, one live key for each provider and server. An
Owner or an Admin of an organization opens AI keys to add keys for the organization and choose the workspaces each one
serves; a workspace then learns only that such a key serves it, and of which provider. A personal organization has no
organization keys.

A key is sealed under the active key, moved by `shoutory secrets reseal`, and never shown again beyond its last four
characters. Test key asks the provider for its list of models and sends none of your content; it runs at most three times
in a minute for each workspace or organization. Revoking a key erases it.

When a provider rejects a stored key (status 401) while a writing request is being made, the people who may manage that
workspace's settings are told once, in the app and by email, and again only after the key has been replaced and rejected
anew. The notice names the provider and whether the key is the workspace's or the organization's, never the key itself.
It is the "AI key problems" group of the notification settings, which a team chat can take too.

A server of your own is added by an Owner or an Admin of the organization, on the AI keys page, by its base address (for an
OpenAI-compatible API usually ending in `/v1`); an organization holds at most 20. A server must be `https` on port 443, and
an address on a private network must lie in `SHOUTORY_EGRESS_ALLOW_CIDRS`. Removing a server revokes every key that uses it.

A local model server on `http` or another port, such as Ollama, needs both settings, for example:

```
SHOUTORY_AI_LOCAL_SERVERS=http://ollama:11434
SHOUTORY_EGRESS_ALLOW_CIDRS=172.20.0.0/16
```

The first names the exact origin (scheme, host, port) and the second the range its address lies in. Restart the server
after changing them, then add `http://ollama:11434/v1` as a server.

### AI usage and limits

On the same Agents and AI page, whoever may manage a workspace's settings chooses the provider and model that AI features
use; nothing is chosen for them. The models are asked of the provider with the key that serves the workspace, at most three
times in a minute. A daily limit in US dollars, $5 until changed and from $1 to $10,000, applies to the workspace's day in
its time zone. The figures are estimates from list prices: each call is counted before it leaves, a call that is cut off
counts in full, and the provider alone decides what is billed. Below the day's total the page lists what it went to by
feature. Anyone with that right can turn AI off; only the
workspace's Owner turns it on again, after confirming it is them.

### Writing assistant

Whoever may edit a post opens the assistant beside the text being written and asks for a rewrite, a more formal or more
casual tone, a shorter version, a translation to Arabic or English, or a post fitted to each channel, one request a
channel. It first names the model, whose key pays and the most the request can cost. The answer comes in a box of its
own, and the post changes only when the person uses it; Undo puts the earlier text back. A text that holds a used answer
is marked as written by AI or with AI help, and whoever wrote it again in their own words can remove the mark. The
assistant and the list of words to avoid sit behind the `ai-writing` feature switch of the installation, which is off as
shipped; marks already made stay. Before you turn it on, check the model you chose with
[the quality set](docs/self-host/ai-quality.md).

### Mail

A `worker` or `all` process sends the queued mail over `SHOUTORY_SMTP_URL` from `SHOUTORY_MAIL_FROM`. Both are optional
and go together: the app refuses to start with one of them alone. With neither, it starts and sends nothing: a queued mail
is retried like any failed send and then ends `failed`, with one `mail_not_set` line in the log, so mail set up before the
last try still goes out.

Marketing mail is a separate class on its own sender and carries one-click unsubscribe headers; no marketing mail exists
yet. `shoutory mail check` reads the sending domain of `SHOUTORY_MAIL_FROM` and prints whether its SPF, DMARC and DKIM
records are present; a missing record is advice and the command still exits 0. What each record is and how to read it with `dig`:
[docs/self-host/mail-authentication.md](docs/self-host/mail-authentication.md).

Every mail goes out as text and as HTML. The HTML of each template in each language is rendered with `react-dom/server` at
development time and is committed (`apps/api/src/mail/html.generated.ts`); after changing a template or
`apps/api/scripts/build-mail-html.mjs`, run `node scripts/build-mail-html.mjs --write` in `apps/api` and commit the file,
because a contract test fails when it is stale. A
mail has a priority and its own number of attempts: the sender takes the lowest priority number first, so a digest never waits
in front of a sign-in mail, and a digest is tried three times.

A member can choose the digest for each event group in the notification settings. The `worker` role cuts each member's period
in their own zone (the workspace's zone when they chose none), sends nothing for a period with nothing new, and tells the
settings screen when the last digest could not be sent. A digest has no unsubscribe header: the way to stop it is in the settings.

### Roles and organization members

A workspace has five built-in roles (Owner, Admin, Editor, Approver, Viewer) that never change. An Owner or an Admin can also
build roles of their own on the Roles settings page, by cloning a built-in role or starting empty and ticking permissions from
a fixed list. A person can only give permissions they hold themselves, and can only change a role or a member whose
permissions are a strict subset of their own. A role that a member, a pending invitation or an approval step still names cannot
be archived, and an archived role cannot be given to anyone. Every screen and route checks the permissions a role holds, never
its name.

An organization has its own members and invitations (the Organization members page). An invitation is a link
by mail: opening it shows a page, and only pressing Accept on that page joins the organization. Removing a person from an
organization ends their access to every workspace of it and signs them out of every device; the last Owner cannot be removed.
An ended invitation is deleted 30 days after it was accepted, revoked or expired.

### API keys

A public API call carries a key, or an app's access token, as `Authorization: Bearer ...` (a key starts with `shy_`); one in a
URL or a cookie is never read. `GET /api/v1/me` tells a caller which workspaces its credential reaches and with which scopes.
`media:read` reads the media library, one medium included.
The routes for posts, channels, media and scheduling serve both callers: a request with an `Authorization` header is the key
alone (no cookie, no CSRF check), and a request without one is the signed-in session, with its CSRF check; every answer carries
`Cache-Control: no-store` and `Vary: Authorization`. Among the calls for posts and media, each one that creates, sends or
removes something needs an `Idempotency-Key`, the import and the edit of a published post included, and the OpenAPI document
marks each. A retry with the same key answers the first result, except of a register: it answers with a one-time upload
address, so none is kept, and the same key sent again answers 409. Publish now also takes an `If-Match` with the version you
read, and then answers 412 for a post that changed since; it may be left out. When the storage call of a large-file register fails after the upload was recorded, the key stays held until its
lease ends, so the same key answers 409 with `Retry-After`; send the register again after that wait, or with a new key. The
raw upload `PUT`s and the validation call take no key. The scopes of a key are `posts:read`, `posts:create`, `posts:schedule`,
`posts:delete`, `drafts:create`, `channels:read`, `channels:manage`, `webhooks:manage`, `requests:read`, `inbox:read`,
`inbox:read_dm`, `analytics:read` and `approvals:decide`. `posts:create` holds `drafts:create` and `channels:read`, and `posts:schedule` holds
`channels:read`; a draft, an upload and an import need `drafts:create`; schedule, publish now, unschedule, resume and the edit
of a published post need `posts:schedule`,
and delete needs `posts:delete`. A key is shown once, when it is
created; only a keyed hash of it is stored. A key acts for the person who created it, so it reaches only the workspaces that
person still belongs to, never holds more than that person's role gives, and is narrowed again by its scopes. When its creator
leaves a workspace the key stops reaching it, and when the creator leaves the organization or is erased the key is revoked. A
key with no expiry date needs a written reason; without either, it lasts 90 days. A key that is revoked or expired answers 401
with the code `api_key_revoked` or `api_key_expired`. A key whose creator has no access to any of its workspaces, as while
suspended, answers 401 with `api_key_inactive` and works again once the access is back. A key that is used is limited per key
and per creator.

The API keys page in the workspace settings, shown only to members who may manage developers, lists the keys of the workspace
and shows a new key once, with a box to tick before the window can be closed. A member who may manage developers creates and
lists keys for a workspace; creating a key and handing it to another member
ask for a recent identity check, and only a workspace Owner hands a key over. A key can be revoked by its creator or by anyone
who manages developers in a workspace it reaches, with no identity check, so an emergency revoke is never blocked. A retry after
a lost answer creates a second key.

A post whose first parts were published and whose next part stopped before it reached the network is continued with
`POST /api/v1/workspaces/{workspace_id}/posts/{post_id}/resume` and a body of `{ "channel_id": "..." }` and nothing else (a
body with text, parts, media, settings or a schedule answers 422 with the reason `resume_cannot_edit`). It sends only the parts
that were never published, takes no budget, and answers 202 with each variant and the part it continues from. It answers
409 `conflict` with one reason: `not_partial`, `part_unresolved` (a part whose outcome is unknown needs a person),
`operation_in_flight`, `channel_not_connected` or `resume_cap_reached` (five resumes for a variant). When the approval a
variant was published under no longer matches it, the answer is 200 with the state `in_review` and the reason
`needs_approval`, and nothing is sent.

### Rate limits

Who is calling decides what a call is counted against. Each count refills steadily over its minute.

| Counted for                         | Which calls                                                                                                                | Per minute |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------- |
| a signed-in person                  | their own calls from the app                                                                                               | 1200       |
| a key or a connected app            | each of its calls                                                                                                          | 600        |
| a key or app's person               | the calls of all their keys and apps together                                                                              | 1200       |
| a key or app, or a signed-in person | post validation, on top of the above                                                                                       | 60         |
| a network address                   | calls that prove nobody: no credential or a dead one, a request refused before its sender was checked, and open API routes | 300        |

A person's automation never uses up their own allowance in the app, and people behind one address do not share one. Sign-in,
sign-up, mail links, review links and share links have their own smaller limits.

- The address an app sends a person to for authorization takes 60 requests a minute for a signed-in person, and 300 for a
  network address without a session.
- At most 8 webhook sends of one workspace are under way at once; the rest wait their turn.

A refused call answers 429 with the code `too_many_requests` and a `Retry-After` in seconds. API calls also state the limits in
`RateLimit-Policy`, `RateLimit` and the `X-RateLimit-*` headers.

### Command line login

The command line logs in with the OAuth device grant: it shows a code, and a signed-in person types it on the `/device` page,
picks the workspaces and approves or denies. Logging out revokes the token at `POST /api/auth/oauth2/revoke`. `login --key`
takes an API key instead, and logging out then only removes the local copy. The commands are described in
[docs/developers/cli.md](docs/developers/cli.md).

### Webhook endpoints

Members who may manage developers add up to 20 endpoints to a workspace on the Webhooks settings page, or with the routes
under `/api/v1/workspaces/{workspace_id}/webhook-endpoints` and a key with the `webhooks:manage` scope. An endpoint is an
`https` address on port 443 with no user name or password in it, and an explicit list of events from
`/api/v1/workspaces/{workspace_id}/webhook-event-types`; there is no wildcard, so an event added by a later release is sent
only after someone chooses it. Addresses follow the egress rules above (`SHOUTORY_EGRESS_ALLOW_CIDRS`).

The signing secret is shown once. Rotating it keeps the old one valid for 24 hours, and both sign during that time; a new
address gets a new secret and the old one stops at once. A signed request carries `shoutory-signature: t=<unix time>,v1=<hex>`,
an HMAC-SHA-256 over `<t>.<body>`. A signed-in person confirms their identity before rotating a secret or changing an
address. A test event (at most 10 per endpoint in 5 minutes) makes one attempt and reports what happened: the status code,
or the reason no answer came. The events an endpoint lists are delivered to it, signed the same way; a restore of a backup
drops those still waiting.

### Team chat

Owners and Admins can add up to ten Slack, Discord or Telegram targets to a workspace in the notification settings. Each kind
has one fixed host (`hooks.slack.com`, `discord.com`, `api.telegram.org`) on port 443, so the `worker` and `api` roles need
outbound access to those three hosts; a name that resolves to a private address is refused as for any outbound request. The address is sealed with the workspace key and is
never shown again. A message is a fixed sentence and, only when `SHOUTORY_PUBLIC_ORIGIN` is an https address, a link to the app.
A request is tried three times, waits as long as the chat asks when it is rate limited, and is never sent after its claim lapsed.
A target that fails five deliveries in a row is marked failing, still tried, and the Owners and Admins are told once.

### Storage

Uploaded media and exports go to the folder `SHOUTORY_DATA_DIR`, which the operator creates and mounts; the server never
creates it, so a missing mount fails instead of filling the container's own disk. `shoutory storage check` writes a small
object, reads it back, deletes it and prints one JSON line: `driver`, `writable`, `readable`, `free_bytes` (null when
unknown) and `failure` (null, or `write_failed`, `read_failed`, `delete_failed` or `timeout`). It exits 0 only when
`failure` is null. The answer never names a path.

The records a restore needs are kept apart, in `SHOUTORY_LEDGER_DIR`, which the operator creates and mounts as well. A
restore puts back an older database, and often an older media folder, and these records are how the server learns what
happened since; so keep this folder when you restore. With driver `s3` they are in the same bucket under their own
prefixes.

The line also holds `warnings`, a list of codes (empty when there is nothing to say, and when the probe failed). With driver
`s3` the command reads the bucket's lifecycle rules, and each warning is also printed as one `warning:` line on stderr; the
exit code and the JSON line are not changed by it. The codes: `no_abort_rule` (no enabled rule aborts incomplete multipart
uploads), `abort_rule_too_long` (the fastest rule that covers the app's keys waits more than 7 days),
`abort_rule_excludes_uploads` (the rules that abort uploads have a tag filter or a prefix that leaves out the keys under
`ws/`) and `abort_rule_unreadable` (the server refused the read or has no lifecycle API, as some S3-compatible servers do:
check the rule by hand). With either driver, `conditional_write_ignored` says the store replaced an object it was told not
to replace; the command writes its probe object twice to see this. The admin screen's storage test returns the same
`warnings`.

The `worker` role (so also `all`) removes the objects of media nobody needs, every night, with either driver. It collects a
pending upload 24 hours after it was registered (an upload in parts included, however far it got), a ready or a rejected asset 30 days after it was created, and a deleted
asset 30 days after its deletion, with the original and every derivative. It never collects an asset that a post names,
that an operation which can still send it names, that is in the library, or that is the avatar of its workspace; a saved
version of a post does not keep its media, so restoring a version whose media was collected is refused as unavailable. An
object whose delete fails is logged by the asset's id (never its key or path) and tried again 30 days after the deletion,
and a run that outlasts its 10 minutes stops and leaves the rest for the next night.

With driver `s3`, any S3-compatible server works; SeaweedFS (Apache-2.0, licence file read 2026-11-29) is one you can run
yourself. Create the bucket first, and add a lifecycle rule that aborts incomplete multipart uploads (see the warnings
above).

### Audit log and verification

Every change to a workspace's settings, members, content and channels is written to an audit log, one chain of hashes per
workspace and day, so a row that was altered or removed breaks the chain. A member with the audit permission reads it on
the Audit log page, filters it by action and date, requests an export of a range of days (ready for seven days) and verifies
the chain. An organization's Owners and Admins read the entries of all its workspaces on the organization's audit page.

A workspace keeps its entries between 12 and 84 months. Shortening the window needs both the settings and the audit
permission and a fresh identity check. An organization's Owner can set a floor: no workspace of it keeps entries for less.

`shoutory audit verify [YYYY-MM-DD]` checks the chains from the command line, with `SHOUTORY_DATABASE_URL_OWNER` set, and reads the
signed head of each closed day from storage. It exits 0 only when every day is verified, still open or empty. Without
`SHOUTORY_AUDIT_SIGNING_KEY` the days are only "unsigned". With the compose file, from the `docker` folder:

```sh
docker compose run --rm -e SHOUTORY_DATABASE_URL_OWNER shoutory audit verify
```

The `-e` hands the command the owner's database address, which the app itself is never given; without it the command
stops with `SHOUTORY_DATABASE_URL_OWNER is not set`.

### Data export and deletion

A person can ask for a copy of their own data, and a member with the data export permission for a copy of a workspace's
data, from the settings; each takes a fresh identity check, is made by the `worker` role, and is kept for seven days before it is
removed.

A person can ask to be erased, and a member who manages the client portal can erase a client contact. A member with the
workspace danger permission deletes a workspace by typing its name, and an organization's Owner deletes the organization
the same way. A workspace or an organization waits 30 days before it is removed, and can be restored until then. A personal
organization is the exception: erasing its owner purges it at once. Each erasure is also written as
a small object in storage, outside the database dump, so restoring a backup replays it (see the backup and restore page).
Delete your own backups after 35 days.

### Logs and telemetry

Logs are JSON lines on standard output. Secrets, tokens, cookies and credentials in URLs are removed before a line is
written. OpenTelemetry tracing is off. It starts only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set to an `http` or `https`
collector address; query strings and userinfo are removed from URL attributes before a span is exported.

## Layout

- `apps/api`: the HTTP API and background workers
- `apps/web`: the web application
- `packages/core`: contracts and domain rules, no I/O
- `packages/db`: schema, migrations and database access
- `packages/ai`: calls to a customer's AI provider
- `packages/testkit`: repository-wide contract tests and shared test helpers
- `e2e`: browser tests
- `docs/developers`: the pages for people and tools that call the API
- `integrations`: plugins for AI apps, the n8n, Zapier and Make apps and the GitHub Action
- `packages/sdk-node` and `packages/sdk-python`: the client libraries of the public API

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Report vulnerabilities as described in
[SECURITY.md](SECURITY.md), never in a public issue.

## License

Copyright (C) 2026 Mohamed Shaban. Licensed under the GNU Affero General Public License v3.0; see [LICENSE](LICENSE).

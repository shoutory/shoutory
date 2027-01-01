# Runbooks

Four things that go wrong with a running Shoutory, for the stack of `docker/compose.yml`. Run the `docker compose`
lines from the `docker` folder, with the same environment the stack runs with.

- [Publishing stands still](#publishing-stands-still)
- [A key is lost or wrong](#a-key-is-lost-or-wrong)
- [Uploads fail](#uploads-fail)
- [A bad release](#a-bad-release)

To be told before people notice, set `SHOUTORY_STATUS_TOKEN` (32 characters or more, unlike any other secret) in
`.env`, run `docker compose up -d`, and have your monitor read the status address:

```sh
curl -i -H "Authorization: Bearer <token>" http://127.0.0.1:3000/statusz
```

It answers 200 with an empty list when all is well, and 503 naming each cause when not. The one exception is
`api_version_ending`, which alone is listed with a 200. What each cause means is in
[the causes table](scaling.md#causes-what-needs-you). The **Monitoring** page of the admin screens shows the same.

## Publishing stands still

### How you notice

- A post stays "Waiting its turn" after its time.
- `/statusz` answers 503 with `no_worker`, `outbox_lag`, `job_lag` or `post_overdue`; later `stuck_operation` or
  `reconcile_overdue`. The app's log says `operator_alert` as each appears.

### What it means

Posts are sent by the worker: by default it runs inside the `shoutory` container, or in `worker` containers beside it.
It reports that it is alive, and after 90 seconds of silence it counts as gone. Either it does not run, or it cannot
reach its queue in the database.

Some of this mends itself once a worker runs again. A send that a dead worker had taken up but not begun is taken up
again. One that may already have reached the network is not repeated: it is checked at the network first.

### What to do

```sh
docker compose ps
docker compose logs --since 15m shoutory worker
docker compose restart shoutory worker
```

The first shows what runs and whether it is healthy, the second why it stopped, the third starts it again. A worker
that is asked to stop first finishes the posts it is sending. If a container is missing from the list, run
`docker compose up -d`. With `SHOUTORY_ROLE=api` in `.env`, the app sends nothing itself: `SHOUTORY_WORKERS` must be
1 or more.

Never change a row in the database to move a post along. A post whose result is unknown is decided on its own page:
look at the channel at the network, press **Check and resolve** and say what you saw. A post sent twice cannot be
unsent.

### How you know it is over

`/statusz` answers 200 with no cause, and the waiting posts read "Published". Allow a minute or two: the causes are
worked out once a minute.

## A key is lost or wrong

The keys in `keys.env` (`SHOUTORY_KEK_*`) seal every secret Shoutory stores for you: the access to each connected
channel, webhook signing secrets and the like.

### How you notice

A key that is **missing** stops the app at start. Its log says `key id "k1" is in use but no key is loaded for it`,
or, for the key that `SHOUTORY_ACTIVE_KEY_ID` names, `no key is loaded for the active key id "k1"`.

A key with the **wrong value** under the right id (a `keys.env` from another install, or one written anew) is quiet.
The app starts and says it is ready, `/statusz` names no cause, and channels still read "Healthy". Then:

- posts read "Will retry" and "Nothing was posted yet";
- a webhook test says "Nothing was sent because the signing secret could not be opened";
- the log says `credential_unusable` or `key_unusable`.

### What it means

The stored secrets cannot be opened. Nothing is damaged: with the right key they work again. This command names the
key at fault:

```sh
docker compose run --rm --no-deps -T shoutory secrets check
```

It prints `not loaded: k1` for a key that is missing. For a wrong value it opens every stored secret and counts, kind by
kind, those that stay closed: `cannot be opened with the loaded key: k1 (channel_credentials 3 of 10,
webhook_endpoints 1 of 1)`. After a lost key this list says what is still to be entered again.

### What to do

**First, change nothing in the app.** A channel connected, or a secret saved, while a wrong key is loaded cannot be
read once the right one is back.

**With a saved copy of `keys.env`:** put it back and run

```sh
docker compose up -d --wait
```

Posts that were still waiting go out by themselves within minutes. Look over them first if they are too old to send:
cancel one on its page.

**Without one**, what the key sealed is lost for good. If the app does not start because the id is missing, give that
id a new random value in `keys.env` (`openssl rand -base64 32` makes one), leave `SHOUTORY_ACTIVE_KEY_ID` on the same
id, and run the line above. This is the only time an id gets a second value: when you rotate keys, a new value always
gets a new id. Then, kind by kind:

| Stored | What happens | What to do |
|---|---|---|
| A Telegram channel | Nothing can be posted to it. | Connect it again. Its waiting posts then go out. |
| A Mastodon channel | Nothing can be posted to it. | Connect it again. Its waiting posts then go out. |
| A webhook endpoint | No event is delivered. **Rotate secret** does not help for 24 hours, because the old secret stays in use that long. | Delete the endpoint, add it again, and give your receiver the new secret. |

The other networks, team chat, link shortener and company sign-in secrets are sealed with the same key: enter each
again, and do not go by "Healthy".

What stays: the people and their sign-in, the workspaces, and the posts with their history.

### How you know it is over

A test post reaches every channel, a webhook test no longer says that the signing secret could not be opened, and the
log shows no new `credential_unusable` or `key_unusable` line.

Keep a copy of `keys.env` apart from the backups: see [what to keep](backup-restore.md#what-to-keep).

## Uploads fail

### How you notice

The screen says "This file was not sent. Nothing was added.", with **Try again**.

### What it means

With files on disk, the browser sends a file to Shoutory itself. Check that the disk has room, and that your reverse
proxy lets large requests through.

With files on S3 (`SHOUTORY_STORAGE_DRIVER=s3`), the browser sends the file **straight to the bucket**. So the bucket
has to be reachable from where people are, not only from the server, and its CORS rule has to allow your address.

### What to do

First, whether the server can write:

```sh
docker compose run --rm shoutory storage check
```

One line is printed. `"failure":null` means the server can write, read and delete; `write_failed` and the like mean it
cannot: look at the `SHOUTORY_S3_*` lines in `.env`, the keys' rights and the bucket. With files on disk, `free_bytes`
says how much room is left.

With S3, then ask from a computer **outside** your network what the browser asks. Use
`SHOUTORY_S3_PUBLIC_ENDPOINT` (or `SHOUTORY_S3_ENDPOINT` when that is not set) and your own address as the origin:

```sh
curl -i -X OPTIONS "<endpoint>/<bucket>/test" -H "Origin: https://shoutory.example.com" -H "Access-Control-Request-Method: PUT" -H "Access-Control-Request-Headers: content-type,if-none-match,x-amz-checksum-sha256"
```

Unless `SHOUTORY_S3_FORCE_PATH_STYLE=true`, the address a browser gets may carry the bucket in the host instead:
`https://<bucket>.<endpoint host>/test`.

| Answer | What is wrong | What to change |
|---|---|---|
| None, or a certificate error. | The bucket is not reachable from outside. | Publish it, and set `SHOUTORY_S3_PUBLIC_ENDPOINT` to the address browsers can use. |
| 403, or no `access-control-allow-origin` line. | The CORS rule. | Put [the rule](scaling.md#files-on-s3) on the bucket, with your address. |
| 200 with that line. | Neither. | Look in the browser's console for the refused request. |

After a change to `.env`, run `docker compose up -d`.

### How you know it is over

A new picture on the **Media** page reaches "Uploaded".

## A bad release

### How you notice

Right after an update the app does not become healthy, answers with errors or posts wrongly. A release is made only
from a build that passed every check, shown as the `ci` status of its commit on GitHub, so look at the project's
issues too.

### What it means

An update changes the database, forward only. The release before can often run on the changed database, but only when
the new release merely **added** to it. No check enforces that. The release's notes decide, and the backup you took
before updating is what you have if they say no.

So, before every update: read the notes and [take a backup](backup-restore.md#take-a-backup).

### What to do

If the notes of the release you are leaving only add to the database, go back without touching it. In `.env`, set
`SHOUTORY_IMAGE=ghcr.io/shoutory/shoutory:<the version before>` (or the tag of your own earlier build), then:

```sh
docker compose up -d --no-deps shoutory worker
```

**Use `--no-deps` here.** A plain `docker compose up -d` runs the older release's migration step first. It stops, the
app stays down, and the line it prints depends on the release you went back to:

- 0.7.0 and earlier print "this database was built from an older migration set; recreate it". **Do not recreate the
  database**, whatever that line says.
- Releases after 0.7.0 print "this database is from a newer release than this one", and that nothing was changed.

Either way, run the line above instead, on every machine that runs Shoutory. To return to the newer release, set its
version again and run `docker compose up -d`.

A release after 0.7.0 prints "this database was built from a different set of migration files" when the database was
updated by a build whose files are not its own, such as a build of your own. Start the release that last updated it,
or restore the backup.

If the notes say that the database was changed in other ways, or you are not sure, go back with
[a restore](backup-restore.md#restore) of the backup, using the earlier release. What happened since that backup is
lost, so weigh it against waiting for a mended release.

### How you know it is over

`docker compose ps` shows the containers healthy, and this answers `ready`:

```sh
curl -i http://127.0.0.1:3000/readyz
```

Then `/statusz` names no cause, and a test post goes out.

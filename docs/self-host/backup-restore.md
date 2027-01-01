# Backing up and restoring Shoutory

This guide covers the self-host stack of `docker/compose.yml`: PostgreSQL, the app and any workers, the media volume
and the ledger volume. Run every command from the `docker` folder, with the same environment the stack runs with. A backup is a
database dump, a copy of the two volumes and the settings that open them.

In the volume commands, `<project>` is the name of the compose project: the folder's name (`docker`) unless you set
another. `docker volume ls` shows the full names.

In Git Bash on Windows, an argument that starts with a slash, such as the paths inside a container below, is rewritten
into a Windows path. Put `MSYS_NO_PATHCONV=1` before such a command, as in
`MSYS_NO_PATHCONV=1 docker compose exec -T postgres rm /tmp/shoutory.dump`
([Git for Windows release notes](https://github.com/git-for-windows/build-extra/blob/main/ReleaseNotes.md),
"Known issues", read 2026-12-28).

When something is wrong and you do not know yet that you need a restore, start with the [runbooks](runbooks.md).

## What to keep

Keep all of these, and keep the settings **apart from the dump** (a dump next to its keys gives both to whoever finds
one place):

- **The database**: accounts, workspaces, posts, schedules and connected channels. It goes into the dump, taken as
  described next. Without it all of that is gone.
- **The files**: pictures, videos and exports. With the filesystem driver they are in the media volume
  (`shoutory-data`, mounted at `/data`), which is not in the dump. With S3-compatible storage they are in your bucket
  ([below](#with-s3-compatible-storage)). Without them the posts come back without their pictures and videos.
- **The ledger**: what happened after a backup was taken (erasures, access taken away, and how far the database had
  got). It is in the ledger volume (`shoutory-ledger`, mounted at `/ledger`), or with S3 in the bucket. Without it a
  restore brings back people who asked to be erased and access that was taken away. A copy of it is for the day the
  volume itself is lost. Never put an older copy over a volume you still have. While it cannot be written, erasures and
  purges wait: nothing is removed that could not be recorded. The log names the failure.
- **Both settings files** that `init` writes, `docker/.env` and `docker/keys.env`, or whatever environment you start
  the stack with instead. `keys.env` holds the key-encryption keys (`SHOUTORY_KEK_*`) and the active key id; `.env`
  holds `SHOUTORY_SESSION_SECRET`, `SHOUTORY_HMAC_PEPPER` and every database password
  (`SHOUTORY_DATABASE_PASSWORD_*`, `SHOUTORY_POSTGRES_PASSWORD`). Without the session secret a stored second factor
  cannot be read; without the pepper stored digests no longer match; without a key, the sealed values it protects are
  lost for good. If you have changed the pepper, keep the old one in `SHOUTORY_HMAC_PEPPER_PREVIOUS` for as long as
  unsubscribed addresses, deletions still in their grace period or verified company domains made with it exist, and for
  35 days after the change in any case: `restore` checks each access entry under the pepper it was written with.
- **The release**: the version you run, which is its tag (`git tag --points-at HEAD` in the folder you built from), or
  the exact image tag if you run a published image (a version such as `1.2.3`, not `stable`). A backup is restored with
  the same release. Without it you do not know which one to get.
- **The reverse proxy's settings**, with its certificates. Without them nobody can reach the app until you set the proxy
  up again.
- **Compose override files**, such as `compose.override.yml` or `database-tls.yml`, if you made any. Without them the
  stack starts without what you added.
- **The `tls` folder** in `docker`, if you set up [TLS for the database](scaling.md#tls-for-the-compose-database).
  Without it you have to make new certificates, and until then other machines cannot connect.
- **The DNS records**: the app's address, your [mail records](mail-authentication.md) and any company sign-in text
  record. Without them the address stops leading to the server, mail may be treated as spam and a company domain stops
  counting.
- **The cron job**, or whatever else takes your backup on a timer, if you made one. Without it no new backup is taken,
  and Shoutory does not tell you.

## Take a backup

Back up every day. **You can lose everything made since the last copy**: posts, drafts, files, connected channels and
settings. A post that was already sent stays on the network.

Check the free disk space first (`df -h` on Linux). The dump is written inside the database container and then copied
out, so for a moment it takes its room twice. `docker system df -v` lists the size of each volume
([Docker](https://docs.docker.com/reference/cli/docker/system/df/), read 2027-01-01); to be safe, count on a dump or an
archive as large as the volume it comes from.

Dump as the database superuser. The application tables force row security, so a dump taken as the owner or any
application role fails with an error (`pg_dump` turns `row_security` off and stops when a policy would hide a row;
see the `pg_dump` documentation, read 2026-11-20). Only the superuser dumps every row.

```
docker compose exec -T postgres pg_dump -U postgres -d shoutory -Fc -f /tmp/shoutory.dump
docker compose cp postgres:/tmp/shoutory.dump ./shoutory.dump
docker compose exec -T postgres rm /tmp/shoutory.dump
```

Write the file with `-f` and copy it out, as above; piping the dump through a shell redirect can corrupt a binary
file on some systems. The last command removes the copy inside the container, which would otherwise sit in its
writable layer.

Leave no session of your own open in a transaction (a `psql` left after `BEGIN`, say), before the dump or after it. It
keeps the locks it took and holds back the database's other work for as long as it is open, the job that makes the next
parts of the tables split by time included.

With the filesystem driver, then copy the two volumes:

```
docker run --rm -v <project>_shoutory-data:/from:ro -v "${PWD}:/to" --entrypoint tar postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5 -czf /to/shoutory-data.tar.gz -C /from .
docker run --rm -v <project>_shoutory-ledger:/from:ro -v "${PWD}:/to" --entrypoint tar postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5 -czf /to/shoutory-ledger.tar.gz -C /from .
```

The last step: **move everything off this machine.** Put `shoutory.dump` and the two archives in one place. Put the
settings files in a third place, neither this machine nor where the dump is, together with your proxy's settings, your
override files and the `tls` folder (without `tls/ca.key`, which you already keep elsewhere). Note the release and your
DNS records there too. Delete your own backups after 35 days; an older one may hold data erased since, and the ledger
no longer holds the access taken away before that.

## With S3-compatible storage

The media and the ledger are in your bucket, and the volume commands above do not apply. Your database dump does not
hold them. Turn on versioning, so that a file that is deleted or overwritten can be brought back with your provider's
tools, and remove old versions after 35 days, like your backups. Not every S3-compatible server has both; check yours.

```
aws s3api put-bucket-versioning --bucket <bucket> --versioning-configuration Status=Enabled
```

Save this as `rule.json`. **Applying it replaces every lifecycle rule the bucket has**, so it also holds the
[rule that drops unfinished uploads](../../README.md#storage); add any rule of your own to it:

```json
{
  "Rules": [
    {
      "ID": "shoutory-abort-incomplete-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    },
    {
      "ID": "shoutory-remove-old-versions",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "NoncurrentVersionExpiration": { "NoncurrentDays": 35 }
    }
  ]
}
```

```
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> --lifecycle-configuration file://rule.json
```

Add `--endpoint-url <endpoint>` to both for a server other than AWS. Read 2027-01-01:
[versioning](https://docs.aws.amazon.com/AmazonS3/latest/userguide/manage-versioning-examples.html),
[removing old versions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-rules.html),
[that the rules are replaced](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutBucketLifecycleConfiguration.html).
Versions in the same bucket do not help when the bucket or the account is lost.

## Restore

Restore with the release the backup was made with. Build that tag, or pull that exact image tag.

The steps below start from a stack whose database still runs. Two other cases change some of them.

**The database is lost, the server and its volumes are kept.** In step 2, use the command for a database that is not
there. In step 3, stop `shoutory worker postgres`, and copy the database volume aside only if it still exists (a damaged
one is worth keeping). In step 4, remove only what exists. In step 9, there is no aside copy to delete if none was made.

**Everything is lost, server and volumes.** First get the same release again: clone the repository and check out the
release's tag. Run neither `init`, which writes new keys, nor `up`. Put the two settings files, your override files,
the `tls` folder and your three backup files (`shoutory.dump`, `shoutory-data.tar.gz` and `shoutory-ledger.tar.gz`) in
the `docker` folder. Then get the image:

- **You built it:** from the repository's root, run only the `docker build` line of the
  [Quick start](../../README.md#quick-start), and check that `docker/.env` holds this line for the image, adding it if it
  does not:

  ```
  SHOUTORY_IMAGE=shoutory
  ```

- **You run a published image:** set `SHOUTORY_IMAGE=ghcr.io/shoutory/shoutory:<version>` in `docker/.env`, with the
  version the backup was made with, and run `docker compose pull` in the `docker` folder.

In step 2, use the command for a database that is not there. Skip steps 3 and 4. In step 7, put **both** volumes back,
the ledger from your backup copy: erasures and access taken away after that copy was made are then not replayed. In
step 9, there is no aside copy to delete.

1. Put `docker/.env` and `docker/keys.env` back if they are gone. The database passwords in them are the ones the
   restored roles will have.
2. Check the dump you copied out before anything is removed. Put the file back under another name and list it; a
   damaged or cut-off file fails here, while the old database is still there:

   ```
   docker compose cp ./shoutory.dump postgres:/tmp/check.dump
   docker compose exec -T postgres pg_restore -l /tmp/check.dump
   docker compose exec -T postgres rm /tmp/check.dump
   ```

   With no database to run it in, list the file with a container of its own, which starts no server:

   ```
   docker run --rm -v "${PWD}:/from:ro" --entrypoint pg_restore postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5 -l /from/shoutory.dump
   ```

3. Stop the app and every worker, those on [other machines](scaling.md#a-second-machine) too, and keep the old
   database until the restored instance has signed in: copy its volume aside with
   `docker compose stop shoutory worker postgres`, then `docker volume create <project>_postgres-old` and
   `docker run --rm -v <project>_postgres-data:/from -v <project>_postgres-old:/to --entrypoint cp
   postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5 -a /from/. /to/`.
4. Remove the old database and its volume: `docker compose rm --stop --force postgres` and
   `docker volume rm <project>_postgres-data`.
5. Start an empty database: `docker compose up --detach --wait postgres`. The first start creates the roles again
   from the environment, with row-security bypass off.
6. Copy the dump in, restore it as the superuser, remove the copy in the container and run `ANALYZE`:

   ```
   docker compose cp ./shoutory.dump postgres:/tmp/shoutory.dump
   docker compose exec -T postgres pg_restore -U postgres -d shoutory --exit-on-error /tmp/shoutory.dump
   docker compose exec -T postgres rm /tmp/shoutory.dump
   docker compose exec -T postgres psql -U postgres -d shoutory -c ANALYZE
   ```

   `ANALYZE` gathers the figures PostgreSQL plans its queries with, which the dump does not carry: `pg_dump` leaves them
   out unless asked ([pg_dump](https://www.postgresql.org/docs/18/app-pgdump.html), read 2027-01-01).

   For a large database, add `--jobs=4` after `--exit-on-error` (about one for each processor core). It needs the dump as
   a file, as here, not a pipe ([pg_restore](https://www.postgresql.org/docs/18/app-pgrestore.html), read 2027-01-01).

   The disk needs room for the dump inside the container, the new database (about as large as the old one) and the copy
   you set aside in step 3 (as large as the old one).

7. With the filesystem driver, put the media back. The first command makes the volumes that are gone:

   ```
   docker compose create shoutory
   docker run --rm -v <project>_shoutory-data:/to -v "${PWD}:/from:ro" --entrypoint tar postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5 -xzf /from/shoutory-data.tar.gz -C /to
   ```

   **Keep the ledger volume you have**: it is newer than your backup. Only when the volume itself is gone, put its
   newest copy back; what happened after that copy is then unknown:

   ```
   docker run --rm -v <project>_shoutory-ledger:/to -v "${PWD}:/from:ro" --entrypoint tar postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5 -xzf /from/shoutory-ledger.tar.gz -C /to
   ```

   **When step 5, 6 or 7 fails**, go back to step 4 and begin again with an empty database. Never restore into a
   half-filled one. This holds in the cases above that skip step 4 too: remove what this try made. Do not do step 3
   again, or the half-filled database replaces the copy you set aside.

8. Run `restore` before the app or a worker starts, after every restore. The first command brings an older backup to the schema of
   the version you run:

   ```
   docker compose run --rm -T migrate
   docker compose run --rm --no-deps -T shoutory restore
   ```

   Read what it prints (below), check the secrets (below), then start everything: `docker compose up --detach --wait`.
9. If `restore` said it removed your password and second factor, set a password first (by mail, or `admin link` as
   under [What `restore` does](#what-restore-does)), sign in, and set the second factor up again. Otherwise sign in with
   your password and second-factor code. Look at your workspaces and members. Once that works, delete the aside copy
   with `docker volume rm <project>_postgres-old`.
10. Nothing is posted yet. In each workspace a banner leads an Owner or Admin to the coming posts. Look on each
    network for every post listed there, also one whose time has not come: it may have been sent early after the backup.
    Answer before you start posting: a post that is held asks whether it was posted, and one you sent early can be
    opened and marked **It was posted**. Afterwards **Unschedule** helps only while the post's time has not come, and a
    post whose time passed during the hold goes out at once. A post that comes back as a draft may have been sent too:
    look before you send it again.

Row security survives a restore: the dump records it with each table, and the restored roles are the same roles.

## Move to another server

A move is a planned backup and restore. Two servers that run the same installation would send every post twice, so the
old one is ended for good before the new one starts.

1. On the old server, stop what sends: `docker compose stop shoutory worker`, and the workers on
   [other machines](scaling.md#a-second-machine) too.
2. [Take a backup](#take-a-backup) now, after the stop, and copy the settings files, your proxy's settings, your
   override files and the `tls` folder.
3. End the old server: remove its backup cron job, then `docker compose down`. Keep its volumes until the new server
   works, but never run `up` there again.
4. On the new server, follow [Restore](#restore), the case "Everything is lost". `restore` does there what it does after
   any restore: everyone signs in again, and nothing is posted until an Owner or Admin has answered (step 10).
5. Point the DNS records at the new server and set up the reverse proxy.
6. Set `SHOUTORY_TRUSTED_PROXIES` to the proxy's address as the new server's container sees it (it may differ), and
   restart with `docker compose up --detach`.
7. Point your [outside check](../../README.md#quick-start) at the new server and see it pass.
8. Set up your backup cron job again, and take one backup on the new server now.

**A trial copy**, to see that a restore works, must never use the live bucket or the live volumes: give it empty ones.
`restore` writes a newer mark in the storage it is given, so the live server would take its own database for an old copy
and stop. The copy also holds the real access to your channels, so do not start posting on it.

## What `restore` does

- Erases again what was erased after the backup: a person, a client contact, a workspace or an organization, with its
  files. The ledger names each by a keyed digest of its id, so it needs your `SHOUTORY_HMAC_PEPPER`.
- Takes away again the access taken away after the backup, such as a revoked key or app, a removed member, a changed
  role, a suspension, a disconnected channel or a client contact turned off (one turned on again stays on). A password
  or second factor changed after the backup is removed, and the person sets it again.
- Ends every session, pending invitation, share link, portal grant, upload link, connect link, device code, sign-in
  and reset link and admin link.
- Drops the mail, notifications, chat messages and webhook events the backup still had waiting: they may have gone
  already.
- Holds every workspace, so that nothing is posted until someone has checked (step 10).
- Starts every RSS feed from a new baseline, so items published between the backup and the restore are not posted.

It prints one JSON line (`replayed`, `failed`, `access_replayed`, `workspaces_without_owner`,
`organizations_without_owner`) and then one line for each thing it leaves to you:

- **"there is no ... ledger to replay"**: the ledger storage holds no entry of that kind, and its count is `null`. That
  is right for a server that has never erased a person, or never taken access away. Otherwise the ledger storage is
  missing or is not the one the server wrote: set it right and run `restore` again.
- **"changed since the backup, check it"**: it cannot do this again by itself. Look at it and set it by hand.
- **A suspended account.** Someone whose sign-in address changed after the backup is suspended, because the copy still
  holds the old one. You find them under Admin, Users. Check the address, then lift the suspension. Someone whose old
  address is no longer theirs stays suspended: invite them again at the new one. The only instance admin is named and
  not suspended: check that address at once.
- **A removed password or second factor.** The person sets a new password by mail. An only admin on an install with no
  mail sets it with `docker compose run --rm shoutory admin link --email <address>`.
- **A workspace or an organization with no Owner.** A person erased again may have been its Owner. The printed line
  holds the command that makes one of its members the Owner. It runs as the database owner role, so give it that
  address:

  ```
  docker compose run --rm -e SHOUTORY_DATABASE_URL_OWNER shoutory workspace set-owner <workspace id> --email <address>
  docker compose run --rm -e SHOUTORY_DATABASE_URL_OWNER shoutory organization set-owner <organization id> --email <address>
  ```

  It refuses one that has an Owner and an address that is not an active member's, and writes an audit row.

The command exits 1 when it could not finish, and names each entry it could not replay. Fix the cause and run it again;
what it already did is not done twice. Until it has finished, the app answers 503 to every request except `/healthz`.
With `SHOUTORY_STATUS_TOKEN` set, `/statusz` answers its 503 with `restored_copy` as the cause.

- An entry made with a pepper that is not loaded: add that pepper to `SHOUTORY_HMAC_PEPPER_PREVIOUS`.
- An entry it cannot read, or one that is not as it was written, is named by its key, such as
  `access-ledger/....json`. Look at it, move it away and run the command again. What it held is then not done again, so
  check that by hand. With the filesystem driver:

  ```
  docker run --rm -v <project>_shoutory-ledger:/ledger --entrypoint cat postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5 /ledger/<key>
  docker run --rm -v <project>_shoutory-ledger:/ledger --entrypoint mv postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5 /ledger/<key> /ledger/set-aside.json
  ```

## Check the secrets

```
docker compose run --rm --no-deps -T shoutory secrets check
```

It exits 0 when every sealed value the database holds is under a key id your environment has loaded and active, those
keys open every one of them, and every pepper a stored digest names is loaded; it exits 1 and names what is missing or
wrong otherwise. A wrong value under the same key id is named as `cannot be opened with the loaded key: k1`, followed by how
many secrets of each kind stay closed, such as `(channel_credentials 3 of 10)`. It opens every one, so after a lost key
this list says what is still to be entered again. Keep each key value exactly as it was, and never reuse a key id for a
new value.

Second factors are outside this check. The sign-in library seals them under `SHOUTORY_SESSION_SECRET`, not under a
key above, so an exit of 0 says nothing about that secret: sign in with a second-factor code to know it. If the secret
is lost, turn each enrolled person's second factor off, so that they can sign in and enrol again:

```
docker compose run --rm shoutory account second-factor off --email <address>
```

## Before you rely on a restore

- A restore returns to the moment of the dump, not to the moment of the failure. Nothing replays the write-ahead log.
- After a restored machine snapshot or copied storage, start no worker before `restore` has run. A copy of the instance
  must never share the original's volumes or bucket.
- Moving to a new bucket, take the `marks/`, `access-ledger/` and `erasure-ledger/` objects along.
- The app notices an older database by itself, but not one from a backup under a minute old. Run `restore` anyway.
- Access taken away in the last seconds before the failure may not have reached the ledger. Check it.
- An edit, a delete or a client hold made after the backup is not in the copy.
- A program that repeats an old request can make its post again.
- Look at the network before you post a failed or missed post again.
- A channel whose access was renewed after the backup may ask to be connected again.
- Do not load a dump into a running database. A database swapped under a running app is served for up to 10 seconds,
  so stop the app and every worker first (`docker compose stop shoutory worker`). Rows replaced in place in a running
  database (a data-only restore, `COPY`) while the ledger storage cannot be read are not seen at all.

## Test your backups

The repository has a drill that does this on a throwaway stack: a scheduled post goes out after the backup, the
database, media and ledger volumes are deleted, and everything is put back from the dump, the copies and the kept
settings. It then signs in with a second-factor code and answers the held post. Run it with

```
SHOUTORY_E2E_RESTORE=true pnpm e2e --project restore
```

It runs weekly on Sundays in the repository's `nightly` workflow (job `restore-drill`) and on request. Before every
release tag, start that workflow by hand on the release branch whose tip is the release commit and wait for it to
pass.

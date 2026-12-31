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

Keep these, and keep the settings **apart from the rest** (a dump next to its keys gives both to whoever finds one
place):

- **The two settings files** that `init` writes, `docker/.env` and `docker/keys.env`, or whatever environment you start
  the stack with instead. `keys.env` holds the key-encryption keys (`SHOUTORY_KEK_*`) and the active key id; `.env`
  holds `SHOUTORY_SESSION_SECRET`, `SHOUTORY_HMAC_PEPPER` and every database password
  (`SHOUTORY_DATABASE_PASSWORD_*`, `SHOUTORY_POSTGRES_PASSWORD`). Without the session secret a stored second factor
  cannot be read; without the pepper stored digests no longer match; without a key, the sealed values it protects are
  lost for good. If you have changed the pepper, keep the old one in `SHOUTORY_HMAC_PEPPER_PREVIOUS` for as long as
  unsubscribed addresses, deletions still in their grace period or verified company domains made with it exist, and for
  35 days after the change in any case: `restore` checks each access entry under the pepper it was written with.
- **The media volume** (`shoutory-data`, mounted at `/data`) when the storage driver is the filesystem. It is not in
  the dump.
- **The ledger volume** (`shoutory-ledger`, mounted at `/ledger`). It records what happened after a backup was taken:
  erasures, access taken away, and how far the database had got. A copy of it is for the day the volume itself is
  lost. Never put an older copy over a volume you still have. While it cannot be written, erasures and purges wait:
  nothing is removed that could not be recorded. The log names the failure.
- **The release you run**: its tag (`git tag --points-at HEAD` in the folder you built from). A backup is restored
  with the same release.
- **The dump**, taken as described next.

With S3-compatible storage the media and the ledger are in your bucket, which is your provider's to back up.

## Take a backup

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

Store `shoutory.dump` and the two archives where the settings files are not. Delete your own backups after 35 days; an
older one may hold data erased since, and the ledger no longer holds the access taken away before that.

## Restore

The steps below start from a stack whose database still runs. Two other cases change some of them.

**The database is lost, the server and its volumes are kept.** In step 2, use the command for a database that is not
there. In step 3, stop `shoutory worker postgres`, and copy the database volume aside only if it still exists (a damaged
one is worth keeping). In step 4, remove only what exists. In step 9, there is no aside copy to delete if none was made.

**Everything is lost, server and volumes.** First get the same release again: clone the repository, check out the
release's tag and, from the repository's root, run only the `docker build` line of the
[Quick start](../../README.md#quick-start). Run neither `init`, which writes new keys, nor `up`. Put the two settings
files and your three backup files (`shoutory.dump`, `shoutory-data.tar.gz` and `shoutory-ledger.tar.gz`) in the
`docker` folder, and check that `docker/.env` holds the Quick start's line for the image you have just built, adding it
if it does not:

```
SHOUTORY_IMAGE=shoutory
```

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
6. Copy the dump in, restore it as the superuser and remove the copy in the container:

   ```
   docker compose cp ./shoutory.dump postgres:/tmp/shoutory.dump
   docker compose exec -T postgres pg_restore -U postgres -d shoutory --exit-on-error /tmp/shoutory.dump
   docker compose exec -T postgres rm /tmp/shoutory.dump
   ```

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

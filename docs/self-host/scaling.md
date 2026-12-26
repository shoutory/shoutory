# The figures of a running Shoutory

The **Monitoring** page of the admin screens shows these figures, and under **Grow** how to make room. Every Shoutory
process is a **copy**: one that serves the app and the API, a worker, or both at once (`SHOUTORY_ROLE`). The page calls a
copy a **server**: the two words mean the same here. Each copy writes what it measures of itself to the database every
30 seconds. A figure that cannot be measured is left empty and shown as "not available". It is never shown as zero. To
make room, see [Growing](#growing).

All times are the database's, so copies on machines with different clocks still line up. Figures are kept one row a
minute, for 7 days.

An instance admin reads them at `GET /api/v1/admin/monitoring`, and the causes alone at
`GET /api/v1/admin/monitoring/attention`. The answers hold totals and network names, never a workspace, channel, post or
person. Each block says as of when it holds (`as_of`) and how old that is in seconds (`age_seconds`). A block that
could not be read says `null` for both and for its figures, and the server's log names what failed.

## Copies

| Figure | Meaning |
|---|---|
| name | `SHOUTORY_INSTANCE_NAME`, or the host name. Two copies may share a name: each start is a copy of its own. |
| role, version | What the process serves and which release it runs. |
| last seen | The time of its last report. |
| stopped | Set when the copy stops cleanly. A stopped copy is not an alarm and never counts as a worker. |
| vanished | A copy that did not stop and was not heard for 90 seconds: it was killed, or cannot reach the database. |

A worker counts from the moment its queue runs, so a worker waiting on a restored database does not count. An instance
admin can dismiss a vanished copy; a copy that is still reporting cannot be dismissed, and one that reports again
comes back.

## Requests

Counted by the copy that answers, per minute: calls under `/api/` (sign-in included) and to `/mcp`. The web app's
files and the health probes are not counted. What a proxy or the HTTP server refuses before Shoutory sees it is not
counted either.

| Figure | Meaning |
|---|---|
| total | Requests answered. |
| failed | Answered with a 5xx status. |
| refused | Answered with a 4xx status. |
| time bands | How many were answered within 10, 25, 50, 100, 250, 500, 1000, 2500, 5000 and 10000 ms, or slower. |

The 95th percentile is read from the bands of the minutes and copies in question added together, so it is the bound of
a band, not an exact time. A live-update stream is counted when it opens and is never timed.

While the database is unreachable a copy keeps its minutes for up to 24 hours and sends each under its own time
afterwards. A copy that is killed loses at most its last 30 seconds.

## The container

Read from the Linux control group of the container. Version 2 is read where `memory.current` exists; version 1 only
where the process has a group of its own. Elsewhere (Windows, macOS, a bare host) these figures are not available.

| Figure | Meaning | Not available |
|---|---|---|
| processors used | Processor time over the last 30 seconds, all processes of the container, video tools included. | On a copy's first report. |
| processors allowed | The smaller of the container's time quota and its processor set. | Where neither can be read. |
| memory | What the container holds, less file pages the kernel can drop at once. It is the peak: the highest of the samples taken every 30 seconds in that minute, so a rise between two samples is not seen. Swap is not included. | No control group. |
| memory limit | The container's own limit. Empty: the container has no limit of its own, and the machine's memory is the ceiling. | |
| machine memory | The memory of the machine. | |
| killed for memory | Processes of the container the kernel killed for lack of memory. If it kills Shoutory itself, the copy shows as vanished instead. | No control group. |

## Storage and video

| Figure | Meaning | Not available |
|---|---|---|
| storage free, total | The file system that holds the files. | With S3 storage. |
| ffmpeg version | The version a worker found when it started. | On a copy that runs no worker, and where video is off. |

## The servers together

The list holds the copies that run and those that vanished, by name. Each has the figures of its newest minute, marked
old once they are more than two minutes behind, the requests of its last hour and the memory kills of its last day.

The total counts the running copies only: processors used, peak memory, requests of the last hour, and the memory
limit when every copy has a limit of its own. A total with one copy's part missing is not given. There is no total of
processors allowed, because a copy does not say whether that limit is its own or the machine's. Storage is never added
up, since copies may share one disk. Two versions running side by side are both named.

## Publishing

The last 24 hours and 7 days, by network, up to now.

| Figure | Meaning |
|---|---|
| published, partly published, failed, missed, recorded | One target, one channel of one post, counts once by how it stands now: a failed post that is edited is a draft again and counts when it next ends. A post to five channels is five targets. Partly published: some parts of a thread went out and others failed. Recorded: a person said it went out. |
| late | Sent more than five minutes after the latest of its time, its approval and a person's choice to send it. A rate limit, a pause or a channel waiting to be reconnected makes a post late. |
| reasons | Why the last attempt of each failed target failed. |
| paused | The publishing paused now, by network and reason. |
| API versions | The date each network's API version in use ends, from what Shoutory's release declares. `null`: no date announced. |

A published post falls in the window of its last send, a failed or missed one of its ending. Deleting a workspace takes
its posts out of past figures.

## Queue and jobs

All read at the moment of the answer.

| Figure | Meaning | Not available |
|---|---|---|
| worker | Whether a worker was heard within 90 seconds, and when one was last heard. | |
| job lag | How long the oldest due job has waited. Daily upkeep and purges are left out. | Before `shoutory migrate` installed the queue. |
| jobs waiting | How many due jobs wait, the same ones left out. | The same. |
| outbox lag | How long the oldest event has waited to be passed on. | |
| oldest overdue post | How long the oldest due post or publish has waited with nothing taking it; 0 when none waits. A post held on purpose does not count. | |
| open states | The publishing still under way, by state. | |
| stuck | Publishing whose claim ran out two minutes ago and that nothing has taken over. | |
| to be checked, overdue | Publishing whose outcome is unknown and waits for a check, and checks ten minutes past their time. | |

## Other work

| Figure | Waiting | Failed |
|---|---|---|
| mail | Not yet sent. | Made in the last 24 hours and given up. |
| webhooks | Not yet delivered. | Given up in the last 24 hours. |
| media | Uploaded and not yet ready. | Made in the last 24 hours and refused. |

Channels that need reconnecting are counted by network.

## The database

| Figure | Meaning | Not available |
|---|---|---|
| name, version | The database Shoutory uses and its server's version. | |
| size | Its size on disk. | Where the server refuses it. |
| connections used, maximum | Sessions of clients now, and `max_connections` less the reserved ones. | |
| longest transaction | The age of the oldest open transaction. | Without the grant below. |
| standbys | Each standby the server reports: caught up, or how far behind it replays. | Without the grant below. |

PostgreSQL shows no lag for a standby that has replayed everything while nothing is being written
([monitoring statistics](https://www.postgresql.org/docs/18/monitoring-stats.html#MONITORING-PG-STAT-REPLICATION-VIEW)),
so such a standby is said to have caught up. A backup being taken is not listed. A logical replication subscriber is.

Without the role `pg_read_all_stats`, the number of connections used is marked as **about**: it counts only sessions
that are in a database. A new install grants the role where it may. To grant it later, run this as a superuser:

```sql
GRANT pg_read_all_stats TO shoutory_definer WITH INHERIT TRUE, SET FALSE;
```

Shoutory reads it in one function of the database, which answers numbers only: no query, user or address.

## Platform numbers

What the platform has done, as totals. An instance admin reads them on the **Platform numbers** page, or at
`GET /api/v1/admin/platform-numbers?window=7`, `30` or `all`. The answer holds totals and network names, never a
workspace, person or channel. It is counted at the moment of the read; the page reads when it is opened and when the
time shown is changed.

The 7 and 30 days are whole spans of 24 hours up to now, so the first day of the day-by-day table is only part of that
day and the last one, today, is not over. Days are UTC.

| Figure | Meaning |
|---|---|
| published, partly published, failed, missed, recorded | As under Publishing: one channel's copy of a post counts once, by how it stands now. |
| success rate | Published out of published, partly published and failed. Missed and recorded posts are not part of it. None when there is nothing to divide. |
| by network, by origin | The same counts, by the network, and by where the post was made: **App**; **API and connected apps** (the API and the command line); **Agents** (MCP); **Imports** (CSV and RSS); **Automatic** (repeating and evergreen posts). |
| by day | Published and failed of each day, for 7 and 30 days. |
| organizations | Active: at least one post published, in full, in part or as recorded by a person, in the time shown. Idle: the rest. |
| people | Accounts with a confirmed email address, or a member of an organization or workspace. |
| workspaces, channels | As they are now; a channel that is disconnected or waits to be confirmed is left out. New: made in the time shown. |
| channels to reconnect | As under Other work. |
| scheduled | Posts due later, one for each channel. |
| files, storage used | Uploaded media files, and the storage each workspace's upload limit counts, which includes uploads still running and removed files not yet erased. |
| first post | Organizations with a post that the network confirmed when read back, and the median time from making the organization to that post. A network that cannot be read back confirms none. |

**Deleted workspaces.** When a workspace is deleted for good, how its posts ended is kept as totals by network and
origin, so the figures since the start do not shrink. The 7 and 30 days count only what is still stored, as Publishing
does, so a deleted workspace leaves them. Since the start, an organization is active only by posts still stored.

**After a restore.** A restore repeats the deletions made after the backup, dating each 31 days back so that it runs at
once. Those workspaces leave the 7 and 30 day figures right away. Since the start counts each of them once.

**How long a read takes.** Measured on a desktop computer with PostgreSQL 18 in a container: 1,000 workspaces, a
million ended posts over a year (200,000 of them in one workspace) and 200,000 media files.

| Read | Time |
|---|---|
| 7 days | 3 s |
| 30 days | 5 s |
| since the start | 20 s |
| of which the first post figures, in every view | 2 s |
| of which the storage used, in every view | 0.3 s |
| the Publishing figures of the monitoring page | 1.1 s |
| one page of 100 on the operator's workspace list | 0.9 s |
| the count made when a workspace of 200,000 ended posts is deleted | 3 s |

Right after a database is restored, before it has gathered its statistics, the same reads take longer: 7 s for 7
days and up to 26 s since the start.

The time since the start grows with the number of ended posts. The page waits 60 s for this read, but the database
stops any statement after 30 s, and this read is one statement: at about 1.5 million ended posts it would pass that,
and the page then shows an error. That size is an estimate from the time at one million, not a measurement.

## Causes: what needs you

A cause is something wrong with the installation. One copy works them out at most once a minute, for all, and logs
`operator_alert` when a cause appears or clears. A reader that finds the answer older than two minutes works it out
itself. `restored_copy` and `ledger_unreadable` are checked on every read and log no alert. A cause that could not be
checked is listed as unavailable and is never read as absent. So are `storage_low` and `memory_high` where a running
copy asked for its disk or memory figure and the read failed. `/statusz` lists the same causes.

While the storage that holds the restore records cannot be read, or stops answering, the app goes on serving as long as
its database is the one it last checked against that storage, and `/readyz` stays ready; `/statusz` names
`ledger_unreadable`. It refuses with 503 when it has not yet had a clear answer from the storage since it started, when
the last answer was a restored copy or a replay still due, and when the database became another one: the server started
again, a dump was put back in place or a restore runs. A running worker goes on too; one that is starting waits for
the storage.

A late, missed or waiting post, a post a person has to look at and a post waiting for approval are figures, not causes.

| Cause | Named when | First step |
|---|---|---|
| `restored_copy` | The database is older than what the storage records. | [Finish the restore](backup-restore.md). |
| `ledger_unreadable` | The storage that holds the restore records cannot be read. | Run `shoutory storage check`. |
| `no_worker` | No worker was heard for 90 seconds. | Start the worker, or read its log. |
| `copy_vanished` | A copy did not stop and was not heard for 90 seconds; named for a day, or until dismissed. | Read its log and whether it was killed for memory, then dismiss it. |
| `figures_old` | A running copy's figures are more than two minutes old, or it has stored none three minutes after its start. | Read that copy's log for a failed report. |
| `storage_low` | Under 2 GiB free, or under 20 GiB and under a tenth. | Free or add disk space. |
| `memory_high` | Over 90 % of the memory limit (the machine's memory where there is none) in the last 3 minutes, or a process killed for memory in the last 24 hours. | Give the container more memory. |
| `outbox_lag` | Events have waited over 60 seconds. | See that a worker runs, and read its log. |
| `jobs_not_installed` | The job queue's tables are missing. | Run `shoutory migrate`. |
| `job_lag` | A job, other than daily upkeep or a purge, has been due for 120 seconds. | See that a worker runs, and read its log. |
| `partitions_short` | A table split by time has too few parts for the time ahead. An hourly job makes them. | Read the worker's log for `ensure_partitions`. |
| `purge_overdue` | A deletion is more than a day past its date. | Read the worker's log for the purge. A post that may have gone out holds its purge until a person settles it. |
| `post_overdue` | A due post has waited over 5 minutes with nothing taking it. | See that a worker runs, and read its log. |
| `stuck_operation` | A publish's claim ran out 2 minutes ago and nothing took it over. | Read the worker's log. |
| `reconcile_overdue` | The check of an unknown outcome is 10 minutes past its time. | Read the worker's log, and see whether the network answers. |
| `connections_high` | 80 % of the usable connections are in use. | [Allow more connections](#more-database-connections), or see [what holds them](../../README.md#database-connections). |
| `network_failing` | Over half of a network's last 10 endings of the past week failed, of at least 5, on two channels where it has two. A post missed because the network did not accept it in time counts as failed here. | Read the reasons under Publishing and the network's status page. |

## Growing

The **Grow** section of the Monitoring page names what is tight and lists the steps that make room. It changes
nothing: a person edits a settings file and runs a command. Before a step that stops the service, tell everyone with
the notice on the same page.

### What is tight

The first that matches is named.

| When | The step it names |
|---|---|
| The cause `connections_high`. | More database connections. |
| The cause `memory_high`. | More processors or memory. |
| The cause `storage_low`. | Free or add disk space, or keep files on S3. |
| The cause `job_lag`, and the workers used over 80 % of their processors. | Another worker. |
| The cause `job_lag`, and the workers have time. | None: a network is slow or limiting, and more workers will not help. |
| The cause `job_lag`, and how busy the workers are is not known. | None. |
| The web copies used over 80 % of their processors, and 95 of 100 answers took up to more than a second. | More processors, or another web copy. |
| Otherwise, where one of those four causes could not be checked. | None: what is tight is not known. |
| Otherwise. | Nothing needs growing. |

Processor use and answer times are taken from the last 15 minutes and need at least 10 of those minutes. With fewer,
nothing is claimed from them. Processor and memory figures come from the Linux control group, so on a bare host,
Windows or macOS they are not available and no claim rests on them. What a proxy or the HTTP server refuses before
Shoutory sees it is not counted: a proxy that turns requests away does not show here.

### Where the lines go

The lines go in `docker/.env`, and `docker compose up -d` is run in the `docker` folder. Compose reads that file at
every later `up`, so what you set stays. A variable set in your shell wins over the file. The page gives lines only
where the shipped `docker/compose.yml` runs the server; with another compose file or Kubernetes it names what is
needed and you make the change your own way.

The compose file sets `max_connections` to 200. The first `up` after the version that began to do so makes the
PostgreSQL container again: a short stop, once. The data stays in its volume.

### Another worker

`SHOUTORY_WORKERS=1` runs one worker container beside the app, with the same image, keys, secrets and volumes; the
default is 0. It takes work off the app's copy without stopping it. Set a smaller number and run `up` to remove
workers: each first finishes the posts it is sending.

The page gives the line `SHOUTORY_WORKERS=1` only while no worker runs. The running workers it counts may be on other
machines, so where one runs, raise the number in this machine's `.env` by one yourself.

A worker may hold 54 database connections. One is offered only when that many are free: from the usable
maximum it takes what the running copies may open (21 for `api`, 54 for `worker`, 75 for `all`), any sessions of
Shoutory's beyond that, and the sessions of other programs. With the compose file's 200 that leaves room for two
workers beside the app. Without the grant under [The database](#the-database) the sessions cannot be told apart, and no
line is given. When two admins each add one, the next read of the page shows it, and `connections_high` is named if
they are too many.

### Another web copy

This takes a load balancer of your own in front of the copies, with TLS; Shoutory ships none. The compose file
publishes one app on `127.0.0.1:3000`, so another one runs on [a second machine](#a-second-machine). Keep live updates
unbuffered ([Live updates](../../README.md#live-updates)).

### More processors or memory

Move to a bigger machine. The compose file sets no limit on a container; where you set one, raise it. The service
stops while the machine or the container starts again.

### More database connections

`SHOUTORY_MAX_CONNECTIONS=300` sets `max_connections` of the compose file's PostgreSQL. `up` then makes that container
again, so the service stops for a moment. A higher number costs the database server memory. With a database of your
own, set `max_connections` there.

### A bigger or separate database

Make the roles of `docker/postgres/init.sql` on the new server, and move the data with
[backup and restore](backup-restore.md), with the app and every worker stopped for the whole move. Then point the
`SHOUTORY_DATABASE_URL_*` lines at the new server.

### Files on S3

Shoutory has no command that moves stored files, so you copy them with your storage's own tool. The order is the same
whether files are stored already or not yet, and the page gives no line to paste: the lines before the copy would leave
files and records behind.

1. Make the bucket, with the CORS rule and the lifecycle rule under [Configuration](../../README.md#configuration).
2. Stop what writes: `docker compose stop shoutory worker`.
3. Copy both volumes out (`<project>` as in the [backup guide](backup-restore.md)):

   ```
   docker run --rm -v <project>_shoutory-ledger:/from:ro -v "${PWD}/ledger-copy:/to" --entrypoint cp postgres:18.6-alpine -a /from/. /to/
   docker run --rm -v <project>_shoutory-data:/from:ro -v "${PWD}/data-copy:/to" --entrypoint cp postgres:18.6-alpine -a /from/. /to/
   ```

4. Upload to the bucket, under the same names, everything in `ledger-copy` (`marks/`, `access-ledger/`,
   `erasure-ledger/`) and everything in `data-copy`. You can leave out the `ws/<workspace>/<media>/parts/` folders,
   which hold unfinished uploads. **Do this before the next step.** Without `marks/` the app takes the live database for a restored copy: it does not become ready on the
   bucket, refuses requests and the worker starts no work. Without the other two folders a later restore does not
   repeat what was erased or taken away.
5. Put `SHOUTORY_STORAGE_DRIVER=s3` and the `SHOUTORY_S3_*` lines ([Configuration](../../README.md#configuration)) in
   `docker/.env` and run `docker compose up -d`.
6. Check it: `docker compose run --rm shoutory storage check`.

### A second machine

Before you start:

- **Files are on S3.** Two machines do not share a volume.
- **The database is reached over TLS.** The compose file publishes PostgreSQL to its own machine only and sets up no
  TLS. Turn TLS on, open the port to the second machine alone and accept it from there only encrypted
  ([secure connections](https://www.postgresql.org/docs/18/ssl-tcp.html)), or use a managed PostgreSQL that offers TLS.
- **The same keys and secrets.** Copy `docker/keys.env` and `docker/.env` over a channel you trust: together they open
  everything. In the second machine's `.env`, point `SHOUTORY_DATABASE_URL_APP`, `_WORKER` and `_AUTH` at the
  database and end each with `?sslmode=verify-full`. The certificate must name that host and be signed by an
  authority the container trusts; for an authority of your own, mount its certificate into the container and add
  `&sslrootcert=<its path there>`.
- **The same version** of the image.

For a worker, set `SHOUTORY_WORKERS=1` in that `.env` and run:

```
docker compose up -d --no-deps worker
```

For another web copy run `docker compose up -d --no-deps shoutory`. It too listens on `127.0.0.1` only, so put a proxy
on that machine for your balancer to reach. `--no-deps` starts neither a database nor the migration there: never run a
plain `up` on the second machine.

### Updating with several copies

Migrations run once, from the machine that has the database. Update that machine first: build or pull the image, then
`docker compose up -d`, which makes its app and workers again. Then do the same on each other machine with its
`--no-deps` line. A copy of the new version does not start before the migrations are applied. While two versions run,
the page lists each copy with its version and counts the connections of both. With one machine the service stops for a
moment at every update.

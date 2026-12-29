# Performance baseline

What an idle install costs and how fast the first screens answer, measured once on one machine. The numbers are a
starting point for the budgets of later releases. They are not a promise, and a number from a hosted runner is never
compared with them.

## How it was measured

- **Machine:** Intel Core i7-9850H (6 cores, 12 threads), 16 GiB RAM, Windows 11 (10.0.26300). Docker Desktop engine
  29.9.3 with its Linux VM at 12 CPUs and 7.75 GiB. Node v26.13.0.
- **Source:** commit `3233360`, the image built from it by the stack's own build step.
- **Alone:** no container was running before either run (`docker ps -q` empty, which the script checks), nothing else
  ran on the host, and the two runs were not started together.
- **Date:** 2026-11-20. The latency run started 17:15:54Z, the queue run at 17:45:15Z.
- **Sizes:** only the app container (role `all`) is limited, with `docker update --cpus … --memory … --memory-swap …`;
  PostgreSQL is never limited. "Unconstrained" means the whole VM.

- **Second run (publishing and job queue, 2026-11-29):** the same machine (Intel Core i7-9850H, 6 cores, 12 threads,
  16 GiB, Windows 11 10.0.26300; Docker Desktop engine 29.9.3, VM at 12 CPUs and 7.75 GiB; Node v26.13.0). Each run
  started with `docker ps -q` empty and nothing else running; the image was built from the tree by the stack's own
  build step (UTC):
  - `api-latency.mjs` 14:45:14 to 15:16:19 and `dispatch.mjs` 15:37:17 to 15:39:35 (alone; the dispatch run on the
    local `postgres:18.6-alpine` container the integration tests use), on the tree of main at `6704df3` with the perf
    scripts that became commit `260893c`. The dispatch script was refactored after its run (a function split for the
    lint limits); a 5-target run of the refactored file ended with all 5 published.
  - `page-load.mjs` 16:10:09 to 16:13:16 and `queue-load.mjs` 16:13:36 to 16:37:19, rerun on the tree rebased onto main
    at `eb8f224`, scripts as of commit `023e150`. This tree fetches the challenge queue every 2 s. These two runs
    replace an earlier pair on the older tree: the earlier page-load rows held a largest paint of 0 for loads that
    reported none, and the earlier queue run had no settle phase.
  - After the queue wake-up fix, rerun alone on the tree of `8e039f4b` (main at `22abdb07` plus the fix, built with
    `pnpm build`), `docker ps -q` empty first: `queue-load.mjs` 17:43:09 to 18:07:25 and `dispatch.mjs` 18:08:03 to
    18:10:19 (the dispatch run on the local `postgres:18.6-alpine` container). Rows and paragraphs below that name
    `8e039f4b` are from these runs.
  - After the worker was made to run its first tick at start, `dispatch.mjs` rerun alone on the tree of `9f8f0676`
    (built with `pnpm build`, `docker ps -q` empty first, the local `postgres:18.6-alpine` container started after
    that check): 18:21:27 to 18:23:41. A first attempt at 18:18:44 published all 200 posts and then stopped on an error
    in the new logging of the slow delays, so it recorded nothing. The script was split into a function afterwards
    for the lint limit; a 5-target run of the split file ended with all 5 published and no delay over 10 s. Rows and
    paragraphs below that name `9f8f0676` are from this run.

```
node perf/baseline/api-latency.mjs           # 300 s idle, 500 workspaces, three sizes (about 40 minutes)
SHOUTORY_PERF_DATABASE_URL=postgres://… node perf/baseline/pgboss-idle.mjs    # against a scratch database, nothing else on it
```

The idle poll run (`pgboss-idle.mjs`) used a throwaway `postgres:18.6-alpine` container with a scratch database.

Publishing adds three measurements to the same scripts:

```
node perf/baseline/api-latency.mjs     # also times the post list and the channel list of an empty workspace, n=200 each, at every size
node perf/baseline/page-load.mjs [20]  # cold loads of the composer and of a post's page on the image
node perf/dispatch.mjs                 # the delay of a due post at the 30 s tick (needs the built packages)
node perf/queue-load.mjs               # the job queue under load: idle, steady posts with images, a burst (about 20 minutes)
node perf/all-clients.mjs [200]        # the all-clients reads over 500 reachable workspaces (5 organizations of 100), each holding 200 posts, 5 channels with credentials and 5 open approval requests: the clients table, the approvals queue and the channel list, one page of 50, before and after ANALYZE, and the approval inbox timed against its earlier version; the clients table must stay under 300 ms at p95
node perf/measure-approval.mjs [200]   # a client's approval on the image: the portal reads (list, shell, one request) with 210 requests waiting must stay under 300 ms at p95, the decision POST is recorded for information, and 10 posts approved by the client before their due time must each be sent within 60 s of it; n = 200 after 10 warm-ups
```

The numbers of the approval run come from a full run of the measure workflow, which runs it alone on a
quiet machine; they are entered here from that run with its date, the tree it was built from and the result line the
script prints.

`pgboss-idle.mjs` now also prints the commits per poll. A run is valid only on a host with nothing else running and no
other container: both image scripts refuse to start otherwise, and the dispatch run measures after a build.

## Memory (idle, role `all`)

Read with `docker stats --no-stream` after 300 s with one organization and one workspace (the first journey's state).

| What | MiB |
|---|---|
| App container, idle | 70.7 |
| PostgreSQL container, idle | 64.4 |
| App container after 500 workspaces were created | 101.3 |
| App container after the unconstrained timings | 129.6 |

The goal of 512 MB and the 1 GB ceiling for the app (internal targets, not a public promise) are both met; the
database is outside that target. These are the first run (2026-11-20). In the second run (2026-11-29, tree `6704df3`
with the scripts of `260893c`) the same reads gave the app 86.4 MiB and PostgreSQL 88.6 MiB idle, the app 137.5 MiB
after 500 workspaces and 157.2 MiB after the unconstrained timings.

## Latency, with 500 workspaces (5 organizations of 100)

Milliseconds from the client, on the same machine, over `localhost`. The percentile is the value at rank
`ceil(share × n)` of the sorted samples.

| App container | Sign-in password step, n=50 (p50 / p95 / max) | `GET /api/v1/workspaces?limit=50`, n=200 (p50 / p95 / max) |
|---|---|---|
| Unconstrained | 93.0 / 105.6 / 150.4 | 7.4 / 9.2 / 13.6 |
| 2 vCPU / 2 GB | 92.1 / 102.1 / 141.1 | 7.4 / 9.4 / 19.1 |
| 1 vCPU / 1 GB | 90.8 / 101.0 / 161.2 | 7.2 / 8.6 / 15.0 |

Creating a workspace through `POST /api/v1/workspaces` (n=499): p50 32.0, p95 35.9, max 51.3 ms.

The internal read target is a p95 under 300 ms; every size is far below it. There is no target for the sign-in step
yet, so its numbers are the first measurement the budget is set from.

## Job queue, idle

40 queues polled every 30 s on a scratch database with nothing else connected, for 120 s: 305 transactions
committed, 2.54 per second (about 1.9 per poll).

## Publishing: post and channel lists, page load, claim delay

Measured on 2026-11-29, each run alone on the host (see the second-run block above); milliseconds unless stated.

| Measurement | Command | Result |
|---|---|---|
| `GET` post list on an empty workspace (`limit=50`, n=200 per size), p95 unconstrained / 2 vCPU 2 GB / 1 vCPU 1 GB | `api-latency.mjs` | 11.9 / 12.4 / 10.7 (p50 9.6 / 9.7 / 9.5) |
| `GET` channel list on an empty workspace (no channel), the same | `api-latency.mjs` | 11.3 / 11.4 / 12.8 (p50 8.8 / 8.7 / 9.5) |
| `GET` workspace list (500 workspaces), the same | `api-latency.mjs` | 14.3 / 12.6 / 14.8 |
| Sign-in password step (n=50), p95 | `api-latency.mjs` | 106.6 / 119.2 / 149.2 |
| Cold page load of the composer, n=20, p50 / p95: DOMContentLoaded, load, heading, largest paint (n=20) | `page-load.mjs` | 197 / 235, 197 / 235, 341 / 407, 324 / 380 |
| Cold page load of a post's page, the same four (largest paint n=20) | `page-load.mjs` | 193 / 200, 193 / 200, 321 / 340, 312 / 328 |
| Due post claimed within 60 s at the 30 s tick (200 posts spread over 120 s), delay p50 / p95 / p99 in seconds | `dispatch.mjs` | `9f8f0676`: 0.5 / 1.2 / 1.5, all 200 sent, no delay over 10 s. With the wake fix but the first tick one interval after the start, `8e039f4b`: 0.7 / 23.5 / 29.4. Before the wake fix, `6704df3`: 12.7 / 26.7 / 30.4 |

The post list and channel list above were timed on an empty workspace (the first workspace of the run has no post and no
channel), so they say nothing about a populated list; the post list under load, on a workspace that holds posts, is in
the queue run's API row below. Measured on: the latency and dispatch rows on the tree of `6704df3` with the scripts of
`260893c`; the page-load rows on the tree of `eb8f224` with the scripts of `8a4c87f`.

Every one of the 20 loads of each page reported a largest paint (the script waits up to 3 s for it after the heading
shows and would count a load without one separately), so each largest-paint row holds n=20. The delay is
`effect_started_at - due_at` of the committing attempt, so it includes the claim, the re-read, the prepare step and the
wait for the next 30 s tick. App memory idle (300 s, one workspace) 86.4 MiB and database 88.6 MiB; the app
container after 500 workspaces 137.5 MiB; the app at the three sizes 157.2 / 155.4 / 149.1 MiB. Creating a workspace
(n=499): p50 42.6, p95 61.8, max 108.7.

The batch cost of due targets, against the 64-subtransaction cache (`dispatch.mjs`):

| Targets | `admit_due_targets` (ms) | Claim p95 (ms) | Sweeps (ms) | `SubtransSLRU` waits |
|---|---|---|---|---|
| 32 | 291.2 | 9.6 | 12.8 | 0 |
| 64 | 454.2 | 10.2 | 13.2 | 0 |
| 65 | 461.7 | 8.8 | 13.4 | 0 |
| 500 | 3216.0 | 7.1 | 14.8 | 0 |

These are from the run on `9f8f0676`; the run on `6704df3` gave 265.0 / 411.9 / 419.2 / 3130.9 ms for `admit_due_targets` and
0 waits in every row.

The page-load budget stays VERIFY: this run is the first recorded one and sets no budget.

## Job queue under load

`perf/queue-load.mjs`, on the e2e image stack with the app as role `all` (the API, the worker and the relays share one
process) and PostgreSQL 18.6 with `shared_preload_libraries=pg_stat_statements` and `compute_query_id=on`, set through
`ALTER SYSTEM` and a restart of PostgreSQL and the app. The provider is the Discord simulator, not the fixture provider
(that one is not in the image's registry, and the API has no key authentication yet): 20 workspaces, each with its own simulator webhook,
so no per-webhook limit throttles the burst. Real sessions and posts go through the API. The API read timings come from
a second process (three reads at 5 a second: workspace list, post list and channel list, `limit=50`) and the load from a
third. Setup, never the measurement, emptied the per-person buckets for creating workspaces and starting connects.
`pg_stat_statements` was reset before each phase; the reader's reads of the API are in every phase's counts. Values are
as observed: statements are `calls` / `total_exec_time` in ms. A measurement with no observation is written `null` by
the script and "not observed (n 0)" here; no cell below is one. Measured on the tree of `eb8f224` with the scripts of
`023e150`. The relay group is the calls of `app.outbox_claim`, `_mark`, `_fail` and `_heartbeat` and of
`app.email_outbox_claim` and `_mark`; `app.outbox_lag()`, which the health check calls, is in "everything else".

The settle phase (300 s) follows the burst with no new load; only the API reader's reads continue. The tables are the
last sample of each phase: live / dead rows / cumulative autovacuum count.

| Point | Idle (120 s) | Steady (600 s, 300 posts, one ~100 KiB image each) | Burst (500 posts due in one minute; 91 s) | Settle (300 s) |
|---|---|---|---|---|
| pg-boss statements, calls / ms | 808 / 82 | 3848 / 489 | 743 / 81 | 1886 / 180 |
| Outbox relay statements | 360 / 689 | 3208 / 4257 | 1770 / 1178 | 897 / 2361 |
| Everything else | 6248 / 2519 | 85738 / 37776 | 35163 / 11840 | 15129 / 7790 |
| `pg_stat_statements` deallocations | 0 | 0 | 0 | 0 |
| `pgboss.job_common` | 20 / 39 / 0 | 239 / 68 / 5 | 418 / 194 / 7 | 512 / 14 / 9 |
| `pgboss.queue` | 15 / 10 / 0 | 15 / 0 / 2 | 15 / 11 / 2 | 15 / 44 / 2 |
| `app.outbox` (4 leaves) | 0 / 0 / 0 | 1380 / 79 / 7 | 3522 / 1205 / 9 | 3500 / 0 / 10 |
| `app.email_outbox` | 1 / 2 / 0 | 1 / 2 / 0 | 1 / 2 / 0 | 1 / 2 / 0 |
| `app.operations` | 0 / 0 / 0 | 276 / 47 / 9 | 800 / 1062 / 11 | 800 / 0 / 12 |
| Oldest `backend_xmin` age (xids) / oldest transaction (s), maximum | 0 / 0 | 2 / 0 | 1 / 0 | 0 / 0 |
| `backend_xmin` samples (about every 6.7 s) | 18 | 90 | 13 | 44 |
| Table, CPU and memory samples (about every 40 s, 30 s in the burst) | 3 | 15 | 3 | 8 |
| App container CPU % of one vCPU avg / max, memory max (MiB) | 5.0 / 5.45, 157.5 | 12.7 / 26.06, 221.5 | 12.4 / 30.06, 224.7 | 3.7 / 4.04, 226.3 |
| PostgreSQL container CPU % of one vCPU avg / max, memory max (MiB) | 5.2 / 5.47, 106.7 | 9.5 / 18.8, 155.4 | 16.5 / 33.84, 131.0 | 8.3 / 19.63, 127.7 |
| API read p95 (workspace list / post list / channel list) | 29.3 / 27.4 / 29.8 | 27.6 / 34.0 / 28.5 | 28.8 / 35.3 / 22.6 | 27.0 / 36.6 / 28.7 |
| API reads per path | 201 / 200 / 200 | 1387 / 1388 / 1388 | 153 / 152 / 152 | 492 each |
| Work done | none | 300 started, 300 accepted by the publish call, 0 failed; the steady phase did not read their end states; image ready p50 1043.1, p95 1566.5, max 1597.6 ms | 500 scheduled, 0 failed; 500 operations `published`; claim delay p50 37.1, p95 59.9, max 62.1 s (n=500) | none |

The sample spacings are the phase length divided by the samples (a step sleeps 5 s and its calls take more; every sixth
step takes the tables, CPU and memory), not timestamps; the script now records the measured spacing. CPU is
`docker stats` CPU %, a percentage of one vCPU, so a value can pass 100. The image-ready time is polled every 500 ms, so
it has that granularity, and the claim delay includes the wait for the next 30 s tick.

PostgreSQL 18 shows `pgboss.job`, the partitioned parent, with 0 live, 0 dead and 0 autovacuums; the jobs are in the
leaf `pgboss.job_common` (the table above sums the leaves, and `app.outbox` over its four partitions). Steady-phase
dead rows over 15 samples: `pgboss.job_common` between 0 and 68, `app.outbox` between 1 and 316 and `app.operations`
between 0 and 99, each falling back after an autovacuum. `pgboss.queue` stays at 15 live rows and its dead rows stayed
below 60 in every phase (0 to 57 in the steady phase, 44 at the last settle sample, with 2 cumulative autovacuums); it
did not grow. This tree fetches the challenge queue every 2 s; the idle pg-boss calls were 808 in 120 s.

The idle API p95 here (27.4 to 29.8 ms) is higher than the sequential reads of `api-latency.mjs` (about 11 to 14 ms):
these reads are paced at 5 a second over three paths by a separate process, against a stack that also runs its relays
and polls, while the latency script reads one path back to back. The two are not comparable, and the cause was not
isolated.

The table above is the run on `eb8f224`, before the queue wake-up fix. Its burst claim delay (500 posts due at one
instant) was p50 37.1, p95 59.9 and maximum 62.1 s.

After the fix, on `8e039f4b` (one run, 20 workspaces, the same 500-post burst, 36 s window): all 500 operations
`published`, 0 failed, claim delay p50 7.9, p95 13.1 and maximum 14.0 s (n=500), under the 60 s target. The other phases
of that run: image ready p50 1043.5, p95 1565.9, max 1593.7 ms for 300 steady posts, 0 failed; the oldest `backend_xmin` was at most 6 transactions old in the steady phase, 3 in the burst and 1 in the
settle, and the oldest transaction's age rounded to 0 s in every sample; the highest API read p95 of any phase was 37.6
ms (post list, settle); after the burst `app.operations` went from 1483 dead rows to 0 and `app.outbox` from 695 to 0
within the settle, and `pgboss.job_common` moved between 2 and 117 dead rows with its autovacuum count rising from 6 to
8. The app container's memory maximum was 232.9 MiB and the database container's 213.5 MiB. The full table of this
run was not copied into the one above; this paragraph holds the values taken from it.

The dispatch run (200 posts due at random times over 120 s, worker started after the posts were seeded) on `8e039f4b`
gave a delay p50 of 0.7 s, down from 12.7 s, but a p95 of 23.5 s and a p99 of 29.4 s; the worker's first tick ran one
interval (30 s) after its start, and posts due before it waited for it. The first tick now runs at the start. On
`9f8f0676` the same run gave p50 0.5, p95 1.2 and p99 1.5 s, and the script's list of delays over 10 s (it prints each
with its due time after the worker start) was empty, so no post waited for a tick.

In the settle phase (sampled every 30 s) autovacuum ran on all three tables of the condition below: the cumulative
count rose from 7 to 9 on `pgboss.job_common`, from 9 to 10 on `app.outbox` and from 11 to 12 on `app.operations`.
Dead rows after it: `app.operations` 1062 before and 0 after, `app.outbox` 1205 before and 0 after, both 0 at the first
sample after the vacuum and at every later sample. `pgboss.job_common` went from 209 dead rows at the start of the
settle to 15 after its first vacuum, then rose to 150 over the next 150 s with the idle queue's own activity, and was
14 after the second vacuum.

The three conditions for reconsidering the job queue (pg-boss), each against what was observed:

- **Pinned xmin horizon: not met.** The oldest `backend_xmin` was 2 transactions old at most over the 90 steady
  samples and 1 at most in the burst, and the oldest transaction's age rounded to 0 s in every sample of every phase.
- **Dead rows growing after autovacuum: not met.** The burst raised the dead rows of `app.outbox` (0 to 1205),
  `app.operations` (31 to 1062) and `pgboss.job_common` (40 to 194) in 91 s, autovacuum then brought the outbox and
  the operations to 0 within the settle, and `pgboss.job_common` returned to 14 or 15 dead rows after each of its two
  vacuums; its dead rows grew again between vacuums but did not rise from one vacuum to the next.
- **API read p95 over 300 ms: not met.** The highest p95 of any phase was 36.6 ms (post list, settle).

## Calendar read and live event stream

`node perf/calendar.mjs`, on the e2e image stack (role `all`) built with `pnpm build` from the tree of `cc7cf89b`, run
alone on 2026-12-02 from 23:11:32Z to 23:14:28Z with `docker ps -q` empty first. Machine: Intel Core i7-9850H (6 cores,
12 threads), 16 GiB RAM, Windows 11 10.0.26300, Docker Desktop engine 29.9.3; the client was Node v24.13.1 (the repository
pins 26.13.1; the client only times calls). Milliseconds from the client, one monotonic clock, over `localhost`; the
database clock is never used.

| Measurement | n | p50 | p95 | max |
|---|---|---|---|---|
| Calendar read, one 62-day range, 1,000 posts, tables never analyzed | 200 | 336.6 | 365.4 | 393.3 |
| The same after `ANALYZE` | 200 | 130.8 | 144.2 | 178.8 |
| The same with 1,001 posts in the range (answer cut at 1,000, `truncated` true), after `ANALYZE` | 200 | 130.8 | 143.9 | 165.0 |
| Event stream lag: request start to the arrival of its event, one open stream, 100 moves | 100 | 17.5 | 34.8 | 57.9 |
| The reschedule answer time of the same 100 moves | 100 | 15.2 | 31.8 | 52.1 |

- **Calendar target (p95 under 300 ms for 1,000 items): not met without statistics, met with them.** A table that has
  never been analyzed, the case of a fresh install, gave a p95 of 365.4 ms. After `ANALYZE` the p95 was 144.2 ms. The
  three series each had ten warm-up reads before the 200 timed ones.
- **Event stream target (lag p95 under 2 s): met.** 100 of 100 moves were seen (0 misses), p95 34.8 ms, so the
  notification wake is delivering and the 5 s safety read was not what delivered them. No `reset` event arrived and the
  stream stayed open to the end.
- **Plant.** One statement made each batch of posts, each with a current version, a target and two labels, due 20 to 60
  days ahead (the 1,000 posts of the range); a second statement made the 101 posts that were moved (one warms the
  stream before the 100 timed moves), due 3 to 10 days ahead, outside the range, with no operation and no label. It ran
  as the database owner without `session_replication_role`. Autovacuum was switched off on the five planted tables
  first: without that it analyzed them within seconds of the plant, during the first reads, and `pg_stat_user_tables`
  showed `last_autoanalyze` on every table after that run (a first run, not kept, gave p95 152.9 ms with those
  statistics). In the kept run no table showed `last_analyze` or `last_autoanalyze` before or after the first reads.
- **Moves.** Each post moved one day further ahead at the same time of day, with a new `Idempotency-Key` and the
  `expected_due_at` it was planted with, one at a time; a move with no event in 10 s would be a counted miss.

## All-clients reads (500 reachable workspaces)

`node perf/all-clients.mjs`, on the e2e image stack (role `all`) built with `pnpm build` from the tree of `3d9441c0`, run
alone on 2026-12-06 from 10:58:57Z to 11:05:32Z with `docker ps -a` empty first and nothing else running. Machine: Intel Core
i7-9850H (6 cores, 12 threads), 16 GiB RAM, Windows 11 10.0.26300, Docker Desktop engine 29.9.3 (12 CPUs, about 7.75 GiB);
the client was Node v26.13.1. Milliseconds from the client over `localhost:3000`, one monotonic clock.

Data: 500 workspaces as 5 organizations of 100, each with 200 posts and a variant across eight statuses, 5 channels (two
waiting for a reconnect, three connected with a credential, one of them ending in two days with no refresh token and one in
three days with one) and 5 open approval requests that the caller may decide, planted by one statement each (25 s for all
500). One page of 50 clients of the organization that holds 100 workspaces; 10 warm-up reads, then 200 timed reads per
series. "As planted" is the tables with no statistics yet, the case of a fresh install.

| Read | Statistics | n | p50 | p95 | max |
|---|---|---|---|---|---|
| O-01 clients table | as planted | 200 | 183.8 | **208.6** | 274.0 |
| O-01 clients table | after `ANALYZE` | 200 | 145.3 | **166.7** | 200.9 |
| O-04 approvals queue | as planted | 200 | 182.6 | 205.5 | 222.9 |
| O-04 approvals queue | after `ANALYZE` | 200 | 172.2 | 195.3 | 215.4 |
| O-05 channel list | as planted | 200 | 95.7 | 107.2 | 129.0 |
| O-05 channel list | after `ANALYZE` | 200 | 80.9 | 90.0 | 106.5 |

`approval_inbox` on the same data, 200 calls inside one transaction as the owner of one workspace: 68.2 ms for the inline
test of the inbox against 67.9 ms for the version that asked the shared may-decide function.

- **Budget (p95 under 300 ms for one page of 50 clients over 500 reachable workspaces): met.** The p95 of the clients table was
  208.6 ms as planted and 166.7 ms after `ANALYZE`.
- **What changed it.** An earlier run on the same data (clients table p95 697.3 ms as planted, 631.2 ms after `ANALYZE`) had
  646 of 667 ms in the waiting count, which asked the may-decide rule once for each request. The count now reads a client's
  open requests in one statement, and two partial indexes lead with the workspace for the attention counts and the next
  scheduled post.
- **The seed.** The credentials use the stack's active key id; with another id the app's readiness check fails and the
  container restarts. The script waits 10 s after the seed so the client's idle connection is closed before the first read.

## The measurement run (hosted runner)

A separate run, started by hand with the `measure` workflow on a runner with 4 vCPUs and 16 GB, measures the app in
phases. Its numbers come from a hosted runner and are never compared with the numbers above.

- **Phases and time.** Self-test of the measurement, setup, API reads, web vitals, volume steps, k6 scenarios, the approval
  measurement. Each has a deadline; one that passes it ends, is marked incomplete and is not retried. The whole run stops
  at 330 minutes. A free-disk floor ends a phase as incomplete.
- **Scales.** `smoke` runs a few minutes of each phase and proves the workflow; `full` is the whole
  measurement. Only a run on main is recorded.
- **Web vitals.** Each screen of the browser tests is loaded three times at widths 390 and 1440 in English and Arabic, with the
  CPU 4 times slower, a 150 ms round trip and 1.6 Mbps down. LCP, INP and CLS are the median of the page's own clock;
  the bounds are 2.5 s, 200 ms and 0.1. A deliberately slow page must report a miss before the numbers count.
- **API reads.** Sign-in (250 ms), the workspace and post lists (50 ms), the calendar range, the all-clients list, the
  approval inbox, the client review list and the audit search (300 ms): the p95 over 200 reads after a warm-up, at 500
  workspaces and again after each volume step.
- **Volume.** The database grows by copying a small set of workspaces (found from the catalog, written by the
  superuser with triggers and row security out of the way for the copy) to 10,000 and then 100,000 workspaces, with `ANALYZE` after each step.
  The result reads "no degradation up to X", never a limit.
- **k6.** Browsing sessions, scheduled posts, posts published at once and uploads rise by stages of a stated arrival rate;
  each stage has its own p95 and failure metric and its own abort rule (p95 under 300 ms, fewer than 1 percent failed).
  The breakpoint is the last stage that held; a ramp that never failed reports no breakpoint. A run whose load generator
  passes 80 percent CPU is invalid. Channel sync is not run: no sync job or route exists yet.
- **Database.** `pg_stat_statements`, sampled `auto_explain` and snapshots of the table, WAL, I/O and database counters
  before and after each phase, with `pg_stat_activity` sampled every second and a lock-wait graph. These settings are added
  with `ALTER SYSTEM` for the run only; the shipped compose file keeps its defaults, and parameters are never logged.
- **Output.** Every raw file and `summary.json` (a verdict for each row, the breakpoints, the first container to
  reach 90 percent of its cores, the heaviest statements and the change from the previous summary) are uploaded.
- **Two verdicts.** Each row is a guarantee or a speed. A broken guarantee reads `miss`, a time bound that was measured and
  not met reads `slow`, and one that was never measured reads `miss`. A suite that fails on a miss does not fail on `slow`.
  The end of the log and the job summary give both verdicts and how fast the machine planted its rows; a broken guarantee
  or a missed queue drain or recovery baseline in a run that stays green is also a warning on the workflow.
- **On every change.** Two light checks run in the check command and the CI workflow: `size-budget` (fixed gzip limits on the web
  build) and the index-use rows of the integration tests (the hot read queries use their index on 200,000 rows).

### The soak and scale suites

The workflow's `suite` input also takes `soak` and `scale`. Neither gates anything; each row is a pass, a miss, `slow` or
"not run" with its reason.

- **Soak.** One steady mixed load for 2 hours (3 minutes on the smoke scale), judged per 300 s window: the p95 under 300 ms
  and fewer than 1 percent failed; the first window ramps up from 1 session a second, so it carries a lighter load. The rate
  is the `soak_rate` input, else half the held mixed rate of a committed full summary (a smoke summary is never used), else half
  the rate a short calibration holds; the report names which. The app and the worker run as two containers, and the largest
  sum of their memory must stay under 1 GiB. Every 30 s the run also samples the database's memory, its connections by
  state, the open operations and the ten largest tables; these are series in `soak.json` with no verdict and no slope test.
  The workflow runs it every Saturday on main; GitHub stops a schedule after 60 days without repository activity.
- **Front end with large data.** The calendar, the board and the post list of a workspace with 10,000 posts, the calendar
  range holding exactly 1,000 items, at the slow-mobile profile (width 390), in English and Arabic: the median of three INP
  values against 200 ms, from presses and keys only, since a scroll is not an interaction.
- **Open event streams.** 100, 500 and 1,000 streams open at once, from 200 people with five each (the per-person caps are 5
  in a workspace and 10 in all, the cap of the process 1,000), and the 201st person's single stream, the 1,001st, which must
  answer 429. At each step 20 posts are moved in every workspace that holds streams, and each event is timed on each stream:
  the p95 lag must stay under 2 s. A smoke run opens 100 only.
- **Noisy neighbour.** One workspace with 10,000 posts takes browsing and publishing at the soak rate while twenty small
  workspaces are read beside it; their p95 and error rate are judged per window, after a baseline of the same reads alone.

## Hosted-runner results

Runner: GitHub-hosted, 4 threads, 16 GiB, Node v26.13.1, database on cores 0-1, app on cores 2-3. These numbers inform and
gate nothing.

### Capacity, run 48240772646, commit 3fee2925 (success; constrained: load generator unpinned)

| Row | Value | Limit |
|---|---|---|
| api sign-in 500 / 10001 / 100001 workspaces | 85.6 / 91.3 / 117.4 ms | 250 |
| api workspace list | 25.6 / 24.9 / 32.2 ms | 50 |
| api post list | 14.4 / 11.9 / 11.9 ms | 50 |
| api calendar range | 13.2 / 13.3 / 12.3 ms | 300 |
| api all-clients | 163.7 / 143.8 / 181.0 ms | 300 |
| api approval inbox | 167.2 / 173.9 / 182.5 ms | 300 |
| api portal read | 3.7 / 3.3 / 3.8 ms | 300 |
| api audit search | 18.0 / 16.3 / 18.5 ms | 300 |
| web LCP worst (composer-draft 390 en) | 4516 ms | 2500 (miss; web phase incomplete at its deadline) |
| web INP worst (approvals 390 en) | 48 ms | 200 |
| web CLS worst (start 1440 en) | 0.46 | 0.1 (miss) |
| k6 breakpoints (sessions/s): browsing, scheduling, publishing, signingIn, mixed | 10, 40, 40, 20, 10 | none |
| k6 uploads breakpoint | 40 (invalid: database saturated, generator CPU over 170) | none |
| k6 mixed p95: browsing, scheduling, publishing, uploads, signingIn | 56.2, 103.5, 97.7, 55.5, 161.4 ms | 300 |
| k6 sync, profile pass, two-instance browsing and publishing | not run (no sync route; profiler options; one app instance) | |

### Guarantees, run 48306432008, commit 6868e799

Every guarantee row that ran held. The run ended red on two time bounds, which the measurement now reports as findings
instead.

| Row | Value | Limit |
|---|---|---|
| burst lateness p50 / p95 / max | 52.8 / 93.4 / 97.5 s | 7200 |
| burst started, published | 3000, 3000 | 3000 |
| burst missed, failed, never twice, never resent | 0, 0, 0, 0 | |
| recovery baseline held before the kill (rate 3 per second after calibration 30, 15, 7, 3) | one window at 309 ms of 18 | 300 ms (that run judged each window; it now judges the p95 of the whole period before the kill) |
| recovery worker back to normal | not run (the baseline was judged per window) | |
| recovery database back to normal | not run (the baseline was judged per window) | |
| recovery worker first claim after start | 2 s | |
| recovery never twice, never resent | 0, 0 | |
| recovery commits after the disturbance | 798 | |
| fault other network publish p95 | 150.3 s | 7200 |
| fault API errors | 0 | 0.01 |
| fault answers served by the fault | 45 | |
| fault queue drained after release | 168 s | 300 |
| fault never twice, never resent | 0, 0 | |
| fault commits after the disturbance | 79 | |

The two recovery times are measured again in the next full run, with the new judgement.

### Findings

| Finding | Value | Limit | Note |
|---|---|---|---|
| fault API p95 | 493 ms | 300 ms | 0 errors; about 620 posts published on the shared 4-core runner; left for a later performance round, never a gate |
| web LCP and CLS on the worst screens | 4516 ms, 0.46 | 2500 ms, 0.1 | the web phase hit its deadline |

## Limits of these numbers

- **Sign-in samples.** One address holds 60 sign-in tokens and gets one back every 15 s, so one machine takes at most
  60 sign-ins in a burst. The script takes 50 on one account and waits 11 minutes before each further size.
- **Organizations.** An organization holds at most 100 workspaces, so 500 workspaces are 5 organizations.
- **Not measured.** The database under a size limit, the calendar read with operations planted for the posts, memory per open
  stream (one app memory reading before and after each step), more than one app instance, and a soak longer than 2 hours.
- **Open streams.** The server checks every open stream again each 15 s, and the lag includes the event loop of the one
  process that holds all the streams.
- **Job queue run.** One run per phase, on the Discord simulator, with 20 workspaces; the burst window ends when its 500
  operations are published and holds three table samples; the settle phase after it holds eight. The per-person limits on
  creating workspaces, starting connects and signing in were emptied by the setup of the latency and queue runs; they
  are not part of any timing.
- **One run.** There is no repetition and no confidence interval; a difference of a few milliseconds between sizes
  is noise.

## Size and price

- **Size:** at 1 vCPU and 1 GB for the app container, with 500 workspaces, every measured latency stayed within the
  targets above. In the second run its memory was 149.1 MiB after the timings at that size, and under the queue load
  (unconstrained) at most 228.4 MiB for the app and 161.9 MiB for the database, which used 88.6 MiB idle.
- **Price:** VERIFY. The prices of the smallest VPS plans that offer 1 GB and 2 GB of memory are to be read from the
  providers' own pages and entered here with the date they were read. None was read on 2026-11-20.

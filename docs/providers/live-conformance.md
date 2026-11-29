# Live conformance run

The script runs the same scenarios against a provider's simulator or against a real test account and writes the answers
as a recording that the simulator contract compares against. Build first (`pnpm build`), then run from the repository
root.

```
node scripts/live-conformance.mjs <provider> --mode simulator --out <recording file>
node scripts/live-conformance.mjs <provider> --mode live --credentials <file> --state <file> --phase 1 \
  --written-yes <text> [--public-yes <text>] [--visibility private|public]
node scripts/live-conformance.mjs <provider> --mode live --credentials <file> --state <file> --phase 2 \
  --written-yes <text> [--public-yes <text>] --out <recording file>
```

`<provider>` is `mastodon`, `telegram`, `discord` or `bluesky`. Nothing is read from the environment: the mode, the files
and both yes arguments are command-line arguments.

## Arguments

| Argument | Meaning |
|---|---|
| `--mode` | `simulator` runs against the provider's simulator and needs no account. `live` calls the real service. |
| `--credentials` | A JSON file of strings, stored outside the repository. The script refuses a path inside it. |
| `--state` | A file outside the repository that carries ids and answers from phase 1 to phase 2. It is as sensitive as the credentials file; delete it after phase 2. |
| `--phase` | `1` writes, reads back and deletes. `2` runs the steps that need a wait and writes the recording. |
| `--written-yes` | Required for every live run. Any non-empty text; it records that the run was approved in writing. |
| `--public-yes` | Required for a public write, and for a provider that has no private mode. |
| `--visibility` | `private` (default) or `public`. |
| `--out` | The recording file to write. Written only after every credential and identifier is removed. |

## Credentials file fields

| Provider | Fields |
|---|---|
| `mastodon` | `instanceHost`, `accessToken` |
| `telegram` | `botToken`, `chatId` (a private chat or channel) |
| `discord` | `webhookUrl` (a private channel) |
| `bluesky` | `accessToken`, `dpopKey` (the key as JSON), `did`, `pdsHost` (a public https address) |

## What a run does

- Prints the plan first: the steps, what the run verifies itself and what it takes from the arguments.
- Mastodon sends the visibility parameter as private. Telegram reads `getChat` before the first write and stops when the
  chat has a public username. The Discord channel and the account of each provider are taken as stated.
- Every delete step waits until `seen` is typed at the prompt, after the post has been looked at on the account.
- Phase 2 runs after the waits: the Telegram delete of a post more than 48 hours old, and the Mastodon repeat of an
  idempotency key after 61 minutes.
- In live mode every request goes through the production egress client under the provider's host list; a host that is
  not listed is refused.

## Recordings

A recording file names its `origin`: `live` for answers from a real service, `simulator` for answers from the
simulator. A simulator recording never counts as a live run. Recordings sit in
`packages/providers/<provider>/test/contract/recorded/`; the contract test compares the simulator's answers with every
recording there in order, by method and path template, and fails on a different status, a renamed or retyped field or
another error code. When a live answer differs from the simulator, change the simulator first, then record again.

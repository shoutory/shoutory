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
node scripts/live-conformance.mjs <provider> --mode live --credentials <file> --state <new file> --only <id,id> \
  --written-yes <text> [--public-yes <text>] --out <recording file>
```

`<provider>` is `mastodon`, `telegram`, `discord` or `bluesky`. Nothing is read from the environment: the mode, the files
and both yes arguments are command-line arguments.

## Arguments

| Argument | Meaning |
|---|---|
| `--mode` | `simulator` runs against the provider's simulator and needs no account. `live` calls the real service. |
| `--credentials` | A JSON file of strings, stored outside the repository. The script refuses a path inside it. |
| `--state` | A file outside the repository that carries ids and answers, from phase 1 to phase 2 among others. It is as sensitive as the credentials file; delete it after the last run that needs it. Phase 1 and `--only` refuse a file that exists, so give each a new one. |
| `--phase` | `1` writes, reads back and deletes. `2` runs the steps that need a wait and writes the recording. Not used with `--only`. |
| `--only` | Plays the named steps alone, in the order they are declared, and writes the recording at the end. An unknown id stops before any request. Works with `--mode simulator` too. |
| `--written-yes` | Required for every live run. Any non-empty text; it records that the run was approved in writing. |
| `--public-yes` | Required for a public write, and for a provider that has no private mode. |
| `--visibility` | `private` (default) or `public`. |
| `--out` | The recording file to write. A live run names a new one; it is written only once it passes the rule under "Recordings". |

A live run is refused before its first request when the folder of `--state` or `--out` does not exist or the file
cannot be written, when `--out` exists or is the state or credentials file, and, for phase 1 and `--only`, when the
state file exists. A credentials or state file that is not valid JSON, a state file of another shape and a credential
value with a line break or another control character end the run without quoting them.

## Credentials file fields

On Windows a file takes the permissions of its folder, so keep the credentials and state files in your own profile
folder.

| Provider | Fields |
|---|---|
| `mastodon` | `instanceHost`, `accessToken` |
| `telegram` | `botToken`, `chatId` (a private chat or channel) |
| `discord` | `webhookUrl` (a private channel) |
| `bluesky` | `accessToken`, `dpopKey` (the key as JSON), `did`, `pdsHost` (a public https address) |

### Making the Bluesky file

The script below writes it after you sign in to the test account in your browser. Build first, then run from the
repository root:

```
node scripts/live-bluesky-sign-in.mjs --handle <handle> --credentials <file outside the repository>
```

It prints an address. Open it on the same machine, sign in and approve. The browser returns to a listener on
`127.0.0.1`, which waits 5 minutes. The script signs in as the localhost development client of the atproto OAuth
specification (https://atproto.com/specs/oauth, "Localhost Client Development"), with the scope the app asks for, so
there is nothing to register. It writes the file only when the token is for the handle's account, replaces an existing
file only when that is a Bluesky credentials file, and prints no token, code or key.

The access token is short-lived (the specification asks for less than 30 minutes, and some servers give less) and the
live run does not renew it. The script prints how many minutes it lives; run the steps that write, look at the posts and
delete them within that time. When it has run out, sign in again.

## What a run does

- Prints the plan first: the steps, what the run verifies itself and what it takes from the arguments.
- Mastodon sends the visibility parameter as private. Telegram reads `getChat` before the first write and stops when the
  chat has a public username or is linked to another chat, where its posts would be forwarded. The Discord channel and
  the account of each provider are taken as stated.
- A send whose answer is lost stops the run, because a post nobody has the id of may be on the account; so does a send
  that never left. A refused send is recorded as its answer, and the script says which post will be missing, except
  where the refusal is what the step is after.
- A delete the provider refuses is recorded as its answer, and the script names the post that is still there, the
  second delete of `delete-again` included. A full run goes on. An `--only` run stops at a step that clears several posts.
- A refused or lost edit is reported, and the run goes on.
- If the network accepts the send with the refused credential, the script says so and keeps the post's id with those
  to delete: a stop prints it, and `delete-probes` deletes it.
- Discord's `file-count` and `request-size` steps are refused by the adapter's own check of the files, so nothing is
  sent for them.
- A run that stops prints the ids of the posts that may still exist, for deleting by hand.
- Every delete step waits until `seen` is typed at the prompt, after the post has been looked at on the account.
- Phase 2 runs after the waits: the Telegram delete of a post more than 48 hours old, and the Mastodon repeat of an
  idempotency key after 61 minutes.
- In live mode every request goes through the production egress client under the provider's host list; a host that is
  not listed is refused.

## Probes

A probe is a step that only `--only` plays; it is never part of a full run. It needs the same yes arguments and the
same check before the first write as phase 1. Telegram has these:

| Id | What it sends | What to look at |
|---|---|---|
| `photo-jpeg`, `photo-png`, `photo-webp` | A still picture of each type, as a photo | It arrives as a photo |
| `photo-webp-moving` | A moving WebP, as a photo | Whether it moves, stands still or is missing |
| `send-gif`, `send-video` | A GIF as an animation; a video | It plays |
| `send-album` | A photo and a video in one album | The two arrive together |
| `caption-edit` | A photo, then an edit of its caption | The caption says it was edited |
| `mention-unknown` | A mention of a name longer than any username can be | Whether it is a link or plain text |
| `delete-probes` | Deletes every post of the run | Asks for `seen` first, so name it with the others |

Without `delete-probes` the posts stay, and the script prints their ids. A send that Telegram refuses is reported with
the probe's name and the reason, so that you know what will be missing, and the run goes on.

A stopped `--only` run writes no recording. Delete the posts whose ids it printed, then run it again with a new
`--state` file.

## Recordings

A recording file names its `origin`: `live` for answers from a real service, `simulator` for answers from the
simulator. A simulator recording never counts as a live run. Recordings sit in
`packages/providers/<provider>/test/contract/recorded/`; the contract test compares the simulator's answers with every
recording there in order, by method and path template, and fails on a different status, a renamed or retyped field or
another error code. A recording made with `--only` lists its steps under `scenarios` and is compared with those alone.
When a live answer differs from the simulator, change the simulator first, then record again.

A live recording is published, so it keeps only what is named: field names, value types, booleans, nulls and list
lengths; type, mime and membership words; visibility, parse mode and version; sizes, durations, error codes, the limits
a server states and the retry and rate-limit headers; and the error texts of a refused answer. Every other string is a
placeholder and every other number is zero, and the bot or webhook id is taken out of the path. A query string keeps
its parameter names, and only the values of `wait`, `delete_media` and `collection`. A point in time that is kept, in a
header or an error text, becomes one fixed value of the same shape, so a recording does not say when it was made. The
loader refuses a `live` file that holds more, or another time. A key is kept when it is a field name (a letter, then letters, digits or `_`), `$type`, `$link`,
`$bytes`, `_errors`, `@1x`, `@2x` or one to three digits; any other key is written as `[redacted]`, one for all such
keys of an object. A person reads a new recording before committing it, its error texts above all.

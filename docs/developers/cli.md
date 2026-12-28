# The command line

`shoutory-cli` (package `@shoutory/cli`, Apache-2.0) drives one Shoutory server from a terminal or from an AI
agent. The server's own admin command in the image is `shoutory`; they are two different programs.

It needs Node.js 26.1 or later. The package is not on npm yet; from a checkout:

```
pnpm install
pnpm exec tsc -b packages/cli
node packages/cli/dist/main.js --help
```

## Signing in

```
shoutory-cli login --server https://social.example.com
```

It prints a code and an address on your own server, opens the address, and waits while you approve in the browser.
The server must be `https`; plain `http` is accepted only for `localhost`, `127.0.0.1` and `[::1]`.

What you approve is one grant per person and workspace for the app "Shoutory CLI", on every machine together:

- a new approval replaces what earlier command line logins may do in that workspace, so a login without
  `--allow-delete` takes the right to delete from the other machines too;
- Revoke under Account > Connected apps ends the command line on every machine;
- `shoutory-cli logout` ends only the sign-in of the machine it runs on.

Deleting posts is not asked for unless you add `--allow-delete`. Only an Owner or Admin can approve that: if you are
neither, run the login command again without `--allow-delete`.

### Without a browser

`login --key` reads an API key from standard input, for CI and other machines with no one at them:

```
printf '%s' "$SHOUTORY_KEY" | shoutory-cli login --server https://social.example.com --key
```

A key is never taken from the command line, where it would stay in the shell history. `logout` removes the stored
copy; the key stays live until you revoke it.

### A key from the environment

For a CI job, set `SHOUTORY_API_KEY` and name the server with `SHOUTORY_SERVER` or `--server`; no login is needed
and nothing is stored. The key in the environment wins over a stored sign-in, and each command says so on standard
error. It goes only to the server named beside it, and a stored sign-in only to its own server. `whoami` says which
one is in use; `logout` removes the stored sign-in and says that the variable is still set. Programs the command
line starts are not given the key.

### Where the sign-in is stored

One file, `credentials.json`, in `$XDG_CONFIG_HOME/shoutory` or `~/.config/shoutory`, on Windows in
`%APPDATA%\shoutory`. Only your own user can read it: mode 0600 in a 0700 folder, on Windows an access list with
your account alone. If it cannot be locked down, sign-in fails; a browser sign-in is then revoked, while an API key
stays live until you revoke it. `whoami` names the file.

The access token is renewed by itself. A refresh token is sent once: if the answer is lost, the local copy stays,
marked as used, and you sign in again; if the server refuses the token, the copy is removed.

## Commands

`shoutory-cli --help` lists them. Each is described, with what it is not for, in the
[command reference](https://github.com/shoutory/shoutory/blob/main/packages/cli/skills/shoutory/references/commands.md) that also ships as the agent skill.

- Text is the default. `--json` writes one JSON document to standard output; progress and errors go to standard
  error.
- `--workspace <id>` is needed only when the sign-in reaches more than one workspace.
- A write that meets a rate limit or a lost connection is tried again with the same `Idempotency-Key`, so it is not
  done twice.

| Exit | Meaning |
|---|---|
| 0 | done |
| 1 | another failure |
| 2 | wrong usage |
| 3 | not signed in |
| 4 | refused |
| 5 | not found |
| 6 | not valid, or a conflict |
| 7 | too many requests |

A refusal is printed with its code, its reason, what to do about it and, where one mends it, the address of the page.

## Checking and drafting from a file

`posts validate` takes what `posts create` takes and saves nothing: it exits 0 when every channel accepts the draft
and 6 when one does not, saying why. Both take `--file <path>` with the request body of the public API
(`{"draft": {"variants": [...]}}`, at most 4 MiB) instead of `--channel`, `--text` and `--media`.

## Importing a file from the web

`media import https://...` has the server fetch the file into the media library and waits until it is ready. The
address must be public: the server refuses private and local ones.

## Publishing now

`posts publish` shows what goes out on each channel (language, text, thread replies, first comment, the channel's
settings, and the files with their alternative text), asks you to type the post's id (with no terminal it needs `--yes`) and publishes the version it showed. It answers that
the post is queued or waits for approval; `posts status` says when it is out.
An agent may publish now only where an Owner or Admin has allowed it, under workspace Settings > Agents.

`posts unschedule` takes a scheduled post off the schedule, also in the minutes before its time while nothing has
left yet. Channels that are drafts or already published are left as they are. `posts status` names a change or a removal
that failed or missed its time as `edit` or `delete`: the post is still on the network.

`--help` after a command prints its usage.

## Editing

`posts edit <id> --text "..."` or `--media <id>` changes every channel of the version the command has just read.
A published post takes a new text, and the settings a network's edit sends. A change of files, parts, type or link
card is refused with `not_editable_after_publish`: duplicate the post instead. To change more, take `posts status <id> --json`, edit its `variants` and pass the file with `--file` and
`--if-version <current_version_id>`. The answer says what happened:

- not published yet: saved, and nothing is sent; a scheduled post keeps the old text until you schedule it again;
- published somewhere: the networks are being changed, on the channels that can be edited, or the change waits for
  approval. While another change waits, withdraw it in the web app or have it decided, then try again.

## Deleting posts

`posts delete` asks you to type the post's id; with no terminal it needs `--yes`. A sign-in may delete only when
both hold:

1. it was made with `login --allow-delete`, approved by an Owner or Admin;
2. an Owner or Admin has allowed it to delete, under workspace Settings > Agents.

Deleting a published post also asks the networks to remove it.

An agent's default policy is three posts a day, drafts and scheduling only. See
[limits and approval](https://github.com/shoutory/shoutory/blob/main/packages/cli/skills/shoutory/references/approval.md).

## Adding the server to an AI client

```
shoutory-cli mcp connect (--client <name> | --all) [--server <url>] [--dry-run] [--remove] [--force]
```

It writes one entry, `shoutory`, with the address `<server>/mcp`. No key or token is written; the client signs in
itself on first use. `--server` is needed only when you are not signed in.

| `--client` | File |
|---|---|
| `claude-code` | `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json` |
| `cursor` | `~/.cursor/mcp.json` |
| `codex` | `$CODEX_HOME/config.toml`, else `~/.codex/config.toml` |
| `gemini` | `.gemini/settings.json` under `GEMINI_CLI_HOME`, else under your home folder |
| `devin` (or `windsurf`) | `.config/devin/mcp_config.json`, on Windows `%APPDATA%\devin\mcp_config.json` |
| `cline` | `.cline/data/settings/cline_mcp_settings.json`; with a `CLINE_` path variable set, the steps are printed |
| `zed` | `.config/zed/settings.json` (`XDG_CONFIG_HOME` on Linux), on Windows `%APPDATA%\Zed\settings.json` |
| `claude-desktop` | none: the command prints the steps to add it in the app |

- `--all` writes each tool it finds, by what that tool itself leaves behind, under the same variables as its file:
  Claude Code `~/.claude.json` or `~/.claude`; Cursor `~/.cursor`; Codex `~/.codex`; Gemini CLI its `settings.json`,
  since other programs use `.gemini` too; Devin, Cline and Zed their config folder. Nothing found is not an error. A
  tool that fails does not stop the others, and the exit code is then not 0.
- A file that does not parse, or that names the server list or our entry twice, is left as it is. Everything else in
  it is kept, comments and trailing commas included; a comment on the same line as what was the last server ends up
  after our entry. An edit that would change anything but our entry is refused.
- A `shoutory` entry that differs is replaced only with `--force`.
- The file as it was is kept beside it as `<file>.shoutory-backup`, readable by the same people as the original,
  on Windows by you alone. It holds whatever secrets the client keeps there. On Windows the rewritten file takes
  the access list of its folder.
- `--dry-run` prints only the entry it would write.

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
The server must be `https`; plain `http` is accepted only for `localhost` and `127.0.0.1`.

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
shoutory-cli mcp connect --client <name> [--server <url>] [--dry-run] [--remove] [--force]
```

It writes one entry, `shoutory`, with the address `<server>/mcp`. No key or token is written; the client signs in
itself on first use. `--server` is needed only when you are not signed in.

| `--client` | File |
|---|---|
| `claude-code` | `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json` |
| `cursor` | `~/.cursor/mcp.json` |
| `codex` | `$CODEX_HOME/config.toml`, else `~/.codex/config.toml` |
| `gemini` | `.gemini/settings.json` under `GEMINI_CLI_HOME`, else under your home folder |
| `claude-desktop` | none: the command prints the steps to add it in the app |

- A file that does not parse is left as it is. Everything else in it is kept, TOML comments included.
- A `shoutory` entry that differs is replaced only with `--force`.
- The file as it was is kept beside it as `<file>.shoutory-backup`, readable by the same people as the original,
  on Windows by you alone. It holds whatever secrets the client keeps there. On Windows the rewritten file takes
  the access list of its folder.
- `--dry-run` prints only the entry it would write.

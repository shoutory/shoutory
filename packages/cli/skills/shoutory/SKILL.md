---
name: shoutory
description: Draft, schedule, publish and check social media posts on a Shoutory server from the terminal with shoutory-cli. Use when asked to write, schedule, publish, list, check, resume or delete posts, upload media, or connect a channel in Shoutory. Not for reading analytics or replying to comments.
license: Apache-2.0
---

# Shoutory from the terminal

`shoutory-cli` works with one Shoutory server, as the person who signed it in. Add `--json` to any command to get
one JSON document on standard output; errors go to standard error.

## Before the first command

1. `shoutory-cli whoami --json` shows who is signed in and which workspaces are reached.
2. If nobody is signed in (exit code 3), ask the person to run `shoutory-cli login --server <url>` and to approve
   the code in their browser. Do not ask them for a password, a code or a key.
3. With more than one workspace, ask which one, and pass `--workspace <id>`.

## A usual run

1. `shoutory-cli channels list --json` gives the channel ids.
2. `shoutory-cli media upload <file> --json` gives a media id, if the post has a picture or a video.
3. `shoutory-cli posts create --channel <id> --text "..." --json` makes a draft.
4. Show the person the text and the time, then `shoutory-cli posts schedule <post-id> --at 2027-01-15T09:30`.
5. `shoutory-cli posts status <post-id> --json` tells what became of it.

Every command, with what it is not for: [references/commands.md](references/commands.md).

## When a change may have gone through

If a command says "It may have gone through", do not run it again yet: look with `shoutory-cli posts list`, or for
an upload in the media library, before trying again. Repeating it could make a second post.

## Limits and approval

- By default an agent may make drafts and schedule posts, 3 posts a day. It may not delete or publish at once.
- Publish only when the person asks for it now; a queued post is not yet published.
- A new approval replaces what earlier command line logins may do in that workspace: a login without
  `--allow-delete` takes the right to delete from the other machines too. Only an Owner or Admin can approve
  `--allow-delete`; anyone else runs the login command again without it.
- A post over the cap, or one an approval rule covers, waits for a person. Report that it waits; do not try another
  way round it. You cannot approve anything.

The rules in full: [references/approval.md](references/approval.md).

## Exit codes

0 done, 1 other failure, 2 wrong usage, 3 not signed in, 4 refused, 5 not found, 6 not valid or a conflict,
7 too many requests.

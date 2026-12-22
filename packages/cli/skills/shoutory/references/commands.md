# Commands

Every command takes `--json`. `--workspace <id>` is needed only when the sign-in reaches more than one workspace.

## login

```
shoutory-cli login --server <url> [--key] [--allow-delete]
```

Signs in: it prints a code and an address, and the person approves in their browser. `--key` reads an API key from
standard input instead, for machines with no browser. `--allow-delete` also asks for the right to delete posts.

Not for: running without the person. Never put a key on the command line.

## logout

```
shoutory-cli logout
```

Ends this computer's sign-in and removes the stored copy. A stored API key stays live until it is revoked.

Not for: ending other computers' sign-ins; that is done under Account > Connected apps.

## whoami

```
shoutory-cli whoami
```

Shows who is signed in, the server, the workspaces and their scopes, and where the sign-in is stored.

Not for: listing the channels of a workspace.

## channels list

```
shoutory-cli channels list [--workspace <id>]
```

Lists the workspace's channels with their ids and states, disconnected and disabled ones too.

Not for: connecting or reconnecting a channel.

## channels connect

```
shoutory-cli channels connect [--workspace <id>]
```

Opens the channels page in the browser and waits up to 10 minutes for a channel to appear.

Not for: connecting without the person; they sign in to the network themselves.

## posts create

```
shoutory-cli posts create --channel <id>... [--text <text>] [--media <id>...] [--workspace <id>]
```

Makes a draft for one or more channels, with the same text. Media is one video, or one or more images.

Not for: publishing or scheduling; a draft stays a draft until it is scheduled.

## posts schedule

```
shoutory-cli posts schedule <post-id> --at <local time> [--tz <zone>] [--fold earlier|later] [--require-approval] [--workspace <id>]
```

Schedules a draft. `--at` is a local time such as `2027-01-15T09:30`, in `--tz` or else the workspace's zone.
`--fold` picks one of the two hours when the clock goes back. `--require-approval` holds the post for a person.

Not for: publishing at once, or changing the text of a post.

## posts list

```
shoutory-cli posts list [--status <state>] [--limit <n>] [--cursor <c>] [--workspace <id>]
```

Lists posts, most recently changed first; the answer names the cursor of the next page.

Not for: the details of one post's channels; use `posts status`.

## posts status

```
shoutory-cli posts status <post-id> [--workspace <id>]
```

Shows the state of a post on each of its channels, how each send ended, and due and published times.

Not for: views, likes or other analytics.

## posts delete

```
shoutory-cli posts delete <post-id> [--yes] [--workspace <id>]
```

Deletes a post after the person types its id. A published post is also removed from the networks. Off by default:
see [approval.md](approval.md).

Not for: cleaning up without being asked. Add `--yes` only when the person asked for this post to be deleted.

## posts resume

```
shoutory-cli posts resume <post-id> --channel <id> [--workspace <id>]
```

Goes on with a thread that stopped part way; parts already published are not sent again.

Not for: retrying a post that was refused, or one that has not started.

## media upload

```
shoutory-cli media upload <file> [--workspace <id>]
```

Uploads a jpg, jpeg, png, gif, webp, mp4, mov or webm file and waits until it is ready. An image is at most 64 MiB,
a video at most 5 GiB.

Not for: attaching the file to a post; give the id it prints to `posts create --media`.

## mcp connect

```
shoutory-cli mcp connect --client <name> [--server <url>] [--remove] [--dry-run] [--force]
```

Adds the server's MCP address to the settings of `claude-code`, `cursor`, `codex` or `gemini`, and prints the steps
for `claude-desktop`.

Not for: signing that client in; it asks the person itself on first use.

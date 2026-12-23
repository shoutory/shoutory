# Post a release to Shoutory

A GitHub Action that makes a post from a published release on your own Shoutory server. One file, no dependencies.

```yaml
on:
  release:
    types: [published]

permissions: {}

jobs:
  post:
    runs-on: ubuntu-latest
    steps:
      # Pin to the full commit SHA of the version you reviewed.
      - uses: shoutory/shoutory/integrations/github-action@<commit-sha>
        with:
          server: https://social.example.com
          api-key: ${{ secrets.SHOUTORY_API_KEY }}
          workspace-id: ${{ vars.SHOUTORY_WORKSPACE_ID }}
          channel-id: ${{ vars.SHOUTORY_CHANNEL_ID }}
```

## The key

Make a scoped API key with `posts:create`, and `posts:schedule` if you schedule or publish. Store it as a secret.

A new API key for an agent is limited: it may create drafts and schedule them, a few posts a day. `mode: publish`
needs a key that is allowed to publish at once.

## The ids

The workspace id is on the start page of the developer settings. `shoutory-cli channels list` and
`GET /api/v1/workspaces/{workspace_id}/channels` give each channel's id.

## Inputs

| Input                                             | Default        | Meaning                                                                   |
| ------------------------------------------------- | -------------- | ------------------------------------------------------------------------- |
| `server`, `api-key`, `workspace-id`, `channel-id` |                | required                                                                  |
| `mode`                                            | `draft`        | `draft`, `schedule` or `publish`                                          |
| `schedule-at`                                     |                | with `schedule` only, such as `2027-01-05T09:00:00Z`; seconds are dropped |
| `text`                                            | `{name} {url}` | `{name}` and `{url}` are the release's                                    |
| `include-body`                                    | `false`        | adds the release's notes                                                  |
| `repeat-key`                                      |                | change it to make a second post for the same release                      |

Nothing is cut to fit. In `draft` mode a post that is too long for its channel is kept as a draft, and it is refused
only when it is scheduled or published.

The output `post-id` is the post that was made. With `schedule` or `publish`, the output `outcome` is `scheduled`,
or `needs_approval` when the post waits for somebody to approve it. The run succeeds either way.

## Running it again

A re-run for the same release finds the post it made, for as long as the server remembers it (24 hours). So
`schedule` and `publish` are refused for a release published more than 23 hours ago; `draft` is not.
When the draft was made and the next step failed, the run says that the draft exists, and a re-run finishes it.
This holds for the same API key only: a re-run after you change the key posts again.

## Release text

The release's name and notes are read from the event file and sent as text. They are never printed, and never passed
to a shell. Do not put them into `run:` steps of your own with `${{ }}`.

## Licence

MIT, see `LICENSE`. The rest of the Shoutory repository is AGPL-3.0.

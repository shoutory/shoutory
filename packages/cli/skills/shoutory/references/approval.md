# Limits and approval

## What an agent may do at first

A first sign-in, or a new API key, gets a policy of 3 posts a day, and may make drafts and schedule posts.
Signing in again keeps the policy that is there. An Owner or Admin changes the cap, the kinds of action and the
mode under workspace Settings > Agents.

## When a post waits for a person

- It is over the daily cap, counted on the day it is due, in the workspace's time zone.
- The agent's policy is set to supervised.
- The workspace's approval rules cover it, for example for a person who needs approval.
- `--require-approval` was given to `posts schedule`.

The command says that the post waits for approval. Tell the person; do not schedule a copy, move it to another day
or use another sign-in to get round the rule. The command line cannot approve.

## Publishing at once

`posts publish` is refused unless an Owner or Admin has allowed this sign-in to publish now, under workspace
Settings > Agents. A post the approval rules cover waits there instead, and the command says it is not published.

## Deleting

Deletion needs two things: the sign-in must have asked for it (`shoutory-cli login --server <url>
--allow-delete`, approved by an Owner or Admin), and an Owner or Admin must allow deleting under workspace
Settings > Agents. Without the first the server answers 403 with no reason; without the second the reason is
`agent_kind_not_allowed`. Both exit with code 4, and the command prints the step to take.

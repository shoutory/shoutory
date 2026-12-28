# n8n-nodes-shoutory

n8n nodes for your own [Shoutory](https://github.com/shoutory/shoutory) server.

In n8n: **Settings, Community nodes, Install**, then `n8n-nodes-shoutory`.

## Sign-in

Create a **Shoutory API** credential with the server's address (`https://host`, no path), a scoped API key and the
workspace id. The key needs `posts:create`, `posts:schedule`, `posts:read` and `channels:read`. The trigger also needs
`webhooks:manage`, and the person who makes the key needs the right to manage developer settings.
The connection test checks the server and the key, not the workspace id.

A new API key for an agent is limited: it may create drafts and schedule them, a few posts a day. Publishing at once
needs a key that is allowed to.

The workspace id is on the start page of the developer settings. `shoutory-cli channels list` and
`GET /api/v1/workspaces/{workspace_id}/channels` give each channel's id.

## Nodes

**Shoutory** creates a draft, schedules a post, publishes it now, or resumes a partly published thread. A retried or
replayed execution with the same input does nothing new, for as long as the server remembers it (24 hours); set
**Repeat Key** to do it a second time. This holds for the same API key only: a repeat after you change the key posts
again.

**Shoutory Trigger** starts a workflow on the events you pick. It makes one webhook endpoint on the server, so n8n must
have a public `https` address, and a workspace takes at most 20 endpoints. Every event is checked against its
signature. The `id` of an event is the same when the server delivers it again; the node passes each id on once.
When n8n's address changes, the trigger makes a new endpoint and leaves the old one for you to delete; an endpoint that
is switched off stays off.

## Size of an answer

The nodes ask n8n to stop reading an answer of the server past 8 MiB. n8n 2.20.0 and older releases ignore that
limit.

## Licence

MIT, see `LICENSE`. The rest of the Shoutory repository is AGPL-3.0.

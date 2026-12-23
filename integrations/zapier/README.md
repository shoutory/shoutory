# The Shoutory app for Zapier

A private Zapier app for your own [Shoutory](https://github.com/shoutory/shoutory) server.

## Push it to your Zapier account

This repository does not install Zapier's toolkit. On your own machine, in a copy of this folder:

```
npm install --save-exact zapier-platform-core@19.3.0
npx zapier-platform-cli@19.3.0 login
npx zapier-platform-cli@19.3.0 register "Shoutory"
npx zapier-platform-cli@19.3.0 push --without-style
```

`--without-style` passes the check that asks every trigger for a way to list past events, which this app has not.

## Sign-in

The server's address (`https://host`, no path), a scoped API key and the workspace id. The key needs `posts:create`,
`posts:schedule`, `posts:read` and `channels:read`. The trigger also needs `webhooks:manage`, and the person who makes
the key needs the right to manage developer settings. The connection test checks the server and the key, not the
workspace id.

A new API key for an agent is limited: it may create drafts and schedule them, a few posts a day. Publish Post needs a
key that is allowed to publish at once.

The workspace id is on the start page of the developer settings. `shoutory-cli channels list` and
`GET /api/v1/workspaces/{workspace_id}/channels` give each channel's id.

## Steps

Create Draft, Schedule Post, Publish Post and Resume Thread. A retried or replayed step with the same input does
nothing new, for as long as the server remembers it (24 hours); set **Repeat key** to do it a second time. This holds
for the same API key only: a repeat after you change the key posts again.

**New Event** makes one webhook endpoint on the server for each Zap; a workspace takes at most 20. Every event is
checked against its signature. Zapier keeps no list of what it has seen, so an event the server delivers twice starts
the Zap twice; its `id` is the same both times.

## Licence

MIT, see `LICENSE`. The rest of the Shoutory repository is AGPL-3.0.

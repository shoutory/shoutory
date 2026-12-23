# The Shoutory app for Make

The parts of a Make custom app for your own [Shoutory](https://github.com/shoutory/shoutory) server.

## Put it into Make

In Make, under **Custom Apps**, create an app and paste:

| File                   | Where                                                                            |
| ---------------------- | -------------------------------------------------------------------------------- |
| `base.json`            | Base                                                                             |
| `connection.json`      | a connection: `parameters` into Parameters, `api` into Communication             |
| `webhooks/events.json` | a dedicated webhook: `communication`, `attach` and `detach`                      |
| `modules/*.json`       | one module each: `parameters` into Mappable parameters, `api` into Communication |

`modules/post-failed.json` is an instant trigger on the webhook above. After building it, check by hand that a server
that answers with a redirect is not followed, and that a forged event starts nothing.

## Sign-in

The server's address (`https://host`, no path, no slash at the end), a scoped API key and the workspace id. The key
needs `posts:create`, `posts:schedule`, `posts:read` and `channels:read`. The trigger also needs `webhooks:manage`, and
the person who makes the key needs the right to manage developer settings. The connection test checks the server and
the key, not the workspace id.

A new API key for an agent is limited: it may create drafts and schedule them, a few posts a day. Publish a Post needs
a key that is allowed to publish at once.

The workspace id is on the start page of the developer settings. `shoutory-cli channels list` and
`GET /api/v1/workspaces/{workspace_id}/channels` give each channel's id.

## What can be left behind

If the answer to attaching the webhook is lost, the server keeps an endpoint that Make does not know of: delete it on
the webhooks page of the developer settings. If you delete an endpoint on the server first, Make's detach fails, and
the webhook stays in Make's list of webhooks: remove it there.

## Modules

Create a Draft, Schedule a Post, Publish a Post, Resume a Thread, and Watch Failed Posts. A retried or replayed module
with the same input does nothing new, for as long as the server remembers it (24 hours); set **Repeat key** to do it a
second time. This holds for the same API key only: a repeat after you change the key posts again.

Make gives an app no way to check an event's signature, so the trigger believes nothing of the event: it takes the
ids, reads that post with your key, and starts from the answer. The output `id` is the failed publish's operation id,
the same when the server delivers an event twice.

It starts for a failed publish only. A failed edit or delete starts nothing and raises no error. An event whose post
no longer shows that publish as failed, because it was retried since or because the event is forged, stops with an
error in Make: that is expected.

## Licence

MIT, see `LICENSE`. The rest of the Shoutory repository is AGPL-3.0.

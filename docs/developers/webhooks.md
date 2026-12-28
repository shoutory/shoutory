# Verify a Shoutory signature

Shoutory sends each event to your https address as a `POST` with a JSON body and a
`Shoutory-Signature` header. Check the signature before you trust anything in the body.
A working receiver is in [webhook-receiver.mjs](./webhook-receiver.mjs).

## The body

```json
{
  "id": "0190a000-0000-7000-8000-000000000001",
  "type": "operation.published",
  "version": 1,
  "sequence": 41,
  "created_at": "2026-01-01T10:00:00.000Z",
  "workspace_id": "0190a000-0000-7000-8000-000000000002",
  "data": {}
}
```

- `id` names the event. A retry and a send you ask for again carry the same `id`.
- `sequence` counts up by one for each event of one endpoint. Events can arrive out of order;
  use it to put them back in order. The test event (`webhook.test`) has no `sequence`.
  After the operator of the server restores a backup, a `sequence` number may come again. Tell two
  events apart by `id`.

## Events and their data

An endpoint receives the events it lists. `data` holds ids, states and reasons only, never post
text, a token or a link. Its fields are among those below; one that does not apply to an event is
left out or is `null`. The test event (`webhook.test`) holds `endpoint_id`.

| Type | Fields of `data` |
|---|---|
| `operation.published` | `operation_id`, `kind`, `from`, `to`, `post_id`, `variant_id`, `channel_id`, `reason` |
| `operation.failed` | `operation_id`, `kind`, `from`, `to`, `post_id`, `variant_id`, `channel_id`, `reason` |
| `operation.cancelled` | `operation_id`, `kind`, `from`, `to`, `post_id`, `variant_id`, `channel_id`, `reason` |
| `operation.missed` | `operation_id`, `kind`, `from`, `to`, `post_id`, `variant_id`, `channel_id`, `reason` |
| `operation.superseded_after_unknown_outcome` | `operation_id`, `kind`, `from`, `to`, `post_id`, `variant_id`, `channel_id`, `reason` |
| `operation.needs_human` | `operation_id`, `kind`, `from`, `to`, `post_id`, `variant_id`, `channel_id`, `reason` |
| `operation.unknown_external_state` | `operation_id`, `kind`, `from`, `to`, `post_id`, `variant_id`, `channel_id`, `reason` |
| `operation.unverified` | `operation_id`, `kind`, `from`, `to`, `post_id`, `variant_id`, `channel_id`, `reason` |
| `approval.requested` | `request_id`, `post_id`, `kind`, `outcome`, `reason`, `variant_id` |
| `approval.decided` | `request_id`, `post_id`, `kind`, `outcome`, `reason`, `variant_id`, `handed_by` |
| `post.created` | `post_id`, `variant_id`, `operation_id`, `channel_id`, `state`, `reason` |
| `post.scheduled` | `post_id`, `variant_id`, `operation_id`, `channel_id`, `state`, `reason` |
| `post.partially_published` | `post_id`, `variant_id`, `operation_id`, `channel_id`, `state`, `reason` |
| `post.edit_published` | `post_id`, `variant_id`, `operation_id`, `channel_id`, `state`, `reason`, `kind`, `from`, `to` |
| `post.edit_failed` | `post_id`, `variant_id`, `operation_id`, `channel_id`, `state`, `reason`, `kind`, `from`, `to` |
| `post.deleted` | `post_id`, `variant_id`, `operation_id`, `channel_id`, `state`, `reason`, `kind`, `from`, `to` |
| `post.delete_failed` | `post_id`, `variant_id`, `operation_id`, `channel_id`, `state`, `reason`, `kind`, `from`, `to` |
| `channel.connected` | `channel_id`, `state`, `reason` |
| `channel.updated` | `channel_id`, `state`, `reason` |
| `channel.disconnected` | `channel_id`, `state`, `reason` |
| `channel.needs_reconnect` | `channel_id`, `state`, `reason` |

## The signature

```
Shoutory-Signature: t=<seconds>,v1=<hex>
```

`t` is the Unix time in seconds at which the request was signed. `v1` is the HMAC-SHA-256 of
`<t>.<body>` with your signing secret, in hex. Use the bytes of the body exactly as they
arrived: parsing and writing the JSON again changes them.

1. Read `t` and every `v1` value.
2. Refuse the request if `t` is more than 300 seconds before or after your clock.
3. Compute the HMAC and compare it with each `v1` value in constant time.
4. Accept the request if any one of them matches.

For 24 hours after you rotate a secret there are two `v1` values, one for the new secret and
one for the old, so you can change your receiver without losing events. A change of the
endpoint's address issues a new secret at once, with no overlap.

### A value to test your code against

| Part | Value |
|---|---|
| Body | `{"id":"event-1","type":"webhook.test"}` |
| Secret | `webhook-vector-secret-1` |
| Header | `t=1700000000,v1=af417be9317986afd0003661f028c12850f695d9269d2afcd77519f67da167cf` |

This timestamp is old, so test with your clock set to 1700000000.

## Answer, retries and turning off

- Answer with a `2xx` status within 10 seconds. Do slow work after you answer.
- A redirect is not followed and counts as a failure.
- A failed event is tried again 30 seconds, 2 minutes, 10 minutes, 1 hour, 6 hours and
  24 hours after its first attempt, seven attempts in all. `Retry-After` is not read.
- An answer can be lost after your server received the event. Expect the same event twice and
  handle each `id` once. Answer a copy that arrives while you still handle the first with
  something other than `2xx`, as the sample does.
- After 20 events in a row have failed every attempt, the endpoint is turned off. Turn it on
  again on the Webhooks page; only events from then on are sent.
- The delivery log keeps 30 days of attempts and can send one event again.

## Run the sample

```js
import { createServer } from "node:http";
import { receiver } from "./webhook-receiver.mjs";

const secrets = [process.env.SHOUTORY_WEBHOOK_SECRET];
const handle = async (event) => console.log(event.type, event.id);

createServer(receiver({ secrets, handle })).listen(3000);
```

Put it behind your https server. The sample remembers handled ids in memory; keep them in your
database so a restart does not handle an event twice.

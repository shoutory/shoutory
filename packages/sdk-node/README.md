# @shoutory/sdk-node

The Node client of a [Shoutory](https://github.com/shoutory/shoutory) server's public API. No dependencies, Node.js
22.12 or later.

```
npm install @shoutory/sdk-node
```

```js
import { Shoutory, ShoutoryError } from "@shoutory/sdk-node";

const client = new Shoutory({
  server: "https://social.example.com",
  apiKey: process.env.SHOUTORY_API_KEY ?? "",
});
const me = await client.getMe();
```

Every operation of the API document is a method that takes one object: `createPost({ workspace_id, body })`,
`getPost({ workspace_id, post_id })`. `upload(target, bytes)` sends a file's bytes to the address a register or
part-URL call answered. `if_match` takes the bare version number.

One attempt has 30 seconds, or the client's `timeoutMs`. `importMedia` has 90 seconds whatever the client's limit
is, because the server may take a minute to fetch the file; `timeoutMs` given with the call replaces it.

## Retries and failures

A call is tried at most three times, with the same idempotency key, and only where repeating is safe. Every failure
throws `ShoutoryError` with `status`, `code`, `message`, `nextStep`, `fixUrl`, `requestId`, `details`,
`idempotencyKey` and `outcome`. `nextStep` says in English what to do; `fixUrl` is the page that mends it, or `null`.
Both are absent when the server is of an older release.

When `outcome` is `"unknown"`, the server may have acted. Look first, or repeat the call with
`{ idempotencyKey: error.idempotencyKey }` within 24 hours.

## What an agent key may do

A new API key for an agent is limited: it may create drafts and schedule them, a few posts a day. Publishing at once
is not allowed unless the key is given that right.

## Licence

Apache-2.0, see `LICENSE`. The rest of the Shoutory repository is AGPL-3.0.

# shoutory

The Python client of a [Shoutory](https://github.com/shoutory/shoutory) server's public API. No dependencies, Python
3.11 or later.

```
pip install shoutory
```

```python
import os

from shoutory import Shoutory, ShoutoryError

client = Shoutory(server="https://social.example.com", api_key=os.environ["SHOUTORY_API_KEY"])
workspace = client.get_me()["data"]["workspaces"][0]
```

Every operation of the API document is a method with keyword arguments: `create_post(workspace_id=..., body=...)`,
`get_post(workspace_id=..., post_id=...)`. `upload(target, data)` sends a file's bytes to the address a register or
part-URL call answered. `if_match` takes the bare version number. Each call opens a new connection.

One attempt has 30 seconds, or the client's `timeout`. `import_media` has 90 seconds whatever the client's limit is,
because the server may take a minute to fetch the file; `timeout` given with the call replaces it.

## Retries and failures

A call is tried at most three times, with the same idempotency key, and only where repeating is safe. Every failure
raises `ShoutoryError` with `status`, `code`, `message`, `request_id`, `details`, `idempotency_key` and `outcome`.
A refusal also has `next_step`, what to do next, and `fix_url`, the page that does it or `None`.

When `outcome` is `"unknown"`, the server may have acted. Look first, or repeat the call with
`idempotency_key=error.idempotency_key` within 24 hours.

## What an agent key may do

A new API key for an agent is limited: it may create drafts and schedule them, a few posts a day. Publishing at once
is not allowed unless the key is given that right.

## Licence

Apache-2.0, see `LICENSE`. The rest of the Shoutory repository is AGPL-3.0.

# Connect an AI app

Shoutory has an MCP server at `/mcp` on your own address, over streamable HTTP. In the examples below the address
is `https://social.example.com/mcp`; use yours.

## Signing in

- **OAuth** is what the apps below use. The app opens your Shoutory, you choose the workspaces and what it may do,
  and you can change or revoke that later under Connected apps. Approving and rejecting posts has a box of its own,
  left empty until you tick it.
- **An API key** works where a client can send a header: `Authorization: Bearer shy_YOUR_KEY`. An Owner or Admin,
  or a role that may manage developer settings, creates keys in the workspace settings. A key has the shape
  `shy_[A-Z2-7]{16}_[A-Za-z0-9_-]{49}`, which a secret scanner can look for.

The tokens of an app that signed in with OAuth have the shapes `shyo_[A-Za-z0-9_-]{49}` (access) and
`shyr_[A-Za-z0-9_-]{49}` (refresh), for the same scanner.

The app can never do more than you can. A permission you change holds from the app's next call, with no reconnect.

The four webhook tools (`list_webhooks`, `save_webhook`, `delete_webhook`, `test_webhook`) work with an API key that
has the `webhooks:manage` scope, and not with an app connected through OAuth: no app is offered or given that right.
An app that asks for it together with other permissions gets the others, and the token answer names them; an app that
asks for nothing else is answered `invalid_scope`.

## Setup by client

| Client | What to do |
|---|---|
| Claude Code | `claude mcp add --transport http shoutory https://social.example.com/mcp`, then `/mcp` |
| Claude apps | Settings, Connectors, Add custom connector, then the address; sign in with OAuth |
| Claude Team and Enterprise | An owner adds the connector under Organization settings |
| ChatGPT | chatgpt.com/plugins, the plus button, Add custom MCP server, then the address; sign in with OAuth |
| Codex | In `~/.codex/config.toml`, under `[mcp_servers.shoutory]`, set `url = "https://social.example.com/mcp"`, then `codex mcp login shoutory` |
| VS Code Copilot | In `~/.copilot/mcp-config.json`: `{"mcpServers":{"shoutory":{"type":"http","url":"https://social.example.com/mcp"}}}` |
| Cursor | In `~/.cursor/mcp.json`: `{"mcpServers":{"shoutory":{"url":"https://social.example.com/mcp"}}}` |
| Gemini CLI | In `~/.gemini/settings.json`: `{"mcpServers":{"shoutory":{"httpUrl":"https://social.example.com/mcp"}}}` |

## When an app's link has expired

A registration that is left unused is removed after a while, and the app then lands on a page saying its link has
expired. Nothing was shared. In the app, remove Shoutory and add it again, then sign in.

## Checking the connection

Under Connected apps, "Check connection" reads the list again and says which app is connected, when it last called
and what it may do.

## The AI mark

A version of a post records, for each channel, whether AI wrote its text wholly (`full`) or in part (`some`). In the
public API it is `ai_assisted` on a variant: `level` and `generation_ids`. The server works the level out; a sent level
is ignored. Sending a variant without `ai_assisted` keeps the ids it has. An app or an API key cannot take the mark off:
an empty `generation_ids` list is refused with `ai_mark_needs_person`. An id the workspace did not make, and that the
post does not already carry, is refused with `ai_generation_unknown`. The CSV export does not hold the mark; its errors
column says when a post had one.

## Files

An app that cannot send a file itself asks for an upload link (`create_upload_link`). Open the link while signed in
to Shoutory, as the person who connected the app, and choose the file. A link works once and for a few minutes.

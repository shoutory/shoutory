---
name: connect
description: Connect to Shoutory and check what this app may do. Use when the Shoutory tools are missing, a call is refused, or the person asks to set up or check the connection.
---

# Connect to Shoutory

1. The server is the person's own Shoutory, at the address they gave the plugin, followed by `/mcp`.
2. If the Shoutory tools are not there, ask them to run `/mcp`, choose `shoutory` and sign in. They pick the
   workspaces and what this app may do on Shoutory's own page. Never ask for a password, a key or a code here.
3. Call `get_workspace_context` for a workspace to show that the connection works.
4. If a call is refused for a permission, say which action was refused. They can change it in Shoutory under
   Connected apps, and the change holds from the next call, with no new sign-in.
5. A file you cannot send yourself goes through `create_upload_link`: give them the link to open while signed in
   to Shoutory. A link works once and for a few minutes.

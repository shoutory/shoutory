# Shoutory plugin for Claude Code

Plan, schedule and check social posts in your own Shoutory from Claude Code. The plugin adds your server's MCP
address and three skills: `/shoutory:connect`, `/shoutory:schedule` and `/shoutory:check`.

It works with a Shoutory you run or have an account on. It holds no key: you sign in on your own server.

## Install

1. Get this repository:

   ```sh
   git clone https://github.com/shoutory/shoutory.git
   ```

2. Start Claude Code with the plugin, from the folder that holds the clone:

   ```sh
   claude --plugin-dir ./shoutory/integrations/claude-plugin
   ```

3. Give the plugin your server's address. In the session, run `/plugin configure shoutory` and enter the address you
   open Shoutory at, with no slash at the end.

4. Run `/mcp`, choose `shoutory` and sign in. On Shoutory's page you pick the workspaces and what the app may do.

`--plugin-dir` loads the plugin for that session only, so pass it each time you start Claude Code.

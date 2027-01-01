# @shoutory/provider-sdk

Write a provider for Shoutory and check it with the conformance kit.

A provider is one folder: a manifest that says what the network can do, and an adapter that does it. This package holds the
adapter interface, the manifest schema, the result type every adapter call returns, the egress client (the only way an
adapter reaches the network) and the conformance kit.

Every manifest declares `look`, how its network draws a post; the guide says what goes in it and that a number there names
its source.

```sh
npm install @shoutory/provider-sdk
```

Requires Node.js 26 or later. Import only the documented entries; the guide lists them:
<https://github.com/shoutory/shoutory/blob/main/docs/providers/write-a-provider.md>

## Licence

Apache-2.0, see `LICENSE`. The rest of the Shoutory repository is AGPL-3.0.

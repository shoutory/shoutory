# Changelog

## [0.2.0](https://github.com/shoutory/shoutory/compare/sdk-python-v0.1.0...sdk-python-v0.2.0) (2026-12-29)


### ⚠ BREAKING CHANGES

* An install of release 0.6.0 cannot be updated to this release: its database is refused by `migrate`, so it starts fresh. On an install built from `main` since then, an approval given to a Discord post that still waits ends with the update: ask for it again.

### Features

* add client holds, queue arranging, bulk actions and new notices ([f6e0e6b](https://github.com/shoutory/shoutory/commit/f6e0e6be972ee4ae4c33a820bab02ae9033f3a71))
* add Node and Python clients, n8n, Zapier, Make and a GitHub Action ([28911c3](https://github.com/shoutory/shoutory/commit/28911c3fe3f04788269252f74a7adc8b7485d9c4))
* add Today, account screens, library uploads and a quick start ([b0c6788](https://github.com/shoutory/shoutory/commit/b0c6788272dafd2bcb6405450cdd9673bf273bd5))
* make restore, removal, stops and invitations safe without mail ([95cb988](https://github.com/shoutory/shoutory/commit/95cb988f0043ae871fe7c75463bdd4636b8e6f65))
* publish once under late proof and guide agents through every tool ([d81e716](https://github.com/shoutory/shoutory/commit/d81e71628cf7f5ecdfd45293999d181b71eea4a1))
* publish, edit and import media from the command line and by key ([b855f44](https://github.com/shoutory/shoutory/commit/b855f44bc1cd460c06eba8bcbfa7f351c96ceac9))
* say why a request is refused and what mends it, and keep large workspaces fast ([1f357e4](https://github.com/shoutory/shoutory/commit/1f357e4e7bbffe13f8961f4690929dd5946114c0))
* send video and replies, fit large pictures and preview posts ([c85cdf9](https://github.com/shoutory/shoutory/commit/c85cdf95d2a01274b7e9a5f45c09f858e7ef4a7c))


### Bug Fixes

* repair what a full install trial broke for owners and agents ([b0cc1f5](https://github.com/shoutory/shoutory/commit/b0cc1f55c7d50715d1aa4bdb4542a430c9274584))

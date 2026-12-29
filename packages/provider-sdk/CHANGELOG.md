# Changelog

## [0.2.0](https://github.com/shoutory/shoutory/compare/provider-sdk-v0.1.0...provider-sdk-v0.2.0) (2026-12-29)


### ⚠ BREAKING CHANGES

* An install of release 0.6.0 cannot be updated to this release: its database is refused by `migrate`, so it starts fresh. On an install built from `main` since then, an approval given to a Discord post that still waits ends with the update: ask for it again.

### Features

* add client holds, queue arranging, bulk actions and new notices ([f6e0e6b](https://github.com/shoutory/shoutory/commit/f6e0e6be972ee4ae4c33a820bab02ae9033f3a71))
* **api:** add webhook endpoints with signed test events ([4cc7c82](https://github.com/shoutory/shoutory/commit/4cc7c8265680fcddd340d8d90a05039c2957f4c6))
* **api:** register OAuth clients by metadata document, dynamic registration and third-party apps ([2fb8ae5](https://github.com/shoutory/shoutory/commit/2fb8ae5e0a6f7e4107cbd2f2295d467f3737cfd2))
* make restore, removal, stops and invitations safe without mail ([95cb988](https://github.com/shoutory/shoutory/commit/95cb988f0043ae871fe7c75463bdd4636b8e6f65))
* say why a request is refused and what mends it, and keep large workspaces fast ([1f357e4](https://github.com/shoutory/shoutory/commit/1f357e4e7bbffe13f8961f4690929dd5946114c0))
* send video and replies, fit large pictures and preview posts ([c85cdf9](https://github.com/shoutory/shoutory/commit/c85cdf95d2a01274b7e9a5f45c09f858e7ef4a7c))


### Bug Fixes

* **deps:** close security advisories in the runtime and its libraries ([71f3634](https://github.com/shoutory/shoutory/commit/71f3634ca06c0d454663d79e503174c2b12afe49))
* give each person their own rate limit, survive outages and keep a channel's posts in order ([0cb6922](https://github.com/shoutory/shoutory/commit/0cb69220a8d24d364f7860a3881df72be9da2585))

## 0.1.0 (2026-12-19)

### Features

- **api:** "Check now" reads a channel's health on demand without disconnecting it ([331d873](https://github.com/shoutory/shoutory/commit/331d873de0ce3206f9df468c4d3506807d2cdfe3))
- **api:** check breached passwords through the egress guard and trace incoming requests ([e7f6868](https://github.com/shoutory/shoutory/commit/e7f68682646f282358224f2ecd04bcca6a1d5c58))
- **api:** create, autosave, save and restore posts without losing edits ([61fceda](https://github.com/shoutory/shoutory/commit/61fceda5d3b2b31b73ce769f66f3e7e06a2e60c5))
- **api:** let an Admin connect a channel through the provider's OAuth sign-in ([e9568b1](https://github.com/shoutory/shoutory/commit/e9568b12275413afc8ca08fcc878ecf6b38ff789))
- **api:** list, rename, disable and enable a workspace's channels ([ddb4bcd](https://github.com/shoutory/shoutory/commit/ddb4bcdcd8ecbc5f802e25e86c5187b40d90912b))
- **api:** publish claimed operations to providers and recover unknown outcomes without a duplicate ([d5f3f75](https://github.com/shoutory/shoutory/commit/d5f3f75b8bc0e698b20408e749ff58b9a4f13e7b))
- **api:** run due posts through a worker that stops before its lease ends ([d0e4968](https://github.com/shoutory/shoutory/commit/d0e496812c55fe12d8200072a912fb9606f9b151))
- **api:** show ledger state counts to admins and pause posts whose provider API has retired ([7017802](https://github.com/shoutory/shoutory/commit/7017802216ebb694eefca7438bec5d535579885c))
- **auth:** let an organization sign in through its own identity provider ([239c1b9](https://github.com/shoutory/shoutory/commit/239c1b9343453b06abbdca49da94338184ab6119))
- **bluesky:** connect a Bluesky account and publish posts, threads and images ([3f63ec3](https://github.com/shoutory/shoutory/commit/3f63ec3fc88808b9e7fa3c3a70d521c3f00c3c60))
- **channels:** connect an instance from any typed host form and say why one failed ([354f4df](https://github.com/shoutory/shoutory/commit/354f4dfd2d81c937d66a85f344ee5d82d0055ccc))
- **composer:** add snippets, hashtag groups, templates, ideas, variables and mention lookup ([c0868be](https://github.com/shoutory/shoutory/commit/c0868be3085fe857d4bd027c0878c92292b69872))
- **connect:** connect channels by a pasted secret or a chat word, and sign in with DPoP providers ([dcf1b3b](https://github.com/shoutory/shoutory/commit/dcf1b3b7ccb611b1e49f0350760bc7392fcb7481))
- **connect:** tell the person when the bot cannot post yet, and accept only plain webhook addresses ([8571c2f](https://github.com/shoutory/shoutory/commit/8571c2f08d7549ebcccf718ca7d79cf700396dc8))
- **import:** explain every column and build the error file in plain words ([e24aa73](https://github.com/shoutory/shoutory/commit/e24aa73f23b34e3090032b432f1179b390e66f0b))
- **ledger:** edit and delete published posts and publish threads in parts ([45d4753](https://github.com/shoutory/shoutory/commit/45d47532483481ebf018feec48f15c51dfca2dfd))
- **mastodon:** publish media, wait for video processing and send post settings ([a40fdb4](https://github.com/shoutory/shoutory/commit/a40fdb4cfd1bcf352b2c53182c9d4344884735d4))
- **notifications:** let members pick what reaches them, get a digest and alert team chat ([c8cde46](https://github.com/shoutory/shoutory/commit/c8cde462b100731febfa8fe6fb7c022e7e4bfffe))
- **posts:** confirm the first post by reading it back and test every journey end to end ([6a63d07](https://github.com/shoutory/shoutory/commit/6a63d0756da3921baec93f6b56dad0b97c1befc5))
- **posts:** publish now, schedule, edit, delete and cancel a post; disconnect a channel safely ([8886045](https://github.com/shoutory/shoutory/commit/8886045cc6e642df822a36d8b592aff6e02da886))
- **provider-sdk:** add the provider manifest, text counting and conformance kit ([7543b0b](https://github.com/shoutory/shoutory/commit/7543b0b0e7c105ecdd44a196f4f11450c0d6ab12))
- **provider-sdk:** publishable provider kit and core subpaths with a gated npm release ([7b633d7](https://github.com/shoutory/shoutory/commit/7b633d7cab69b7b0a5fdbc16c2c9a8c72a77c0f2))
- **provider-sdk:** send every outbound request through one guarded egress client ([7f820c7](https://github.com/shoutory/shoutory/commit/7f820c77ea960004d098208d87156de7ce665a23))
- **providers:** connect a Mastodon account on any instance ([9e40383](https://github.com/shoutory/shoutory/commit/9e40383db2e0be4f3cd5396a8ab40d3d579c5fe2))
- **providers:** text posts on a Mastodon instance can be scheduled, confirmed and deleted ([d6040cd](https://github.com/shoutory/shoutory/commit/d6040cd80c150863d8131b5d6aaa7d9f4087bc85))
- **scheduling:** recycle published posts through evergreen pools ([dbb2efe](https://github.com/shoutory/shoutory/commit/dbb2efebb43683218296f650fc4c7d85fef4c1ea))
- store channel tokens sealed per workspace and refresh them without losing one ([08f8a97](https://github.com/shoutory/shoutory/commit/08f8a97250cf7706a7c72de3c65ae6d4733614e3))
- **testkit:** add the simulator kit, fault matrix and fixture provider ([4b5f04a](https://github.com/shoutory/shoutory/commit/4b5f04ad90bd8cd1b6b9c36bc15f00b58b5014ce))


### Bug Fixes

- harden provider counting, faults, telemetry and outbound requests ([ff93ca1](https://github.com/shoutory/shoutory/commit/ff93ca1f3a944e37bdfb947790aa43799d9cc325))
- **posts:** stop a reschedule from sending a published post again ([6704df3](https://github.com/shoutory/shoutory/commit/6704df36264e44d2ebac330ba00256e42b606f7d))

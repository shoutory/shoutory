# Changelog

## [0.7.0](https://github.com/shoutory/shoutory/compare/v0.6.0...v0.7.0) (2026-12-29)


### ⚠ BREAKING CHANGES

* An install of release 0.6.0 cannot be updated to this release: its database is refused by `migrate`, so it starts fresh. On an install built from `main` since then, an approval given to a Discord post that still waits ends with the update: ask for it again.

### Features

* add client holds, queue arranging, bulk actions and new notices ([f6e0e6b](https://github.com/shoutory/shoutory/commit/f6e0e6be972ee4ae4c33a820bab02ae9033f3a71))
* add Node and Python clients, n8n, Zapier, Make and a GitHub Action ([28911c3](https://github.com/shoutory/shoutory/commit/28911c3fe3f04788269252f74a7adc8b7485d9c4))
* add Today, account screens, library uploads and a quick start ([b0c6788](https://github.com/shoutory/shoutory/commit/b0c6788272dafd2bcb6405450cdd9673bf273bd5))
* **api:** add webhook endpoints with signed test events ([4cc7c82](https://github.com/shoutory/shoutory/commit/4cc7c8265680fcddd340d8d90a05039c2957f4c6))
* **api:** decide allowed origins and link addresses in one place ([981788b](https://github.com/shoutory/shoutory/commit/981788bdf9e0db3da0c5d36a7a877fd298ebb0b4))
* **api:** give AI agents the workspace context to plan and recommend ([d5fc4fc](https://github.com/shoutory/shoutory/commit/d5fc4fc64a21e07875d2197625314d7491cc61c0))
* **api:** give each agent a daily post limit and its own approval mode ([d045c00](https://github.com/shoutory/shoutory/commit/d045c00589ad7d6b85f2691635c3a24dc679ee56))
* **api:** let a scoped API key create, schedule, publish and delete posts, channels and media ([6e3ab57](https://github.com/shoutory/shoutory/commit/6e3ab576a4de76f4dbdb64f28f19acbea2c0e101))
* **api:** let AI agents create, schedule and track posts over MCP ([3e6204f](https://github.com/shoutory/shoutory/commit/3e6204f3d6ad81f757a8708770a63dd18e8ecf87))
* **api:** let AI apps connect through OAuth with consent per workspace ([e4aeca8](https://github.com/shoutory/shoutory/commit/e4aeca8c8fc8db0ef9b97da8c30af2fef9ff0413))
* **api:** register OAuth clients by metadata document, dynamic registration and third-party apps ([2fb8ae5](https://github.com/shoutory/shoutory/commit/2fb8ae5e0a6f7e4107cbd2f2295d467f3737cfd2))
* **api:** run a retried public API request once under its Idempotency-Key ([b2f395f](https://github.com/shoutory/shoutory/commit/b2f395f0db8d08520fb80473cd393f68dcdf521d))
* **approval:** choose who needs approval, or send one post for it ([f5460aa](https://github.com/shoutory/shoutory/commit/f5460aa63e52a4754c4d3fd03457085a5468e66e))
* **cli:** add shoutory-cli, with login approved in the browser ([25daecf](https://github.com/shoutory/shoutory/commit/25daecfec2efddd698c1959c3f508042547e6596))
* give developers a start page, a request log and app permissions ([5fed674](https://github.com/shoutory/shoutory/commit/5fed674ec52982031f9d360033d5b66cc365be84))
* keep an agent within its daily limit and say truthfully what waits for approval ([6ad6077](https://github.com/shoutory/shoutory/commit/6ad60773efe8d9f64469385f705101eda23c9251))
* make restore, removal, stops and invitations safe without mail ([95cb988](https://github.com/shoutory/shoutory/commit/95cb988f0043ae871fe7c75463bdd4636b8e6f65))
* name who decided, keep a person's language and warn before access ends ([b024f75](https://github.com/shoutory/shoutory/commit/b024f750677395782f161387ff185010fa0b7b4d))
* publish once under late proof and guide agents through every tool ([d81e716](https://github.com/shoutory/shoutory/commit/d81e71628cf7f5ecdfd45293999d181b71eea4a1))
* publish, edit and import media from the command line and by key ([b855f44](https://github.com/shoutory/shoutory/commit/b855f44bc1cd460c06eba8bcbfa7f351c96ceac9))
* say why a request is refused and what mends it, and keep large workspaces fast ([1f357e4](https://github.com/shoutory/shoutory/commit/1f357e4e7bbffe13f8961f4690929dd5946114c0))
* send video and replies, fit large pictures and preview posts ([c85cdf9](https://github.com/shoutory/shoutory/commit/c85cdf95d2a01274b7e9a5f45c09f858e7ef4a7c))
* show the operator how the installation runs and how to grow it ([7f96a86](https://github.com/shoutory/shoutory/commit/7f96a864f1782fece9448db13e3c9db794042a33))
* **webhooks:** deliver events signed, with retries and a log ([4734784](https://github.com/shoutory/shoutory/commit/47347848da38956c50c3e3170b1431fb074a5804))


### Bug Fixes

* answer older MCP clients, free locked forms, show the chosen radio ([c788402](https://github.com/shoutory/shoutory/commit/c78840230810c2deb141c3842359464afc9ae4a5))
* **deps:** close security advisories in the runtime and its libraries ([71f3634](https://github.com/shoutory/shoutory/commit/71f3634ca06c0d454663d79e503174c2b12afe49))
* **deps:** stop HEAD requests leaving streams open ([554c812](https://github.com/shoutory/shoutory/commit/554c8125612ca49d3083cbc4c72e93bf921e60e7))
* **e2e:** take every changed screenshot baseline and only the ones that changed ([4f7b2ff](https://github.com/shoutory/shoutory/commit/4f7b2ff0588e2477601f583f641af4fd2ec710c7))
* give each person their own rate limit, survive outages and keep a channel's posts in order ([0cb6922](https://github.com/shoutory/shoutory/commit/0cb69220a8d24d364f7860a3881df72be9da2585))
* never publish a post twice or send it past its approval ([48a0443](https://github.com/shoutory/shoutory/commit/48a0443e64ad22bd26a202cdd32d5ef171a89d23))
* repair what a full install trial broke for owners and agents ([b0cc1f5](https://github.com/shoutory/shoutory/commit/b0cc1f55c7d50715d1aa4bdb4542a430c9274584))
* stop live updates when access ends and settle early posts ([b3b6438](https://github.com/shoutory/shoutory/commit/b3b64388567587fcc7370cd9d1e93c6422876194))

## [0.6.0](https://github.com/shoutory/shoutory/compare/v0.5.0...v0.6.0) (2026-12-19)


### Features

* **api-keys:** let organizations call the public API with scoped keys ([9f89265](https://github.com/shoutory/shoutory/commit/9f89265686d74439ee3310ed34126bc8d66a0d2a))
* **api:** open the public API foundation with limits, a request log and a checked API document ([d6944d9](https://github.com/shoutory/shoutory/commit/d6944d9203991056a32f33e7cb655d345f46eb98))
* **import:** bulk import up to 500 posts with linked media, review and slots ([051d162](https://github.com/shoutory/shoutory/commit/051d162887abf9b13783efbd1997ad7b14dd94e7))
* **import:** explain every column and build the error file in plain words ([e24aa73](https://github.com/shoutory/shoutory/commit/e24aa73f23b34e3090032b432f1179b390e66f0b))
* **provider-sdk:** publishable provider kit and core subpaths with a gated npm release ([7b633d7](https://github.com/shoutory/shoutory/commit/7b633d7cab69b7b0a5fdbc16c2c9a8c72a77c0f2))


### Bug Fixes

* **api:** keep request log rows written at shutdown and pin the loading checks' clock ([2d860b9](https://github.com/shoutory/shoutory/commit/2d860b9fe17aa9ee565972a6e21ba28122ab818b))
* **db:** ask a provider to end a revoking token once when two workers sweep or purge together ([478d24c](https://github.com/shoutory/shoutory/commit/478d24c46a0bb080485ef5af8dc60738fd1d42a7))
* **db:** end idle transactions after a minute and answer 503 when the database is full ([12fa4d2](https://github.com/shoutory/shoutory/commit/12fa4d22a1f0423f2a3775962324d3eb9bdda950))
* **perf:** judge recovery by the whole baseline period and report time bounds as findings ([918a20d](https://github.com/shoutory/shoutory/commit/918a20dad37b9145935abcb5ae5dcf7d7a57e712))
* **perf:** judge the recovery worker on k6's own clock, clear of the database restart ([5702b08](https://github.com/shoutory/shoutory/commit/5702b08405c8966c9244bc1bfabf867c16ee454b))


### Performance Improvements

* **api:** read the review board, evergreen previews and bulk approvals in fixed statements ([e2bbe81](https://github.com/shoutory/shoutory/commit/e2bbe81b0e25625362b3ec8f23c88397bd9bec33))
* **db:** admit due publish targets as one set and skip posts another writer holds ([ad756d2](https://github.com/shoutory/shoutory/commit/ad756d2eefa24f5da1a6d3832000e3291e03243d))
* **db:** read a channel's latest operations from the index ([ae5dbff](https://github.com/shoutory/shoutory/commit/ae5dbff64808eccb706a17eaf5a8f8abb4e3cac7))
* **db:** resolve workspace access, reach and lifecycle in one statement ([497ffa4](https://github.com/shoutory/shoutory/commit/497ffa4e6202e263664ca4141891e60f5331ab18))
* **db:** skip rollup writes that change nothing on a target or its post ([a68e991](https://github.com/shoutory/shoutory/commit/a68e99143c12b84e7dd81ab5fc79a1396a598734))

## [0.5.0](https://github.com/shoutory/shoutory/compare/v0.4.0...v0.5.0) (2026-12-09)


### Features

* **api:** let a composition supply the key ring at start ([bb68035](https://github.com/shoutory/shoutory/commit/bb68035a9fc8f46aacb753b06f2621d02131e76a))
* **approval:** let an Admin add a client step and prove the client approval journey ([c332409](https://github.com/shoutory/shoutory/commit/c332409f5cd00c2114edc361429d8a903ade6fab))
* **auth:** let an organization sign in through its own identity provider ([239c1b9](https://github.com/shoutory/shoutory/commit/239c1b9343453b06abbdca49da94338184ab6119))
* **clients:** see every client of an organization on one All clients page ([04fefbf](https://github.com/shoutory/shoutory/commit/04fefbfd7bed337a480c8d466f99a0b213b05c1c))
* **data:** let owners export, delete and restore their data and people erase themselves ([f2de163](https://github.com/shoutory/shoutory/commit/f2de1637b6a287e6572c808b2792b9656eeea0ac))
* **org:** let an agency show its own brand to clients ([3bb12f5](https://github.com/shoutory/shoutory/commit/3bb12f5b6a1a05fc480911a8631491c89848d28a))
* **perf:** measure speed, capacity and screen vitals once on a hosted runner ([1fb5f42](https://github.com/shoutory/shoutory/commit/1fb5f4258f607338a2fa48a7c5b6723f05c6939f))
* **perf:** measure the load mix, the due-time burst and recovery under trouble ([d1c7b84](https://github.com/shoutory/shoutory/commit/d1c7b8451b1260663611bfb5ec67635b1a6f69f4))
* **roles:** let a workspace make custom roles from permission codes ([190332c](https://github.com/shoutory/shoutory/commit/190332ce34941fe59ded1168f37276b8f5d6c1f6))
* **web:** keep each page's shape while its data loads ([1e39352](https://github.com/shoutory/shoutory/commit/1e3935210a218e4c9609eecee04c421754cbb56e))
* **web:** show offline state everywhere, notification defaults and clearer audit pages ([18b0d18](https://github.com/shoutory/shoutory/commit/18b0d182f0b71da8308127c1d7fd9a958517ba3e))


### Bug Fixes

* **api:** a database connection lost mid-operation no longer crashes the server ([659f545](https://github.com/shoutory/shoutory/commit/659f5451660f0a1e76cc8e9a86a2ece44e2f82b2))
* **db:** close test databases without an unhandled connection error ([7ead83c](https://github.com/shoutory/shoutory/commit/7ead83cbf959a0a639765e6f7a8c199abb46e5f9))
* **perf:** make every measurement phase report only what it observed ([8338995](https://github.com/shoutory/shoutory/commit/83389956be3aa55799a3dea7994ddb49f46aacab))
* **perf:** make the measurement run end to end on a hosted runner ([4accfba](https://github.com/shoutory/shoutory/commit/4accfbaae79d5198e3885f296d9051a39b61a464))
* **perf:** measure the guarantees at full scale on what they promise ([f27417e](https://github.com/shoutory/shoutory/commit/f27417ea99589083fd083ee53d44f98de64a6215))
* **perf:** seed the measurement's second network with the simulator's journey bot ([6868e79](https://github.com/shoutory/shoutory/commit/6868e799851dac4d1d91f03c1ed62b3b1f7a9918))
* **security:** close the gaps found in the approval, portal and SSO review ([8ed72f0](https://github.com/shoutory/shoutory/commit/8ed72f0a5cd8da7a9200dc101e139e83a88409f5))
* **web:** keep nine pages still while their data loads ([3fee292](https://github.com/shoutory/shoutory/commit/3fee292559b8d127e87e6391e465df1cce4d60ee))
* **web:** keep the top bar and the queue list still while a screen loads ([31136f1](https://github.com/shoutory/shoutory/commit/31136f15609df54d9dd40427f059dddd39ee1f14))
* **web:** show times in the saved zone and make the scheduling screens readable in both languages ([cd990f5](https://github.com/shoutory/shoutory/commit/cd990f5746edff91c4df98ee2948dc20e22accd7))


### Performance Improvements

* **db:** open workspaces and lists fast for people with many workspaces ([4967ae9](https://github.com/shoutory/shoutory/commit/4967ae97f82d38300d3d0927f3a91d032d30fccf))
* **web:** load each page when it is opened and serve assets compressed ([dcb982d](https://github.com/shoutory/shoutory/commit/dcb982d217728d06ebfbe3d4e6a56c0c560341c1))

## [0.4.0](https://github.com/shoutory/shoutory/compare/v0.3.0...v0.4.0) (2026-12-06)


### Features

* **api:** let a plug-in build add routes through a composition entry ([7eb12ae](https://github.com/shoutory/shoutory/commit/7eb12aecc6267e229f989e30aa286cd5dd7dd477))
* **approval:** hold covered posts for approval and publish them only with a matching grant ([8429483](https://github.com/shoutory/shoutory/commit/8429483c08d56d1bc9a8296bc837e0c241b9ea1e))
* **approval:** let Owners and Admins set an approval policy for a workspace ([de95bfe](https://github.com/shoutory/shoutory/commit/de95bfe4e48d88492fa5ea1f9617601f5be2488e))
* **approval:** review, approve and send back posts from an approvals inbox ([a698991](https://github.com/shoutory/shoutory/commit/a698991f3b07afbdc1ae8460b5230e9bd5f6f01e))
* **audit:** search, export and verify the audit log with signed daily heads ([368f603](https://github.com/shoutory/shoutory/commit/368f6032256d6da623853cf85021154aaf380615))
* **board:** show posts as a board by state and move a post to draft from its menu ([3e40844](https://github.com/shoutory/shoutory/commit/3e40844eebdf5b4cf30ddcc3419a15bda06c0005))
* **comments:** discuss a post in anchored comments and apply suggestions ([f5ed8c0](https://github.com/shoutory/shoutory/commit/f5ed8c02041d524eb829590e7f2b9c67989ea283))
* **connect:** let a client connect an account through a link and a member confirm it ([f4e1077](https://github.com/shoutory/shoutory/commit/f4e1077004d24f7f216765693edf7e9ef256ee49))
* **notifications:** let members pick what reaches them, get a digest and alert team chat ([c8cde46](https://github.com/shoutory/shoutory/commit/c8cde462b100731febfa8fe6fb7c022e7e4bfffe))
* **notifications:** show approvals and failed posts in a bell with live updates ([e52250f](https://github.com/shoutory/shoutory/commit/e52250fad3567c2988671860121f74c2e852e62e))
* **portal:** let a client open a mailed review link once and ask for a new one ([d9d50f1](https://github.com/shoutory/shoutory/commit/d9d50f1596675f5a487541c16d7ad1713e5f075a))
* **portal:** let a client review, decide, comment on and take back posts from the review page ([c9ffc13](https://github.com/shoutory/shoutory/commit/c9ffc1385d897b0008e33ba68abee7e7b2b98885))
* **portal:** let a client reviewer read and decide only the posts its review link names ([a3b16d7](https://github.com/shoutory/shoutory/commit/a3b16d7738796f2b39c0cb503a8126a705b1744c))
* **share:** let a client view a shared calendar or post through a share link ([e7f84c2](https://github.com/shoutory/shoutory/commit/e7f84c2614fc2ad48cfd0ee3966d026dfd105725))


### Bug Fixes

* **web:** keep the Invite button still while the members list loads ([928dec7](https://github.com/shoutory/shoutory/commit/928dec72a98c3943e47caf24f3f2fdb3cb1a6f5a))

## [0.3.0](https://github.com/shoutory/shoutory/compare/v0.2.0...v0.3.0) (2026-12-03)


### Features

* **api:** read the calendar for a range and follow its state changes live ([9e806f3](https://github.com/shoutory/shoutory/commit/9e806f3d8d4a3e6c1ad8339e6a38ead837086807))
* **auth:** sign in with a link sent by email ([0aa86a8](https://github.com/shoutory/shoutory/commit/0aa86a8a9315b06aed847e1dd456ac975f483237))
* **auth:** sign in with Google or GitHub through a verified email ([632cca3](https://github.com/shoutory/shoutory/commit/632cca37e415eeab4c60d81e2858816c4c23f5e7))
* **calendar:** move a scheduled post by dragging it to a new time ([fac023c](https://github.com/shoutory/shoutory/commit/fac023c184d973e42908a0e5b3cca9a806c17f3a))
* **composer:** add snippets, hashtag groups, templates, ideas, variables and mention lookup ([c0868be](https://github.com/shoutory/shoutory/commit/c0868be3085fe857d4bd027c0878c92292b69872))
* **composer:** add UTM presets and shorten links when a post is scheduled ([1e3374a](https://github.com/shoutory/shoutory/commit/1e3374afeca1597f8e479fc0a307e347f68718bc))
* **composer:** write a post in several languages per channel and search in Arabic spellings ([c867278](https://github.com/shoutory/shoutory/commit/c8672785581784e57337769ea00e4510f9536e83))
* delete queues and recurring rules, and close the scheduling review gaps ([5372bff](https://github.com/shoutory/shoutory/commit/5372bff6ab3a8f5b89f2d218273e2bcc5e68ceed))
* file posts under coloured labels and campaigns, filter by them and copy a post to a draft ([f2dcaf2](https://github.com/shoutory/shoutory/commit/f2dcaf2f7e235790c985de40e70af0455875e194))
* **import:** schedule many posts at once from a CSV file ([955ae2f](https://github.com/shoutory/shoutory/commit/955ae2f459e5d875eed02898ba0fcaa915d621cf))
* **rss:** turn new items of a feed into draft posts ([62613f2](https://github.com/shoutory/shoutory/commit/62613f2d77412897a02e41eaa68b1ceab907df93))
* **scheduling:** add posting queues that fill the next free slot ([7cb64d4](https://github.com/shoutory/shoutory/commit/7cb64d447a165ee43d60a1789ce3fa2709b7fec5))
* **scheduling:** add recurring posts that schedule themselves from a rule ([85918c2](https://github.com/shoutory/shoutory/commit/85918c2aba5f5e4840f7a2dad70f82390cd2bf7a))
* **scheduling:** keep scheduled posts at their local wall-clock time ([b650340](https://github.com/shoutory/shoutory/commit/b65034007614cee7317aecc63f7cefc413ba7e6a))
* **scheduling:** recycle published posts through evergreen pools ([dbb2efe](https://github.com/shoutory/shoutory/commit/dbb2efebb43683218296f650fc4c7d85fef4c1ea))
* **web:** plan posts on a calendar with month, week, day and list views ([1a6dae7](https://github.com/shoutory/shoutory/commit/1a6dae70a68394ba60d73691f3ba3b39ac82a974))


### Bug Fixes

* **auth:** read up to 100 GitHub addresses so a late primary address signs in ([7b2ea9b](https://github.com/shoutory/shoutory/commit/7b2ea9be60c7e83f3ec128413c3eb7c08d8191ad))
* **queues:** offer and take the same last slot just before a slot's time ([98e00ce](https://github.com/shoutory/shoutory/commit/98e00ce4282301033cc98f8bccf2bf203d9f17ac))

## [0.2.0](https://github.com/shoutory/shoutory/compare/v0.1.0...v0.2.0) (2026-11-29)


### Features

* **api:** "Check now" reads a channel's health on demand without disconnecting it ([331d873](https://github.com/shoutory/shoutory/commit/331d873de0ce3206f9df468c4d3506807d2cdfe3))
* **api:** a member can import an image or video from a URL ([5d9ecdc](https://github.com/shoutory/shoutory/commit/5d9ecdc8903e9a66256dcd6777a7bf8449126b98))
* **api:** archive and restore a workspace, set its avatar, and retry creates safely ([5564185](https://github.com/shoutory/shoutory/commit/556418583fe25a493f22bcb87e46b673f49f6d4a))
* **api:** check breached passwords through the egress guard and trace incoming requests ([e7f6868](https://github.com/shoutory/shoutory/commit/e7f68682646f282358224f2ecd04bcca6a1d5c58))
* **api:** create, autosave, save and restore posts without losing edits ([61fceda](https://github.com/shoutory/shoutory/commit/61fceda5d3b2b31b73ce769f66f3e7e06a2e60c5))
* **api:** keep media originals unreplaceable and let browsers upload with a 15-minute URL ([0df347a](https://github.com/shoutory/shoutory/commit/0df347acb16c0d87a751fa5b34c168c290ca0d7b))
* **api:** let an Admin connect a channel through the provider's OAuth sign-in ([e9568b1](https://github.com/shoutory/shoutory/commit/e9568b12275413afc8ca08fcc878ecf6b38ff789))
* **api:** let an owner, admin or the author settle a stuck publish operation ([929bee7](https://github.com/shoutory/shoutory/commit/929bee76bc09900c96ebfc3b31d170f16f56aa6c))
* **api:** list, rename, disable and enable a workspace's channels ([ddb4bcd](https://github.com/shoutory/shoutory/commit/ddb4bcdcd8ecbc5f802e25e86c5187b40d90912b))
* **api:** members upload files to the server when media is stored on its disk ([0045afd](https://github.com/shoutory/shoutory/commit/0045afd92e85ef716a7186f0f5a3ed21d524b6ec))
* **api:** members upload media straight to storage and the same bytes are one asset ([aa8b7e0](https://github.com/shoutory/shoutory/commit/aa8b7e012ba7f26deb0078e9f9f812172763a497))
* **api:** posts wait for their images to be ready before they publish ([98f4bc3](https://github.com/shoutory/shoutory/commit/98f4bc3c34462ca5f6369732a51abccb0515b752))
* **api:** publish claimed operations to providers and recover unknown outcomes without a duplicate ([d5f3f75](https://github.com/shoutory/shoutory/commit/d5f3f75b8bc0e698b20408e749ff58b9a4f13e7b))
* **api:** resume a large upload and check a medium's fit per channel ([4df3210](https://github.com/shoutory/shoutory/commit/4df32104619120b708c9c2a32d02657267ec3060))
* **api:** run due posts through a worker that stops before its lease ends ([d0e4968](https://github.com/shoutory/shoutory/commit/d0e496812c55fe12d8200072a912fb9606f9b151))
* **api:** send account and invitation mail in the language the person chose ([9ecacb6](https://github.com/shoutory/shoutory/commit/9ecacb60e9a966a15852aac7a03e034b2865b529))
* **api:** show ledger state counts to admins and pause posts whose provider API has retired ([7017802](https://github.com/shoutory/shoutory/commit/7017802216ebb694eefca7438bec5d535579885c))
* **api:** storage check warns when an S3 bucket does not abort incomplete uploads within 7 days ([1c0db93](https://github.com/shoutory/shoutory/commit/1c0db93e965c6551c3d5d98aaadd5eec13c0dbcc))
* **api:** tell the connect screens which providers and actions a person has ([46662e4](https://github.com/shoutory/shoutory/commit/46662e401e4d44f0d5a45b9db25112513aa0bc8a))
* **api:** the worker removes abandoned and unused media objects every night ([123a5e4](https://github.com/shoutory/shoutory/commit/123a5e42948d1a9d404725150951ebe27bf06d13))
* **api:** upload files above 64 MiB to S3 storage in parts ([30e65e6](https://github.com/shoutory/shoutory/commit/30e65e6337ac07776cd6efcb9401dc4845d3f291))
* **api:** upload large files in parts on the filesystem driver ([f1c85ac](https://github.com/shoutory/shoutory/commit/f1c85ace76b1d55f0b849bc8883d8c4b61413726))
* **api:** uploaded images are checked, cleaned and resized before use ([9696ecb](https://github.com/shoutory/shoutory/commit/9696ecbdb5a45b380e017e6ebe1a43e53f595028))
* **api:** uploaded videos are probed by ffprobe and attach under each channel's video limits ([13c7261](https://github.com/shoutory/shoutory/commit/13c7261d2f4591055f7440161d48e6f3f4d248bb))
* **auth:** end sessions 30 days after sign-in and accept a recovery code to confirm identity ([c471c21](https://github.com/shoutory/shoutory/commit/c471c21785ea998f112b475553f2be49f2d015ba))
* **bluesky:** connect a Bluesky account and publish posts, threads and images ([3f63ec3](https://github.com/shoutory/shoutory/commit/3f63ec3fc88808b9e7fa3c3a70d521c3f00c3c60))
* **channels:** connect a platform on a chosen server from the web ([6a3f032](https://github.com/shoutory/shoutory/commit/6a3f0323e36742f0854e7513c209c412d96f2ea0))
* **channels:** connect an instance from any typed host form and say why one failed ([354f4df](https://github.com/shoutory/shoutory/commit/354f4dfd2d81c937d66a85f344ee5d82d0055ccc))
* **channels:** keep tokens fresh and hold posts for a reconnect when access ends ([d127c95](https://github.com/shoutory/shoutory/commit/d127c958b14d9a1d3940da6cb09a761e757e0fdd))
* **connect:** connect channels by a pasted secret or a chat word, and sign in with DPoP providers ([dcf1b3b](https://github.com/shoutory/shoutory/commit/dcf1b3b7ccb611b1e49f0350760bc7392fcb7481))
* **connect:** tell the person when the bot cannot post yet, and accept only plain webhook addresses ([8571c2f](https://github.com/shoutory/shoutory/commit/8571c2f08d7549ebcccf718ca7d79cf700396dc8))
* **core:** check post drafts, fingerprint versions and resolve local times ([60d7661](https://github.com/shoutory/shoutory/commit/60d7661499c07dba2ee4c54119bd6c2c510dcd20))
* **db:** add the publishing ledger that refuses any unlisted state move ([6e8b163](https://github.com/shoutory/shoutory/commit/6e8b16319b2ab4fdcbbd9ea7435879141a5295a1))
* **db:** admit due posts, claim them for workers and take back stalled work without resending ([5550e3f](https://github.com/shoutory/shoutory/commit/5550e3fb41818b9090e4332221999cfd2aae9506))
* **db:** fence ledger writes so a worker that lost its lease changes nothing ([905d4f0](https://github.com/shoutory/shoutory/commit/905d4f00fa15908602f414741b6e42d907064ab5))
* **db:** keep post drafts with their version history and safe autosave ([a51321f](https://github.com/shoutory/shoutory/commit/a51321f47c99c50808cb15d9d6dd7d4d25874707))
* **db:** make a channel connect state and word single use, expiring and bound to their owner ([a981b16](https://github.com/shoutory/shoutory/commit/a981b16d1d24a4ffee328fcb687784519b53bcaa))
* **db:** media an operation sends can no longer be deleted before it is sent ([59cfff2](https://github.com/shoutory/shoutory/commit/59cfff2f084c8e231a1b2c72f4fedea249ccd621))
* **db:** record every send attempt and let people settle stuck posts safely ([71ba3c5](https://github.com/shoutory/shoutory/commit/71ba3c54bb37b424f7db285c2163ac88225d0af6))
* **db:** refuse a definer that locks a row below one it already holds ([9496149](https://github.com/shoutory/shoutory/commit/9496149557e232888077cebd566f0b38c03e67d2))
* **db:** store workspace media with unique hashes, immutable originals and checked state moves ([d62d620](https://github.com/shoutory/shoutory/commit/d62d620c8aca17a21b20a74b0ddd63a96a689732))
* **discord:** publish to a Discord channel through a pasted webhook ([f4c371e](https://github.com/shoutory/shoutory/commit/f4c371e26c031d1de5aff397cb61ccf42ab005e7))
* **image:** the production image carries an LGPL ffprobe built from pinned FFmpeg 9.0.2 ([e6573a8](https://github.com/shoutory/shoutory/commit/e6573a800fe079dd3b71a9be459047556257a4bc))
* **ledger:** edit and delete published posts and publish threads in parts ([45d4753](https://github.com/shoutory/shoutory/commit/45d47532483481ebf018feec48f15c51dfca2dfd))
* **ledger:** hold posts while a channel needs a reconnect and release them after ([3c9439d](https://github.com/shoutory/shoutory/commit/3c9439dc8d8a0bec07d412a1fa70937941b04f06))
* let a person set and remove their own profile picture ([0ff32dc](https://github.com/shoutory/shoutory/commit/0ff32dcac68684a0c05df6eccbf6f84aff160bfe))
* **mastodon:** publish media, wait for video processing and send post settings ([a40fdb4](https://github.com/shoutory/shoutory/commit/a40fdb4cfd1bcf352b2c53182c9d4344884735d4))
* **media:** browse, tag and delete media in the library ([494a818](https://github.com/shoutory/shoutory/commit/494a818f1697d712eabe107fcf024fe00e0bc826))
* **media:** collect an unused medium 30 days after its last reference ([e121527](https://github.com/shoutory/shoutory/commit/e1215272e930f83be83260df1b050eaaab34101d))
* **media:** let an operator cap the bytes one workspace stores ([ac15548](https://github.com/shoutory/shoutory/commit/ac155486169eab2cb1858c156c807dad293e459a))
* **media:** process large videos within a bound and keep their claim ([b4e9b21](https://github.com/shoutory/shoutory/commit/b4e9b21e371a144ff2695396d966a7cf8c39efa9))
* **media:** store every video with a copy stripped of its location and metadata ([ae305a6](https://github.com/shoutory/shoutory/commit/ae305a602936c66f477889e304c7dd9bfc410a8d))
* **posts:** bound autosaves, check post types and canonicalise language tags ([b4b469d](https://github.com/shoutory/shoutory/commit/b4b469d2dfc3047e92a678f85e9e005c460f7404))
* **posts:** confirm the first post by reading it back and test every journey end to end ([6a63d07](https://github.com/shoutory/shoutory/commit/6a63d0756da3921baec93f6b56dad0b97c1befc5))
* **posts:** publish now, schedule, edit, delete and cancel a post; disconnect a channel safely ([8886045](https://github.com/shoutory/shoutory/commit/8886045cc6e642df822a36d8b592aff6e02da886))
* **posts:** refuse edits to running or published variants and keep scheduled ones scheduled ([5c59aa9](https://github.com/shoutory/shoutory/commit/5c59aa9ce2a3e2de64384b178f19e236d98f8c42))
* **provider-sdk:** send every outbound request through one guarded egress client ([7f820c7](https://github.com/shoutory/shoutory/commit/7f820c77ea960004d098208d87156de7ce665a23))
* **providers:** connect a Mastodon account on any instance ([9e40383](https://github.com/shoutory/shoutory/commit/9e40383db2e0be4f3cd5396a8ab40d3d579c5fe2))
* **providers:** text posts on a Mastodon instance can be scheduled, confirmed and deleted ([d6040cd](https://github.com/shoutory/shoutory/commit/d6040cd80c150863d8131b5d6aaa7d9f4087bc85))
* **secrets:** complete a key rotation across every sealed table ([4ffbed6](https://github.com/shoutory/shoutory/commit/4ffbed61702be40542cb9760d0e7b9b781b79d55))
* store channel tokens sealed per workspace and refresh them without losing one ([08f8a97](https://github.com/shoutory/shoutory/commit/08f8a97250cf7706a7c72de3c65ae6d4733614e3))
* **telegram:** publish to a Telegram channel or group through a bot ([6608812](https://github.com/shoutory/shoutory/commit/66088122786a493fb196129a2d46393ee42d075b))
* **testkit:** add the oauth fake and the fixture-oauth provider ([e34d4b2](https://github.com/shoutory/shoutory/commit/e34d4b210f9683b0627926d113fc5d6b7033afcd))
* **web:** an About page with the source link, Arabic code digits and a data-categories list ([493b0b1](https://github.com/shoutory/shoutory/commit/493b0b1e2ce1d4eba7b1414e66d3ff4de7edbd85))
* **web:** archive and restore clients, pick a workspace picture, copy settings from a client ([a7ea725](https://github.com/shoutory/shoutory/commit/a7ea725dfae3c97354be1d1d3262d42f8404ed93))
* **web:** browse, search and filter the workspace media library ([0070032](https://github.com/shoutory/shoutory/commit/0070032110669c080393684f2ce768e1187dae2f))
* **web:** let a person add or reconnect a channel from the Channels page ([9d74958](https://github.com/shoutory/shoutory/commit/9d74958eb45a5dd6441433978d8b89207dd6c423))
* **web:** open one media file to see its facts, state and where it fits ([ffdf760](https://github.com/shoutory/shoutory/commit/ffdf760587126f77f7916db50c0ae2b194274a2a))
* **web:** rename, retag or delete a media file from its page ([1fb83aa](https://github.com/shoutory/shoutory/commit/1fb83aaf05fc11eb67d2f180188733f5dd425dce))
* **web:** select several media files to tag or delete them at once ([879fb4d](https://github.com/shoutory/shoutory/commit/879fb4d895275eb26c3d12fa38dd531c698786c1))
* **web:** show a workspace's channels with their real state and a Check now button ([6c50627](https://github.com/shoutory/shoutory/commit/6c506271713866bc878284c957c14c0bae444917))
* **web:** show long lists in full, retry creates safely and hand on workspace ownership ([d2c519c](https://github.com/shoutory/shoutory/commit/d2c519cd3df8a0f3c09ff5ace86accc7fb959c12))
* **web:** show people the honest result of connecting a channel ([9daa89b](https://github.com/shoutory/shoutory/commit/9daa89b8d10d421df4d3538dd8408d77e976d9d7))
* **web:** warn five minutes before the session ends ([a665e77](https://github.com/shoutory/shoutory/commit/a665e7765d1230ee6416413d6fcba2b999db6ce6))


### Bug Fixes

* **api:** bound the memory and disk an upload's processing may take ([1be317d](https://github.com/shoutory/shoutory/commit/1be317d9c4289a714afa34b8baf97f319fb61a8d))
* **api:** read a bot's connect word without a half-minute gap ([eb8f224](https://github.com/shoutory/shoutory/commit/eb8f224f2410b5b85dc96e558775a7516b7186e7))
* **e2e:** fix the shown version in the visual run so a release keeps its baselines ([4374d42](https://github.com/shoutory/shoutory/commit/4374d422a91532e814ce393cb3c2cf981aeb46b9))
* **e2e:** keep every sharded project after the founder project ([278349a](https://github.com/shoutory/shoutory/commit/278349a6c08aaf45cba5b10d962a68c540a357d9))
* **e2e:** let the fresh-code wait extend its test's timeout ([cf35b68](https://github.com/shoutory/shoutory/commit/cf35b6806e8f3564faff09a4229dde6b8e80f846))
* harden provider counting, faults, telemetry and outbound requests ([ff93ca1](https://github.com/shoutory/shoutory/commit/ff93ca1f3a944e37bdfb947790aa43799d9cc325))
* harden the ledger tick and the database and auth guards ([7a26a72](https://github.com/shoutory/shoutory/commit/7a26a728af33674a81776e3370507f634fdca1fe))
* **ledger:** publish due posts on time under load ([0f30353](https://github.com/shoutory/shoutory/commit/0f30353019f71fb07d4a3b281522010838e95226))
* **media:** send every video as its stripped copy, at the size it is shown ([ed7a1f4](https://github.com/shoutory/shoutory/commit/ed7a1f4e561b42b461ea27e5cc9dc96849413775))
* **posts:** stop a reschedule from sending a published post again ([6704df3](https://github.com/shoutory/shoutory/commit/6704df36264e44d2ebac330ba00256e42b606f7d))
* **web:** read React Aria strings in the chosen language ([87a7e85](https://github.com/shoutory/shoutory/commit/87a7e851e2e73b389301491bb40d3e35fde173e1))
* **web:** state the archive reason once per list and blame a template only when one was chosen ([4952abf](https://github.com/shoutory/shoutory/commit/4952abfa3ae3f78789f8be3bd266578d0104a377))


### Performance Improvements

* measure the queue under load and record the release baseline ([22abdb0](https://github.com/shoutory/shoutory/commit/22abdb0786834b002275e185c5e16f29861c83c0))

## 0.1.0 (2026-11-21)


### Features

* **api:** add redacting logs, the command entry and opt-in telemetry ([25e2cf3](https://github.com/shoutory/shoutory/commit/25e2cf354d24ca057a825879e99ef487feda7467))
* **api:** add the audit log rows, partition readiness and the owner read route ([734076c](https://github.com/shoutory/shoutory/commit/734076c773cc66e8e6e221fbdc09c9b826da27d2))
* **api:** add the HTTP skeleton with one error envelope ([8170ede](https://github.com/shoutory/shoutory/commit/8170ede43e68c8510376983759639d82fcd7f875))
* **api:** add the optional S3-compatible storage driver ([4fd10d7](https://github.com/shoutory/shoutory/commit/4fd10d77b05e4908c9d6208c662e1ff57a495736))
* **api:** add the sealed mail queue and key custody commands ([e5c840e](https://github.com/shoutory/shoutory/commit/e5c840e79441ec744197fb28b0c6e17528809d4b))
* **api:** add TOTP second factor, step-up, password reset and password policy ([0140e6f](https://github.com/shoutory/shoutory/commit/0140e6f254bbddc349a5290295d603e5e74b69b2))
* **api:** add workspace member and invitation routes ([b160a5b](https://github.com/shoutory/shoutory/commit/b160a5bcc9e57903367e4a476a00147a10609b5d))
* **api:** gate sign-up by the instance setting and add the instance admin routes ([7264391](https://github.com/shoutory/shoutory/commit/7264391b5fd4ed11cd00cb08540c756b26bd7717))
* **api:** list and create organizations and workspaces ([b81645b](https://github.com/shoutory/shoutory/commit/b81645b0c7585c69f8350aece639a1ecda26de3e))
* **api:** reach a workspace only through a minted scope ([c7d282b](https://github.com/shoutory/shoutory/commit/c7d282b7961741d265707b5806afd1a37821ea2d))
* **api:** run the job queue, outbox relay and worker role ([0c88845](https://github.com/shoutory/shoutory/commit/0c8884517becd2666573624cacc63c876ff27cfe))
* **api:** send queued mail with classes, one-click unsubscribe and a mail check ([1ca7a54](https://github.com/shoutory/shoutory/commit/1ca7a54d64c4c53ce2dcc0b39603287d8928c389))
* **api:** sign up, sign in and keep database sessions with Better-Auth ([e9e690f](https://github.com/shoutory/shoutory/commit/e9e690f31c7e2584769f12d26d0058ce9ad31895))
* **api:** store objects on the filesystem and add the storage check ([4e35061](https://github.com/shoutory/shoutory/commit/4e3506138d75b1eb120f5a03510cba956dba7c31))
* **auth:** require a code step-up for second-factor accounts ([4a74365](https://github.com/shoutory/shoutory/commit/4a74365ce36ae033369c4665c4c3cea71ed0d302))
* **core:** add the environment schema, key ring and sealed secret envelope ([fa87921](https://github.com/shoutory/shoutory/commit/fa87921498847399aac572c149c5772ed6a82b41))
* **db:** add feature flags, instance overrides and the instance admin definers ([b76ce8d](https://github.com/shoutory/shoutory/commit/b76ce8dac8931b211db257f07279607fa1755147))
* **db:** add invitations, member changes and the one-owner guard ([604e1dc](https://github.com/shoutory/shoutory/commit/604e1dccd41ff0ee8c73f7708322b40acd41d21b))
* **db:** add roles, the migration runner and the test harness ([50e6992](https://github.com/shoutory/shoutory/commit/50e6992a73bffbbf3620c2fc841e218f67efe6f9))
* **db:** add row security helpers and the tenant context ([6283367](https://github.com/shoutory/shoutory/commit/6283367e58629b9dea78813cd514f1996d3dc92b))
* **db:** add the access definers ([c71579c](https://github.com/shoutory/shoutory/commit/c71579c8188caf7fa8538a2bfdf016a37fa3d0eb))
* **db:** add the audit log, its chain head and the audit writers ([facd6e1](https://github.com/shoutory/shoutory/commit/facd6e1be744b31da265cf4254aa3dc56fe0fd9f))
* **db:** add the event outbox, retention purge and system context ([475ff93](https://github.com/shoutory/shoutory/commit/475ff938fb63a61d56fbf373c4d3a9bc21a09db9))
* **db:** add the identity, throttle and step-up data layer ([c6e5ceb](https://github.com/shoutory/shoutory/commit/c6e5ceba28d1883af1ee94d2d090396145546e12))
* **db:** add the tenancy tables, built-in roles and their row security ([d5818d6](https://github.com/shoutory/shoutory/commit/d5818d665036d05f7f30098fd6280b38b5ff864a))
* **docker:** ship the distroless image, the self-host compose file and the image smoke ([06032b0](https://github.com/shoutory/shoutory/commit/06032b0ea8cea2118bb5689cd1ffce407e44c528))
* **e2e:** prove a backup restores with a guide and a weekly drill ([d41c176](https://github.com/shoutory/shoutory/commit/d41c176626aacc4d047ab4ae9957b05587058ecf))
* **provider-sdk:** add the provider manifest, text counting and conformance kit ([7543b0b](https://github.com/shoutory/shoutory/commit/7543b0b0e7c105ecdd44a196f4f11450c0d6ab12))
* **release:** build, sign and attest multi-arch images from release tags ([fc4c91f](https://github.com/shoutory/shoutory/commit/fc4c91f3c093e8ca47252bba5e798d6074db34fb))
* serve the web app with a hashed CSP and add the web client, guard and UI kit core ([5e15e10](https://github.com/shoutory/shoutory/commit/5e15e10f1e96d9182dfde1bdc9345570858e38d4))
* **testkit:** add the simulator kit, fault matrix and fixture provider ([4b5f04a](https://github.com/shoutory/shoutory/commit/4b5f04ad90bd8cd1b6b9c36bc15f00b58b5014ce))
* **web:** add sign-up, email confirmation and password reset pages ([479933b](https://github.com/shoutory/shoutory/commit/479933b34d85d54bdc698d179c3e5fc4baa6ca5b))
* **web:** add the account security page ([964df39](https://github.com/shoutory/shoutory/commit/964df39c4b9077855b9be1bbdcdacd501814d248))
* **web:** add the admin frame, the feature flags screen and the sign-up switch ([6d541c2](https://github.com/shoutory/shoutory/commit/6d541c206c74eff011fd27efe013e073ac4af5e7))
* **web:** add the app shell with switchers, command palette and shell kit parts ([50abb8c](https://github.com/shoutory/shoutory/commit/50abb8caf0fa119c2865619b8d28060a543b8ac8))
* **web:** add the clients list, the workspace settings and the plan limits page ([2008359](https://github.com/shoutory/shoutory/commit/20083597ecaf67c7fe1bc50b7001aadd22be6f1e))
* **web:** add the first-run onboarding and the time-zone picker ([9fb78c8](https://github.com/shoutory/shoutory/commit/9fb78c8a221ca390d3683e21aaf882d4f41e0f3d))
* **web:** add the invitation page and the profile page ([df9ca54](https://github.com/shoutory/shoutory/commit/df9ca54624a31a6048ff1f82d536105f3f24f3a3))
* **web:** add the queue health, server checks and release screens for admins ([048b483](https://github.com/shoutory/shoutory/commit/048b4834e05bcba8009b15e9fdb9544a00ca720b))
* **web:** add the sign-in page, the second-factor challenge and the step-up dialog ([fdf2542](https://github.com/shoutory/shoutory/commit/fdf25425f2119e2c52c985a7031d0e5122f4f6b5))
* **web:** add the two-factor setup page ([07c1f4e](https://github.com/shoutory/shoutory/commit/07c1f4eaed723e44dcfbacddb0d31eec53604a67))
* **web:** add the web app with tokens, two languages and theme bootstrap ([9261f50](https://github.com/shoutory/shoutory/commit/9261f500d41200598f93bde597511bed3a1acbc9))
* **web:** add the workspace members page with roles, invitations and leave ([46145ac](https://github.com/shoutory/shoutory/commit/46145aca7607959ce9faf669fdf7addaf6855311))
* **web:** check every screen in a browser for UX, RTL pictures and layout shift ([f8d22f2](https://github.com/shoutory/shoutory/commit/f8d22f2b6102eaa072de946c9e5c6ef4acfec06d))


### Bug Fixes

* **api:** close the first set of milestone-close review findings ([1a80e38](https://github.com/shoutory/shoutory/commit/1a80e3865721e18afb5e6de72be7be294bde940f))
* **api:** load the template install in a clean checkout without a built dist ([a6e36de](https://github.com/shoutory/shoutory/commit/a6e36def8dbb20a9f9fb12307ef297e6affae25b))
* **e2e:** allow the breach check's lookup under the host's search domain ([c13f45a](https://github.com/shoutory/shoutory/commit/c13f45a597cf7894065cb2d72230aaf94558b621))
* **release:** keep versions below 1.0.0 until launch ([1deefaa](https://github.com/shoutory/shoutory/commit/1deefaad582540d30c185871d015b3ad9afa6c6c))
* **test:** print the global setup error instead of a source-map crash ([b1c283d](https://github.com/shoutory/shoutory/commit/b1c283d6f09c78dcc8378aec04b3f235442a6dc8))
* **web:** resolve workspace packages from source in the web test projects ([92a4547](https://github.com/shoutory/shoutory/commit/92a45475d9af0c708ac800e26faa3a6f1aeb4f84))


### Performance Improvements

* record the first idle-memory and latency baseline ([f62f1dd](https://github.com/shoutory/shoutory/commit/f62f1dd4719af89d49dc722ddc0957f894f9449b))

## Changelog

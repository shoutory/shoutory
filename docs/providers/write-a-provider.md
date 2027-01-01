# Write a provider

A provider is one folder: a manifest that says what the network can do, and an adapter that does it. The core never names a
provider; everything a network needs lives in its folder. `@shoutory/provider-sdk` is the package you write against, and its
conformance kit is how you check the result. Both packages are Apache-2.0, while the rest of this repository is AGPL-3.0.

## Install

```sh
npm install @shoutory/provider-sdk
```

The package needs Node.js 26 or later and brings `@shoutory/core`, `undici` and `zod` with it. Nothing else of the core is
published; the SDK only uses the four core entries listed below.

## The entries

Import only these entry points. An entry that is not in the table is not part of the package and may change at any time.

<!-- the entry table: the published-package test reads it -->

| Entry                        | What it gives you                                                                                                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `./adapter`                  | The `ProviderAdapter` interface your adapter implements, and the context it is called with                        |
| `./manifest`                 | The manifest schema: capabilities, limits, scopes, error maps and the settings a workspace may change             |
| `./result`                   | `ProviderResult` and `errorResult`: what every adapter call returns, including how sure you are the post went out |
| `./egress`                   | The egress client, the only way an adapter reaches the network                                                    |
| `./conformance`              | The conformance rows and `checkProviderFolder`, which rejects a folder that opens a connection itself             |
| `./conformance/fault-matrix` | The fault matrix: the answers a network can give and what your adapter must report for each                       |

`@shoutory/core` publishes `./net`, `./counting`, `./ledger/client` and `./crypto` for the SDK's own use.

The providers of this repository also import `@shoutory/core/media` (the shared rules about a file and a set of files) and
`@shoutory/provider-sdk/conformance/limits` (the rows that check declared limits). Both are internal: a provider folder
added to this repository may use them, but they are not in the published package and may change at any time.

The manifest must say `dailyCheck`: `true` reads each channel once a day to find a lost connection early. Turn it off
where that read costs money or counts against a tight quota; a channel is then checked only before a post is due.

## How a post looks

Every manifest must say `look`: how the network draws a post, so that a preview can draw it with neutral marks and no
logo, colour or name. Only `frame` is required. Give each other field where the network's own pages or source state it,
and leave it out where they do not: the preview then shows the neutral form (pictures as tiles, nothing cut). A number is
never bare: it is `{ value, source, checked }`.

| Field                     | What it declares                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------- |
| `frame`                   | `column`, `message`, `headed`, `picture_first`, `bubble`, `full_screen`, `pin` or `titled`            |
| `order`                   | The parts from the top down: `head`, `text`, `media`, `card`, `actions`                               |
| `avatar.shape`            | `round`, `square` or `none`                                                                           |
| `media.min`, `media.max`  | The narrowest and the widest a lone picture is drawn, as width over height                            |
| `media.grid`              | How several pictures stand together: `tiles`, `slides` or `stack`                                     |
| `media.most`              | The most pictures shown                                                                               |
| `card.ratio`              | The shape of a link card's picture, as width over height                                              |
| `card.place`              | `above_text` or `below_text`                                                                          |
| `card.only_without_media` | A post with a picture or a video shows no card                                                        |
| `actions`                 | How many marks stand under a post, 0 to 5                                                             |

## Files, warnings and follow-ups

Optional manifest fields, each left out where the network has no such thing:

| Field                    | What it declares                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `mediaTypes`             | The only file types the network takes. Without it, every type of a kind the capabilities name                    |
| `animationTypes`         | The types that go out moving and fall under `animatedMaxBytes`; others arrive still. Without it, all that move    |
| `filesInPrepare`         | The files are uploaded in `prepare`, so the commit sends none of their bytes                                     |
| `settingsInTextLimit`    | Settings whose text the network counts in the text limit of every message                                        |
| `warningSetting`         | The text setting that is the post's content warning; previews cover the post with it                             |
| `sensitiveSetting`       | The yes-or-no setting that marks the files as sensitive                                                          |
| `editSettings`           | The settings `edit` sends. An edit of a published post that changes any other setting is refused                 |
| `followUpsAreMessages`   | The network has no reply for a part or a first comment: each arrives as a message of its own                     |

In a result, `fileRefused` says the network's own answer lays a final refusal on a file of the post and nothing was posted
(`refusingFile` in `./result` sets it only then). `postOnlyWait` says a rate limit holds this post only. In the answer of a
media poll, `mediaPoll.resend` says the network gave the file up and takes it again.

The fault matrix takes two options for such networks: `filesInCommit` where a video is sent inside the commit, so there is
no upload to fail, and `unlinkedFollowUps` where follow-ups name no parent.

## The account's picture

The server keeps its own small copy of an account's picture. Where the network's address of it is one anyone may read,
answer it as `identity.avatar` at the connect and as `avatar` on the result of `inspect` (`null` where the account has
none); the server fetches it. Where the address holds a secret, as a bot token, never answer the address: implement
`picture` and answer the bytes, or an `ok` without them for an account with none.

## The id in a post's link

A person who confirms by hand that a post went out can give its link. Where the network's link holds the whole id of a
post, the adapter may read it with `externalIdOf(link, channel)`, and the post can then be edited and deleted. Answer an id
only for a link that names this channel (`linkPath` of `./adapter` takes one host apart), and nothing for any other. Leave
the method out where a link holds less than the id: an id is never guessed.

## One folder per provider

```
packages/providers/<id>/
  src/manifest.ts     the manifest, parsed with the manifest schema
  src/adapter.ts      the adapter
  src/simulator.ts    a simulator built from the network's official documentation
  src/conformance.ts  the answers your adapter is checked with
  test/contract/      the fault matrix, run against the simulator
```

A community provider is a pull request that adds this folder. Adapters are not loaded at run time from a package.

## Rules the kit checks

- **The network only through the egress client.** The adapter receives a `fetch` from its context. A direct `fetch`, a node
  network module, a `Resolver`, `undici`, an HTTP client package or a websocket in a non-test source file is a finding.
- **An error never carries an id.** A result built from an error answer has no `externalId` and no link, and never claims an
  effect it did not confirm. When the outcome is unclear, report a possible effect, never a success.
- **Every declared capability has a fault row.** The fault matrix reads the manifest, so declaring a capability the matrix
  cannot test fails the run.
- **Counts go through `countText`.** Character limits are never counted by hand.

## Check your folder

```ts
import { checkProviderFolder } from "@shoutory/provider-sdk/conformance";

const findings = checkProviderFolder("packages/providers/<id>");
// an empty list passes; each finding names the file and the kind of network use
```

Run the conformance rows and the fault matrix from your test files with your simulator, as the fixture provider does.

## How other tools do it

Postiz adds a provider as a class in a central list plus edits in two core files, and the class calls the global `fetch`:
there is no package, no kit and no control of where it connects. Mixpost keeps its providers in a hard-coded array with no
extension point. Neither publishes anything to write against.

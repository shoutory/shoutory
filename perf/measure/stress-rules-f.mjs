// The rules of the cases that each prove one fault the product has, or had: a name with no answer, a network that refuses
// for minutes, a post that ends its worker, a transaction left open, a receiver that never answers and posts in a line.
// A case whose fault is not mended yet is expected to miss its rows; each row says what the fault looks like.
import { rule, slow, when } from "./stress-row.mjs";

const LATE_SECONDS = 60;
// The longest wait after a refusal, and the second the worker takes to wake; the network's rate comes on top.
export const REFUSAL_SECONDS = 360 + 1;
const WORKER_STARTS = 3;
const SOCKETS_ONE = 8;
const SOCKETS_MANY = 32;
const SEEN_WAITING = 20;

// Where lateness is the only trace of a fault, the count and the time are one guarantee.
const inTime = (name, one) =>
  rule(name, [
    ...when(!(one.published >= one.asked), `${one.published} of ${one.asked} published`),
    ...when(!(one.latestSeconds <= LATE_SECONDS), `the latest took ${one.latestSeconds} s`),
  ]);

const allPublished = (one) => [
  rule("every other post was published", [
    ...when(!(one.published >= one.asked), `${one.published} of ${one.asked} published`),
    ...when(!Number.isFinite(one.latestSeconds), "how long the latest took was not recorded"),
  ]),
  slow(
    "every other post was published within 60 s",
    when(one.latestSeconds > LATE_SECONDS, `the latest took ${one.latestSeconds} s`),
  ),
];

const allMade = ({ asked, made }) =>
  rule("every event asked for was made", when(!(made >= asked), `${made} of ${asked} were made`));

const lostName = ({ others, connectTimeouts, probe, dnsAsked, delivered, events }) => [
  ...allPublished(others),
  allMade(events),
  rule("the probe was never refused", when(probe.refused !== 0, `${probe.refused} answers refused it`)),
  rule(
    "no attempt at a provider ran out of time to connect",
    when(connectTimeouts !== 0, `${connectTimeouts} attempts: the lookups of one name hold up every other`),
  ),
  rule("the probe was never answered 503", [
    ...when(!(probe.answered > 0), "the probe got no answer"),
    ...when(probe.unavailable > 0, `${probe.unavailable} answers were 503`),
  ]),
  rule("the DNS server was asked for the name", when(!dnsAsked, "its log does not name it")),
  rule("no delivery reached the name", when(delivered !== 0, `${delivered} were delivered`)),
];

const unrecorded = (unclaimed) =>
  when(unclaimed !== 0, `${unclaimed ?? "an unrecorded number of"} sends have no recorded claim`);

const refused = ({ posts, overRate, unclaimed, plantedRefusedAgain, mostRefusals }) => [
  rule("no post ended failed and no refused post was left", [
    ...when(posts.failed !== 0, `${posts.failed} failed: a network that refuses for minutes ends posts`),
    ...when(posts.left !== 0, `${posts.left ?? "an unrecorded number of"} refused posts were left`),
  ]),
  rule("every post was published after its refusals", [
    ...when(!(posts.published >= posts.asked), `${posts.published} of ${posts.asked} published`),
    ...when(
      !(Number.isFinite(posts.secondsAfterRefusals) && Number.isFinite(posts.rateSeconds)),
      `${posts.secondsAfterRefusals} s after them, the rate's part ${posts.rateSeconds ?? "not recorded"}`,
    ),
  ]),
  slow(
    "every post was published within 361 s and the network's rate of its due time and its channel's last refusal",
    when(
      posts.secondsAfterRefusals > REFUSAL_SECONDS + posts.rateSeconds,
      `${posts.secondsAfterRefusals} s after them, the rate's part ${posts.rateSeconds}`,
    ),
  ),
  rule("the network was never sent more than its rate", [
    ...when(overRate !== 0, `${overRate} sends over it`),
    ...unrecorded(unclaimed),
  ]),
  rule(
    "a post with four refusals was refused once more",
    when(!(plantedRefusedAgain > 0), "none was, so the fifth refusal was not tried"),
  ),
  rule("one post was refused three times", when(!(mostRefusals >= 3), `${mostRefusals} times at most`)),
];

const endsWorker = ({ startsAfterUpload, marked, others }) => [
  rule(
    "the worker started anew after each held upload",
    when(!(startsAfterUpload >= WORKER_STARTS), `${startsAfterUpload} starts`),
  ),
  rule("the marked post ended failed and was claimed no more", [
    ...when(marked.state !== "failed", `it is ${marked.state}: a post that ends its worker is taken again`),
    ...when(marked.claimedAfter !== 0, `claimed ${marked.claimedAfter} more times`),
    ...when(marked.reason !== "worker_stopped", `its reason is ${marked.reason ?? "not recorded"}`),
  ]),
  rule("every other post was published once", [
    ...when(!(others.published >= others.asked), `${others.published} of ${others.asked} published`),
    ...when(others.twice !== 0, `${others.twice} were received twice`),
  ]),
];

const openTransaction = ({ xidListed, posts, lagShown, uploads, lockLogged, partitions }) => [
  rule("the open transaction was listed with its id", when(!xidListed, "it was not")),
  inTime("every post was published on time", posts),
  rule("the status page showed the outbox lag", when(!lagShown, "it never did")),
  rule("every upload was ready", [
    ...when(!(uploads.ready >= uploads.asked), `${uploads.ready} of ${uploads.asked} ready`),
    ...when(!Number.isFinite(uploads.latestSecondsAfter), "how long the latest took was not recorded"),
  ]),
  slow(
    "every upload was ready within 60 s of its end",
    when(uploads.latestSecondsAfter > LATE_SECONDS, `the latest ${uploads.latestSecondsAfter} s after`),
  ),
  rule(
    "the worker logged the lock it could not take",
    when(!lockLogged, "its log holds no refused lock of that job"),
  ),
  rule(
    "the dropped partitions were made again",
    when(
      !(partitions.dropped > 0 && partitions.made >= partitions.dropped),
      `${partitions.made} of ${partitions.dropped}`,
    ),
  ),
];

const hangingReceiver = ({ sockets, signed, events }) => [
  allMade(events),
  rule(
    "the hanging receiver held its sockets",
    when(
      !(sockets.one >= SOCKETS_ONE && sockets.many >= SOCKETS_MANY),
      `${sockets.one} for one workspace, ${sockets.many} for ten`,
    ),
  ),
  rule("every signed event arrived within 60 s", [
    ...when(!(signed.received >= signed.asked), `${signed.received} of ${signed.asked} arrived`),
    ...when(
      !(signed.latestSeconds <= LATE_SECONDS),
      `the latest took ${signed.latestSeconds} s: one workspace's receiver takes every sender`,
    ),
  ]),
  rule("every delivery was signed", when(signed.unsigned !== 0, `${signed.unsigned} were not`)),
];

const lineShort = (one) =>
  !(
    one.published >= one.asked &&
    one.missed === 0 &&
    Number.isFinite(one.lastSeconds) &&
    Number.isFinite(one.limitSeconds)
  );
const lineLate = (one) => one.lastSeconds > one.limitSeconds + LATE_SECONDS;
const lineSaid = (one) => `${one.published} of ${one.asked}, ${one.missed} missed, ${one.lastSeconds} s`;

// One rule over both lines, which names each line that broke it.
const perLine = (name, lines, broken, said, verdict = rule) =>
  verdict(
    name,
    lines.filter(broken).map((one) => `${one.name}: ${said(one)}`),
  );

const lined = ({ lines, others }) => [
  perLine(
    "twenty posts were seen waiting in each line",
    lines,
    (one) => !(one.seenWaiting >= SEEN_WAITING),
    (one) => `${one.seenWaiting}`,
  ),
  perLine(
    "each line went out in the order it fell due",
    lines,
    (one) => one.outOfOrder !== 0,
    (one) => `${one.outOfOrder} out of order`,
  ),
  perLine(
    "no line went above the network's rate",
    lines,
    (one) => one.overRate !== 0 || one.unclaimed !== 0,
    (one) => [`${one.overRate} sends over it`, ...unrecorded(one.unclaimed)].join(", "),
  ),
  perLine("each line sent every post", lines, lineShort, lineSaid),
  perLine("each line's last post was in time", lines, lineLate, lineSaid, slow),
  inTime("the posts of other channels were not held up", others),
];

const oneHeld = ({ held, others }) => [
  rule("the commit was still held when the last was out", when(!held, "it was not")),
  ...allPublished(others),
];

/** Each case's own rows, by the case's name. */
export const FAULT_RULES = {
  F1: lostName,
  F2: refused,
  F3: endsWorker,
  F4: openTransaction,
  F5: hangingReceiver,
  F6: lined,
  F7: oneHeld,
};

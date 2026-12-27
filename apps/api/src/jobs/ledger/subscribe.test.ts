import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PublishSubscription, subscribePublish } from "./subscribe.js";

// What the queue holds: each entry is one post, and its promise ends when the send of it does. `claimMs` is how long
// the look that wins a post takes to answer; an empty look answers at once.
const world = vi.hoisted(() => ({ waiting: [] as Promise<void>[], taken: 0, sent: 0, claimMs: 0 }));
vi.mock("./turn.js", () => ({
  runTurn: async () => {
    const post = world.waiting.shift();
    if (post === undefined) return { kind: "idle" };
    world.taken += 1;
    if (world.claimMs > 0) await new Promise((resolve) => setTimeout(resolve, world.claimMs));
    await post;
    world.sent += 1;
    return { kind: "moved" };
  },
}));

const quick = () => Promise.resolve();
function hungCommit() {
  let release: () => void = () => undefined;
  const post = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { post, release };
}

// One wake-up's job over a network whose manifest runs four senders.
async function job() {
  let run: () => Promise<void> = quick;
  const boss = {
    work: async (_queue: string, _options: unknown, handler: () => Promise<void>) => {
      run = handler;
    },
    send: vi.fn(async () => "job"),
  };
  const logger = { error: vi.fn() };
  await subscribePublish({
    boss,
    registry: {
      manifests: [{ id: "net", concurrency: 4 }],
      queueNames: () => ({ publish: "publish.net" }),
    },
    adapters: { net: {} },
    logger,
    closing: new AbortController().signal,
  } as unknown as PublishSubscription);
  let ended = false;
  const done = run().then(() => {
    ended = true;
  });
  return { boss, logger, done, ended: () => ended, again: () => run() };
}
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  Object.assign(world, { waiting: [], taken: 0, sent: 0, claimMs: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a publish job while one send hangs", () => {
  it("a sender that finds nothing looks again each second, so a post that falls due meanwhile goes out", async () => {
    const hung = hungCommit();
    world.waiting.push(hung.post);
    const running = await job();
    await seconds(10);
    world.waiting.push(quick(), quick());
    await seconds(1);
    expect(world.sent).toBe(2);
    hung.release();
    await seconds(2);
    await running.done;
  });

  it("the others keep looking while the winning look has not answered yet", async () => {
    const hung = hungCommit();
    world.claimMs = 50;
    world.waiting.push(hung.post);
    const running = await job();
    await seconds(10);
    world.waiting.push(quick());
    await seconds(2);
    expect(world.sent).toBe(1);
    hung.release();
    await seconds(4);
    await running.done;
  });

  it("the cap of turns does not stop the free senders while another is in a turn", async () => {
    const hung = hungCommit();
    world.waiting.push(hung.post, ...Array.from({ length: 40 }, quick));
    const running = await job();
    await seconds(2);
    expect(world.sent).toBe(40);
    hung.release();
    await seconds(2);
    await running.done;
  });

  it("after 5 minutes the job takes nothing new, and wakes the queue again when it ends", async () => {
    const hung = hungCommit();
    world.waiting.push(hung.post);
    const running = await job();
    await seconds(301);
    world.waiting.push(quick());
    await seconds(5);
    expect(world.taken).toBe(1);
    hung.release();
    await seconds(2);
    await running.done;
    expect(running.boss.send).toHaveBeenCalledWith("publish.net", {}, expect.anything());
  });
});

describe("a publish job when a turn throws beside a held send", () => {
  it("is logged and its sender looks again, so the next posts do not wait for the held one", async () => {
    const hung = hungCommit();
    world.waiting.push(hung.post);
    const running = await job();
    const outcome = running.done.catch(() => undefined);
    await seconds(10);
    const broken = Promise.reject(new Error("turn failed"));
    broken.catch(() => undefined);
    world.waiting.push(broken);
    await seconds(1);
    // Three senders are free; each of them may be the one that takes the failing turn, and each must go on.
    const more = Array.from({ length: 3 }, hungCommit);
    world.waiting.push(...more.map((one) => one.post));
    await seconds(2);
    expect(world.waiting.length).toBe(0);
    expect(running.logger.error).toHaveBeenCalledWith(expect.anything(), expect.any(String));
    for (const one of more) one.release();
    hung.release();
    await seconds(5);
    await outcome;
  });
});

describe("a failed publish job whose wake-up is refused", () => {
  it("fails with the turn's error and logs the refused wake-up", async () => {
    const hung = hungCommit();
    world.waiting.push(hung.post.then(() => Promise.reject(new Error("turn failed"))));
    const running = await job();
    running.boss.send.mockRejectedValue(new Error("wake send refused"));
    const failed = expect(running.done).rejects.toThrow("turn failed");
    // Past the job's time the free senders leave with work that may be left, which asks for the wake-up.
    await seconds(301);
    hung.release();
    await seconds(2);
    await failed;
    expect(running.boss.send).toHaveBeenCalledOnce();
    expect(running.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ message: "wake send refused" }) }),
      expect.any(String),
    );
  });
});

describe("when a publish job ends", () => {
  // One sender finds nothing while the others sleep, then as many posts as there are senders fall due, their sends
  // held: a job that had only lost that sender would take three of them and stay open with a sender short.
  it("the first sender that finds nothing with none in a turn ends the job for all of them", async () => {
    const hung = hungCommit();
    world.waiting.push(hung.post);
    const running = await job();
    await seconds(10);
    hung.release();
    await seconds(0);
    const sends = Array.from({ length: 4 }, hungCommit);
    world.waiting.push(...sends.map((one) => one.post));
    await seconds(1);
    expect([running.ended(), world.waiting.length]).toEqual([true, 4]);
    const next = running.again();
    await seconds(1);
    expect(world.waiting.length).toBe(0);
    for (const one of sends) one.release();
    await seconds(5);
    await next;
    expect(running.boss.send).not.toHaveBeenCalled();
  });

  it("a turn that fails leaves no sender counted busy, so the job ends and fails", async () => {
    const hung = hungCommit();
    world.waiting.push(hung.post.then(() => Promise.reject(new Error("turn failed"))));
    const running = await job();
    const failed = expect(running.done).rejects.toThrow("turn failed");
    await seconds(3);
    hung.release();
    await seconds(2);
    await failed;
  });

  it("the job ends once no sender has a post in hand: senders that only look do not keep each other", async () => {
    const hung = hungCommit();
    world.waiting.push(hung.post);
    const running = await job();
    await seconds(10);
    expect(running.ended()).toBe(false);
    hung.release();
    // Senders that look in the same moment leave one by one: no more than a second for each.
    await seconds(4);
    expect(running.ended()).toBe(true);
    expect(running.boss.send).not.toHaveBeenCalled();
  });
});

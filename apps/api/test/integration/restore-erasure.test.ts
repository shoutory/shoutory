import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { addMember, erasePerson, startApi } from "../support/restore-api.js";
import { relayAll, restoreInstanceWorld, type World } from "../support/restore-world.js";

vi.mock("@shoutory/provider-registry", async () =>
  (await import("../support/restore-mocks.js")).fixtureProviders(),
);
vi.mock("../../src/channels/provider-egress.js", () => ({ providerEgress: () => () => fetch }));

const ROW_MS = 120_000;

const accountRows = (world: World, userId: string) =>
  world.rows('SELECT id FROM auth."user" WHERE id = $1', [userId]);

it(
  "a person erased after the backup stays erased when the database and the media volume are both restored",
  async () => {
    const world = await restoreInstanceWorld();
    const mediaCopy = join(world.dirs.media, "..", "media-backup");
    try {
      const workspace = await world.seed.workspace();
      const person = await addMember(world, workspace, "editor");
      const avatar = `users/${person.userId}/avatar.webp`;
      const media = createFsDriver(world.dirs.media);
      await media.put(avatar, new Blob(["webp"]).stream(), 100);
      await relayAll(world);
      await world.backup();
      await cp(world.dirs.media, mediaCopy, { recursive: true });

      const live = await startApi(world);
      await erasePerson(world, live, person);
      await live.stop();
      expect(await accountRows(world, person.userId)).toEqual([]);

      // Both go back to the backup; the ledger has a volume of its own and goes on.
      await world.putBack();
      await rm(world.dirs.media, { recursive: true, force: true });
      await cp(mediaCopy, world.dirs.media, { recursive: true });
      expect(await accountRows(world, person.userId)).toHaveLength(1);
      const restored = await world.restore();
      expect(restored.exitCode, restored.err.join("\n")).toBe(0);
      expect(await accountRows(world, person.userId)).toEqual([]);
      expect((await media.list(`users/${person.userId}/`)).keys).toEqual([]);
    } finally {
      await world.close();
    }
  },
  ROW_MS,
);

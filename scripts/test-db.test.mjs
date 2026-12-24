import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { down, ROLE_ROWS, up } from "./test-db.mjs";

const HERE = "/checkout-1";

// Answers each docker call the script makes and records it. `owner` is the label of an existing container: null when
// there is none, "" when it carries no label.
function docker({ owner = null, roles = ROLE_ROWS, ready = true } = {}) {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    if (args[0] === "container") {
      if (owner !== null) return { status: 0, stdout: `${owner}\n` };
      return { status: 1, stdout: "", stderr: "Error response from daemon: No such container: x\n" };
    }
    if (args.includes("pg_isready")) return { status: ready ? 0 : 1, stdout: "" };
    if (args.includes("psql")) return { status: 0, stdout: `${roles.join("\n")}\n` };
    return { status: 0, stdout: "" };
  };
  const did = (verb) => calls.filter((args) => args[0] === verb);
  return { run, did };
}

const io = (fake) => ({ run: fake.run, root: HERE, sleep: () => Promise.resolve() });

const FOREIGN = [
  ["no label", ""],
  ["another checkout's label", "/checkout-2"],
];

for (const [title, owner] of FOREIGN) {
  test(`a container with ${title} is neither started, read nor removed`, async () => {
    const fake = docker({ owner });
    await assert.rejects(up(io(fake)), /did not start/);
    assert.throws(() => down(io(fake)), /did not start/);
    assert.deepEqual(
      ["run", "start", "exec", "rm"].flatMap((verb) => fake.did(verb)),
      [],
    );
  });
}

test("up starts a labelled database on the loopback address and prints what the tests read", async () => {
  const fake = docker();
  const lines = await up(io(fake));
  const [started] = fake.did("run");
  assert.ok(started.includes(`shoutory.test-db=${HERE}`));
  assert.ok(started.includes("127.0.0.1:5432:5432"));
  assert.match(started.join(" "), /postgres:18\.[\w.-]+@sha256:[0-9a-f]{64}/);
  const names = lines.map((line) => line.match(/^export (\w+)=\S+$/)?.[1]);
  for (const role of ["OWNER", "APP", "WORKER", "AUTH", "READONLY"]) {
    assert.ok(names.includes(`SHOUTORY_DATABASE_URL_${role}`), role);
  }
  assert.ok(names.includes("SHOUTORY_TEST_ADMIN_URL"));
});

test("up starts this checkout's own container again instead of making a second one", async () => {
  const fake = docker({ owner: HERE });
  await up(io(fake));
  assert.equal(fake.did("run").length, 0);
  assert.equal(fake.did("start").length, 1);
});

const BAD_ROLES = [
  ["a role is missing", ROLE_ROWS.slice(1)],
  [
    "a role bypasses row security",
    ROLE_ROWS.map((row) => row.replace("shoutory_app|t|f|f", "shoutory_app|t|f|t")),
  ],
  ["no role was made", [""]],
];

for (const [title, roles] of BAD_ROLES) {
  test(`up fails when ${title}`, async () => {
    await assert.rejects(up(io(docker({ roles }))), /roles/);
  });
}

test("up fails when the database never answers", async () => {
  await assert.rejects(up(io(docker({ ready: false }))), /did not answer/);
});

const NO_DOCKER = [
  ["off", { status: 1, stdout: "", stderr: "failed to connect to the docker API" }, /failed to connect/],
  ["missing", { status: null, error: new Error("spawnSync docker ENOENT") }, /ENOENT/],
];

for (const [title, answer, said] of NO_DOCKER) {
  test(`up and down fail and say so when Docker is ${title}`, async () => {
    const none = { run: () => answer };
    await assert.rejects(up(io(none)), said);
    assert.throws(() => down(io(none)), said);
  });
}

test("a failed command also prints false, so a line that evals its output stops there", () => {
  const script = fileURLToPath(new URL("./test-db.mjs", import.meta.url));
  const done = spawnSync(process.execPath, [script, "sideways"], { encoding: "utf8" });
  assert.equal(done.status, 1);
  assert.equal(done.stdout, "false\n");
  assert.match(done.stderr, /usage/);
});

test("down removes this checkout's container with its data, and is quiet when there is none", () => {
  const fake = docker({ owner: HERE });
  down(io(fake));
  assert.deepEqual(fake.did("rm")[0].slice(0, 3), ["rm", "-f", "-v"]);
  const none = docker();
  down(io(none));
  assert.equal(none.did("rm").length, 0);
});

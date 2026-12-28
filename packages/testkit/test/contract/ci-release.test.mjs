import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (file) => readFileSync(join(root, file), "utf8");
const json = (file) => JSON.parse(read(file));
const workflow = (name) => parse(read(`.github/workflows/${name}`));
const steps = (job) => job.steps ?? [];
const runs = (job) => steps(job).map((step) => step.run ?? "");
const usesOf = (job, action) => steps(job).find((step) => (step.uses ?? "").startsWith(`${action}@`));
const list = (value) => [value ?? []].flat();

// Core is listed first: within one release it is published before the SDK that depends on it.
const NPM = [
  "packages/core",
  "packages/provider-sdk",
  "packages/cli",
  "packages/sdk-node",
  "integrations/n8n",
];
const PUBLISHED = [...NPM, "packages/sdk-python"];
const versionOf = (path) =>
  path === "packages/sdk-python"
    ? /^version = "([^"]+)"/m.exec(read(`${path}/pyproject.toml`))[1]
    : json(`${path}/package.json`).version;

const PINS = {
  "actions/checkout": "3d3c42e5aac5ba805825da76410c181273ba90b1",
  "actions/setup-node": "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
  "pnpm/action-setup": "73e46992e05b19abd31f2f3c20e0e7370d762115",
  "googleapis/release-please-action": "668c1de704f17c706ec89857d41bc761a4835d9a",
  "actions/upload-artifact": "cf430e030ddbb5b0abf93d22962f4752f3646cd9",
  "actions/download-artifact": "9000827ccba6bdab643e8b6fd33ac0654aef8333",
  "docker/setup-buildx-action": "f87e5991a6d7451dcb8d9637bfbc97413f497069",
  "docker/login-action": "8aa5831fb8d48d8f76594c7ddde61ae58019f550",
  "docker/build-push-action": "c3c9e263c25d99ce0380d002d59b67737d91b0dc",
  "sigstore/cosign-installer": "881c63bd87e38389154debd8331404ce7ca8a3ab",
  "anchore/sbom-action": "dfcb83b97731532d72be422cbc51ee64adb6fd56",
  "actions/attest-build-provenance": "4d101475d8b20a2381f78447822ac1eab6504dd8",
  "actions/setup-python": "6d4fd22b20465ccc0f7354476588e8df7c9ca0e0",
  "pypa/gh-action-pypi-publish": "7245906fb61fa33a13554f9d5fb856fe61758086",
};

test("the release tool runs only by hand, picks its config pair by ref and tags without a component", () => {
  const release = workflow("release.yml");
  assert.deepEqual(release.on, { workflow_dispatch: null });
  const action = usesOf(release.jobs["release-please"], "googleapis/release-please-action");
  for (const input of ["config-file", "manifest-file"]) {
    assert.match(String(action.with[input]), /github\.ref_name/, `${input} is not chosen by the ref`);
  }
  const config = json("release-please-config.json");
  assert.equal(config["release-type"], "node");
  assert.equal(config["include-component-in-tag"], false);
  const manifest = json(".release-please-manifest.json");
  assert.equal(manifest["."], json("package.json").version);
  for (const path of PUBLISHED) {
    assert.equal(manifest[path], versionOf(path), `${path}: manifest version`);
  }
  assert.equal(config.packages["packages/sdk-python"]["release-type"], "python");
  assert.equal(config.packages["packages/sdk-python"].component, "sdk-python");
  // The manifest and the config of each channel list the same paths. Packages are released from main only: the beta
  // channel lists the root alone, because the publish run accepts only a tag on main. A package tag never starts with
  // `v`, so the image build of release.yml never starts on one.
  for (const [configFile, manifestFile, paths] of [
    ["release-please-config.json", ".release-please-manifest.json", [".", ...PUBLISHED]],
    ["release-please-config.beta.json", ".release-please-manifest.beta.json", ["."]],
  ]) {
    const { packages } = json(configFile);
    assert.deepEqual(Object.keys(packages).sort(), Object.keys(json(manifestFile)).sort(), configFile);
    assert.deepEqual(Object.keys(packages).sort(), [...paths].sort(), configFile);
    for (const path of paths.filter((one) => one !== ".")) {
      assert.equal(packages[path]["include-component-in-tag"], true, `${configFile} ${path}`);
      assert.match(packages[path].component, /^(?!v)[a-z][a-z0-9-]*$/, `${configFile} ${path}: tag prefix`);
    }
  }
});

test("both configs mark releases as prereleases, only beta changes the version, and the beta manifest exists", () => {
  const beta = json("release-please-config.beta.json");
  assert.equal(beta.prerelease, true);
  assert.equal(beta["prerelease-type"], "beta");
  const main = json("release-please-config.json");
  assert.equal(main.prerelease, true);
  assert.equal(main["prerelease-type"], undefined, "a suffix would change the version number");
  assert.equal(main.versioning, undefined, "the prerelease strategy would change the version number");
  assert.equal(typeof json(".release-please-manifest.beta.json")["."], "string");
});

test("the release-please job runs only on main or beta and starts this workflow on the tag it made", () => {
  const job = workflow("release.yml").jobs["release-please"];
  assert.equal(job.permissions.actions, "write");
  assert.ok("release_created" in job.outputs && "tag_name" in job.outputs, "no outputs");
  // Only a manual run on main or beta opens release pull requests; a tag run, or a manual run on any other ref, does not.
  assert.match(job.if ?? "", /github\.ref_name == 'main'/, "main is not named");
  assert.match(job.if, /github\.ref_name == 'beta'/, "beta is not named");
  assert.doesNotMatch(job.if, /!=|!startsWith/, "the job is kept off refs by exclusion");
  const last = steps(job).find((step) => /gh workflow run release\.yml --ref /.test(step.run ?? ""));
  assert.match(last.if ?? "", /release_created/);
  assert.doesNotMatch(last.run, /\$\{\{/, "the tag is in the script text");
  assert.match(JSON.stringify(last.env ?? {}), /tag_name/, "the tag does not arrive through env");

  // Each released package path gets its own publish run on its own tag, core before the SDK, tags through env.
  const dispatch = steps(job).find((step) =>
    /gh workflow run publish-packages\.yml --ref /.test(step.run ?? ""),
  );
  assert.ok(dispatch, "no step starts the package publish run");
  assert.doesNotMatch(dispatch.run, /\$\{\{/, "an output is in the script text");
  assert.match(
    JSON.stringify(dispatch.env ?? {}),
    /steps\.release\.outputs/,
    "the tags do not arrive through env",
  );
  assert.match(dispatch.run, /paths_released/, "the loop is not over the released paths");
  for (const path of PUBLISHED) assert.ok(dispatch.run.includes(path), `${path} is never dispatched`);
  assert.match(
    dispatch.run,
    /packages\/sdk-python \]; then\s+gh workflow run publish-python\.yml --ref "\$tag"/,
  );
  assert.ok(
    dispatch.run.indexOf("packages/core") < dispatch.run.indexOf("packages/provider-sdk"),
    "the SDK is dispatched before core",
  );
});

test("only the image job holds id-token: it needs build, runs in release and has exactly four permissions", () => {
  const { jobs } = workflow("release.yml");
  for (const [id, job] of Object.entries(jobs)) {
    assert.equal(job.permissions?.["id-token"] === "write", id === "image", `${id}: id-token`);
  }
  const image = jobs.image;
  assert.equal(image.environment, "release");
  assert.deepEqual(list(image.needs), ["build", "source"]);
  assert.deepEqual(image.permissions, {
    contents: "read",
    packages: "write",
    "id-token": "write",
    attestations: "write",
  });
  // The package publish keeps the same split: the job that builds holds no identity, the job that publishes
  // holds nothing else and runs only on the packaged tarball.
  const { pack, publish } = workflow("publish-packages.yml").jobs;
  assert.equal(pack.permissions?.["id-token"], undefined, "pack: id-token");
  assert.deepEqual(pack.permissions, { contents: "read" });
  assert.ok(
    runs(pack).some((text) => /pnpm install --frozen-lockfile --ignore-scripts/.test(text)),
    "pack: scripts run",
  );
  assert.ok(!runs(pack).some((text) => /npm publish/.test(text)), "pack publishes");
  assert.deepEqual(publish.permissions, { "id-token": "write" });
  assert.equal(publish.environment, "release");
  assert.deepEqual(list(publish.needs), ["pack"]);
  assert.deepEqual(list(pack.needs), ["green"]);
  assert.ok(
    usesOf(pack, "actions/upload-artifact") && usesOf(publish, "actions/download-artifact"),
    "no tarball hand-over",
  );
  publishChecksAndSends();
});

// The publish job checks main, the npm version and core before it publishes the tarball, with provenance and no token.
function publishChecksAndSends() {
  const publish = workflow("publish-packages.yml").jobs.publish;
  const at = (pattern) => runs(publish).findIndex((text) => pattern.test(text));
  const ancestor = at(/git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/);
  const version = at(/npm --version/);
  const exists = at(/npm view "@shoutory\/core@/);
  const send = at(/npm publish "\$TARBALL"/);
  assert.ok(
    ancestor >= 0 && version > ancestor && exists > version && send > exists,
    "a check is missing or out of order",
  );
  assert.match(runs(publish)[version], /11\.5\.1/);
  // The tarball must be the one the tag names: the tag's version and the packed name and version are compared.
  const named = at(/"\$\{TAG##\*-v\}" = "\$VERSION"/);
  assert.ok(named >= 0 && named < ancestor, "the tarball is not compared with the tag");
  // Its published name comes from the table through the pack job: not every package is under one scope.
  assert.match(runs(publish)[named], /\$NAME@\$VERSION/);
  assert.doesNotMatch(runs(publish)[named], /shoutory[-/]\$PACKAGE/, "the name is made from the folder");
  assert.match(String(publish.env?.NAME), /needs\.pack\.outputs\.name/);
  assert.match(
    String(workflow("publish-packages.yml").jobs.pack.outputs.name),
    /steps\.resolve\.outputs\.name/,
  );
  // The job holds the publish identity, so it runs no repository code and installs nothing.
  for (const text of runs(publish)) {
    assert.doesNotMatch(
      text,
      /\b(?:pnpm|npx|corepack|yarn)\b|\bnpm (?:install|ci|i|exec|run)\b/,
      "it runs a package manager",
    );
    assert.doesNotMatch(text, /(?:^|\s)\.\/|\bscripts\/|\bnode\s+\S+\.m?js\b/, "it runs a repository script");
  }
  assert.match(runs(publish)[send], /--provenance/);
  // Only stable versions from main publish, so there is one dist-tag and no beta branch.
  assert.match(runs(publish)[send], /--tag latest/);
  assert.doesNotMatch(runs(publish).join("\n"), /DIST_TAG|beta/, "a beta path exists");
  const text = read(".github/workflows/publish-packages.yml");
  assert.doesNotMatch(text, /secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|registry-url/, "a token is in the workflow");
  assert.deepEqual(workflow("publish-packages.yml").on, { workflow_dispatch: null });
  assert.deepEqual(workflow("publish-packages.yml").permissions, {});
}

test("the build job pushes each architecture by digest on its native runner, with no emulation and no id-token", () => {
  const build = workflow("release.yml").jobs.build;
  assert.equal(build["runs-on"], "${{ matrix.runner }}");
  assert.deepEqual([...build.strategy.matrix.runner].sort(), ["ubuntu-24.04", "ubuntu-24.04-arm"]);
  assert.deepEqual([...build.strategy.matrix.target].sort(), ["debug", "nonroot"]);
  assert.deepEqual(build.permissions, { contents: "read", packages: "write" });
  const push = usesOf(build, "docker/build-push-action");
  assert.match(String(push.with.outputs), /push-by-digest=true/);
  assert.equal(push.with.provenance, false);
  assert.equal(push.with.sbom, false);
  assert.ok(!steps(build).some((step) => (step.uses ?? "").includes("setup-qemu")), "QEMU in the build");
});

test("every action in release.yml and nightly.yml is the pinned commit; cosign and syft come in as inputs", () => {
  for (const name of ["release.yml", "nightly.yml", "publish-packages.yml", "publish-python.yml"]) {
    for (const job of Object.values(workflow(name).jobs)) {
      for (const step of steps(job).filter((one) => one.uses)) {
        const [action, ref] = step.uses.split("@");
        assert.equal(ref, PINS[action], `${name}: ${step.uses}`);
      }
    }
  }
  const image = workflow("release.yml").jobs.image;
  assert.equal(usesOf(image, "sigstore/cosign-installer").with["cosign-release"], "v3.1.6");
  assert.equal(usesOf(image, "anchore/sbom-action").with["syft-version"], "v1.56.0");
  const text = read(".github/workflows/release.yml");
  for (const unpinned of ["attest-sbom", "metadata-action", "setup-qemu"]) {
    assert.ok(!text.includes(unpinned), unpinned);
  }
});

test("the FFmpeg source is attached after a green commit, by a job that may only write the release", () => {
  const job = workflow("release.yml").jobs.source;
  assert.ok(job, "no source job");
  assert.deepEqual(list(job.needs), ["green"]);
  assert.deepEqual(job.permissions, { contents: "write" });
  assert.ok(job["timeout-minutes"] >= 20, "no room for three downloads");
  assert.equal(usesOf(job, "actions/checkout").with["persist-credentials"], false);
  const step = steps(job).find((one) => /release-ffmpeg\.mjs/.test(one.run ?? ""));
  assert.doesNotMatch(step.run, /\$\{\{/, "a value is in the script text");
  assert.equal(step.env.TAG, "${{ github.ref_name }}");
  assert.match(step.run, /^set -euo pipefail$/m);
  const at = (text) => step.run.indexOf(text);
  assert.ok(at("release-ffmpeg.mjs assets") >= 0, "nothing is fetched");
  assert.ok(at("release-ffmpeg.mjs assets") < at('gh release upload "$TAG"'), "uploaded unchecked");
  assert.match(step.run, /gh release upload "\$TAG" .*--clobber/);
  assert.ok(at("release-ffmpeg.mjs notes") < at('gh release edit "$TAG" --notes-file'));
});

test("the upgrade-note script runs before any build step and gets the tag through env, never inline", () => {
  const build = workflow("release.yml").jobs.build;
  const at = steps(build).findIndex((step) => (step.run ?? "").includes("upgrade-note.mjs"));
  assert.ok(at >= 0, "the build job never runs the upgrade-note script");
  const first = steps(build).findIndex((step) => (step.uses ?? "").startsWith("docker/build-push-action@"));
  assert.ok(at < first, "the upgrade-note script must run before the first build step");
  assert.doesNotMatch(steps(build)[at].run, /\$\{\{/);
  assert.match(JSON.stringify(steps(build)[at].env ?? {}), /github\.ref_name/);
});

test("the sign step addresses the digest, never a tag, and a cosign verify step follows with the release identity and issuer", () => {
  const image = steps(workflow("release.yml").jobs.image);
  const sign = image.findIndex((step) => /cosign sign\b/.test(step.run ?? ""));
  assert.ok(sign >= 0, "no cosign sign step");
  assert.match(image[sign].run, /cosign sign[^\n]*@"?\$\{?DIGEST/);
  assert.doesNotMatch(image[sign].run, /cosign sign[^\n]*:"?\$\{?TAG/);
  const verify = image.findIndex((step, at) => at > sign && /cosign verify\b/.test(step.run ?? ""));
  assert.ok(verify > sign, "no cosign verify step after the sign step");
  const text = image[verify].run;
  assert.match(text, /--certificate-identity[^\n]*release\.yml/);
  assert.match(text, /--certificate-oidc-issuer[ =]"?https:\/\/token\.actions\.githubusercontent\.com/);
});

test("the merge step stops on any failure, on no digests or no tags, and writes only a checked digest", () => {
  const merge = steps(workflow("release.yml").jobs.image).find((step) => step.id === "merge");
  assert.ok(merge, "no merge step");
  const text = merge.run;
  assert.match(text, /^set -euo pipefail$/m, "errexit and pipefail do not hold");
  assert.doesNotMatch(
    text,
    /\$\(\s*merge\b|`\s*merge\b/,
    "the merge runs in a command substitution, where a failure is lost",
  );
  assert.match(text, /no digests/, "an empty digests folder does not fail");
  assert.match(text, /no tags/, "an empty tag list does not fail");
  const check = text.indexOf("^sha256:[0-9a-f]{64}$");
  assert.ok(check >= 0, "a digest is not checked against the format");
  assert.ok(check < text.indexOf("GITHUB_OUTPUT"), "a digest is written before it is checked");
});

test("provenance is attested without a storage record and the SBOM is a cosign attestation of the syft output", () => {
  const image = workflow("release.yml").jobs.image;
  const provenance = usesOf(image, "actions/attest-build-provenance");
  assert.equal(provenance.with["create-storage-record"], false);
  assert.equal(provenance.with["push-to-registry"], true);
  assert.equal(usesOf(image, "anchore/sbom-action").with["upload-release-assets"], false);
  // Every published image, the debug one too, has its own SBOM attached to its own digest.
  for (const output of ["digest", "debug_digest"]) {
    const from = `\${{ steps.merge.outputs.${output} }}`;
    const made = steps(image).find(
      (step) =>
        step.uses?.startsWith("anchore/sbom-action@") && step.with.image === `\${{ env.IMAGE }}@${from}`,
    );
    assert.ok(made, `no SBOM of ${output}`);
    assert.equal(made.with["upload-release-assets"], false, output);
    const attached = steps(image).find(
      (step) => step.env?.DIGEST === from && /cosign attest\b[^\n]*--type spdxjson/.test(step.run ?? ""),
    );
    assert.ok(attached, `no SBOM attestation of ${output}`);
    assert.match(attached.run, new RegExp(`--predicate ${made.with["output-file"]} `), output);
  }
});

test("a nightly of a commit that is already published is not built again", () => {
  const { image, green } = workflow("nightly.yml").jobs;
  const asked = steps(green).find((step) => /nightly-moved\.mjs/.test(step.run ?? ""));
  assert.ok(asked, "the green job never compares");
  assert.equal(green.outputs.moved, `\${{ steps.${asked.id}.outputs.moved }}`);
  assert.ok(image.if.includes("needs.green.outputs.moved == 'true'"), "the image job does not ask");
  const pushed = usesOf(image, "docker/build-push-action").with.labels;
  assert.equal(pushed, "org.opencontainers.image.revision=${{ github.sha }}");
});

const DAILY = "17 3 * * *";
const WEEKLY = "43 4 * * 0";

test("nightly.yml has no id-token and no tag trigger, signs nothing, and only its image job writes a package and only from main", () => {
  const nightly = workflow("nightly.yml");
  assert.deepEqual(Object.keys(nightly.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(
    nightly.on.schedule.map((entry) => entry.cron),
    [DAILY, WEEKLY],
  );
  for (const [id, job] of Object.entries(nightly.jobs)) {
    assert.equal(job.permissions?.["id-token"], undefined, `${id}: id-token`);
    if (id === "image") {
      assert.match(job.if ?? "", /refs\/heads\/main/);
      assert.ok(
        job.if.includes(`github.event.schedule != '${WEEKLY}'`),
        "the weekly drill run also pushes an image",
      );
      assert.deepEqual(job.permissions, { contents: "read", packages: "write" });
    } else {
      // The green job reads the published nightly's label beside the commit's check run.
      const green = { contents: "read", checks: "read", packages: "read" };
      const reads = id === "green" ? green : { contents: "read" };
      assert.deepEqual(job.permissions, reads, `${id}: it writes something`);
    }
  }
  const text = read(".github/workflows/nightly.yml");
  assert.doesNotMatch(text, /npm publish|pnpm publish|cosign/);
});

test("the restore-drill job only reads, runs weekly and on dispatch from any ref, and runs the restore project with Chromium installed first", () => {
  const job = workflow("nightly.yml").jobs["restore-drill"];
  assert.ok(job, "no restore-drill job");
  assert.deepEqual(job.permissions, { contents: "read" });
  const condition = job.if ?? "";
  assert.match(condition, /github\.event_name == 'workflow_dispatch'/);
  assert.ok(condition.includes(`github.event.schedule == '${WEEKLY}'`), "the weekly cron does not start it");
  assert.doesNotMatch(condition, /refs\/heads|github\.ref\b/, "a dispatch is limited to a ref");
  const install = runs(job).findIndex((text) => /playwright install --with-deps chromium/.test(text));
  const drill = steps(job).findIndex((step) => /pnpm e2e --project restore/.test(step.run ?? ""));
  assert.ok(install >= 0 && drill > install, "the drill does not run after Chromium is installed");
  assert.equal(steps(job)[drill].env?.SHOUTORY_E2E_RESTORE, "true");
  const kept = steps(job).findIndex((step) => (step.uses ?? "").startsWith("actions/upload-artifact@"));
  assert.ok(kept > drill, "a failed drill keeps nothing to read");
  const { if: when, with: what } = steps(job)[kept];
  assert.deepEqual(
    [when, what.path, what["if-no-files-found"], what["retention-days"]],
    ["${{ failure() }}", "test-results", "ignore", 3],
  );
});

test("the build job runs only on a refs/tags/v ref, so a push to main or beta pushes no image", () => {
  const { jobs } = workflow("release.yml");
  for (const id of ["green", "source", "build", "image"]) {
    const condition = jobs[id].if ?? "";
    assert.match(condition, /startsWith\(github\.ref, 'refs\/tags\/v'\)/, `${id}: not gated on a tag`);
    assert.doesNotMatch(condition, /\|\||always\(|cancelled\(|failure\(/, `${id}: the gate can be bypassed`);
  }
  assert.equal(jobs.build.permissions.packages, "write", "the job that pushes is the job that is gated");

  // A package tag is any tag that is not a `v` tag, and it publishes only a package the allowlist names.
  for (const file of ["publish-packages.yml", "publish-python.yml"]) {
    for (const [id, job] of Object.entries(workflow(file).jobs)) {
      assert.match(job.if ?? "", /startsWith\(github\.ref, 'refs\/tags\/'\)/, `${file} ${id}: not on a tag`);
      assert.match(job.if, /!startsWith\(github\.ref, 'refs\/tags\/v'\)/, `${file} ${id}: a v tag passes`);
      assert.doesNotMatch(job.if, /\|\||always\(|cancelled\(|failure\(/, `${file} ${id}: bypass`);
    }
  }
});

test("the Python package is published by hand, from a build without identity, by the job that only publishes", () => {
  const made = workflow("publish-python.yml");
  assert.deepEqual(made.on, { workflow_dispatch: null });
  assert.deepEqual(made.permissions, {});
  const { build, publish } = made.jobs;
  assert.deepEqual(build.permissions, { contents: "read" });
  assert.deepEqual(list(build.needs), ["green"]);
  assert.deepEqual(publish.permissions, { "id-token": "write" });
  assert.equal(publish.environment, "release");
  assert.deepEqual(list(publish.needs), ["build"]);
  assert.ok(
    runs(build).some((text) => /pip install --require-hashes -r requirements\.txt/.test(text)),
    "the build tool is not held to its hashes",
  );
  assert.ok(runs(build).some((text) => /resolve-package-tag\.mjs "\$TAG" pypi/.test(text)));
  // It runs none of the repository's code.
  assert.ok(!runs(publish).some((text) => /\bnode scripts\/|pip install|python -/.test(text)));
  assert.ok(usesOf(publish, "pypa/gh-action-pypi-publish"));
});

test("a package tag resolves only for an allowlisted package whose manifest version matches", () => {
  // The resolver reads each package's version next to its own folder, so a copy in a temporary tree stands in for
  // the manifests at 0.1.0.
  const fixture = mkdtempSync(join(tmpdir(), "resolve-tag-"));
  try {
    mkdirSync(join(fixture, "scripts"));
    copyFileSync(
      join(root, "scripts/resolve-package-tag.mjs"),
      join(fixture, "scripts/resolve-package-tag.mjs"),
    );
    copyFileSync(
      join(root, "scripts/published-packages.mjs"),
      join(fixture, "scripts/published-packages.mjs"),
    );
    for (const directory of [...NPM, "packages/sdk-python"]) {
      mkdirSync(join(fixture, directory), { recursive: true });
      writeFileSync(join(fixture, directory, "package.json"), '{ "version": "0.1.0" }');
    }
    writeFileSync(join(fixture, "packages/sdk-python/pyproject.toml"), '[project]\nversion = "0.2.0"\n');
    const resolveTag = (...args) =>
      spawnSync("node", [join(fixture, "scripts/resolve-package-tag.mjs"), ...args], { encoding: "utf8" });

    const resolved = [
      ["core", "@shoutory/core", "0.1.0"],
      ["provider-sdk", "@shoutory/provider-sdk", "0.1.0"],
      ["cli", "@shoutory/cli", "0.1.0"],
      ["sdk-node", "@shoutory/sdk-node", "0.1.0"],
      ["n8n", "n8n-nodes-shoutory", "0.1.0"],
      ["sdk-python", "shoutory", "0.2.0", "pypi"],
    ];
    for (const [component, name, version, ...registry] of resolved) {
      const run = resolveTag(`${component}-v${version}`, ...registry);
      assert.equal(run.status, 0, `${component}: ${run.stderr}`);
      assert.equal(run.stdout, `package=${component}\nversion=${version}\nname=${name}\n`);
    }
    // Each registry's workflow takes only its own packages.
    for (const [tag, ...registry] of [["sdk-python-v0.2.0"], ["core-v0.1.0", "pypi"]]) {
      assert.equal(resolveTag(tag, ...registry).status, 1, `${tag}: resolved for the wrong registry`);
    }
    for (const tag of [
      "core-v0.2.0",
      "provider-sdk-v0.1.1",
      "v0.6.0",
      "core-v0.1.0-beta.1",
      "cli-v0.2.0",
      "db-v0.1.0",
      "constructor-v1.0.0",
      "x",
    ]) {
      const run = resolveTag(tag);
      assert.equal(run.status, 1, `${tag}: resolved`);
      assert.equal(run.stdout, "", `${tag}: wrote an output`);
      assert.doesNotMatch(run.stderr, /\n\s+at /, `${tag}: crashed instead of being refused`);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("the package table names each package as its manifest does, and the stager reads the table", async () => {
  const { PUBLISHED: table } = await import("../../../../scripts/published-packages.mjs");
  const rows = Object.values(table).filter((row) => row.registry === "npm");
  for (const row of rows) assert.equal(json(`${row.directory}/package.json`).name, row.name);
  // The stager reads these from the table and holds none of them itself.
  assert.doesNotMatch(read("scripts/stage-package.mjs"), /license: "|type: "module"/);
});

test("nightly takes its tags from release-tags.mjs with the run date and pushes nothing else", () => {
  const job = Object.values(workflow("nightly.yml").jobs)[0];
  const tagging = steps(job).find((step) => /release-tags\.mjs/.test(step.run ?? ""));
  assert.ok(tagging, "no step runs the tag script");
  assert.match(tagging.run, /release-tags\.mjs "\$\(date -u \+%F\)"/, "the date is not the run date");
  assert.match(tagging.run, />> "\$GITHUB_OUTPUT"/);
  const push = usesOf(job, "docker/build-push-action");
  assert.match(String(push.with.tags), /steps\.[\w-]+\.outputs\.tags/, "the tags are not the script's");
  assert.doesNotMatch(
    JSON.stringify(push.with),
    /stable|beta|latest|v?\d+\.\d+\.\d+/,
    "a version tag is pushed",
  );
  const args = String(push.with["build-args"] ?? "");
  assert.match(args, /^SHOUTORY_RELEASE_CHANNEL=nightly$/m);
  // A nightly image has no release tag, so its About page links the commit it was built from.
  assert.match(args, /^SHOUTORY_SOURCE_COMMIT=\$\{\{ github\.sha \}\}$/m);
});

const GUARD = "node scripts/require-green-ci.mjs";
const guardOf = (file) => {
  const job = workflow(file).jobs.green;
  assert.ok(job, `${file}: no green job`);
  // The nightly's guard also reads the label of the published image.
  const extra = file === "nightly.yml" ? { packages: "read" } : {};
  assert.deepEqual(job.permissions, { contents: "read", checks: "read", ...extra }, file);
  const step = steps(job).find((one) => (one.run ?? "").startsWith(GUARD));
  assert.match(step.env?.GH_TOKEN ?? "", /github\.token/, file);
  assert.equal(job["continue-on-error"] ?? step["continue-on-error"], undefined, file);
  return { job, step };
};

test("nothing is released or published before the released commit's ci run is green", () => {
  for (const [file, id] of [
    ["release.yml", "build"],
    ["publish-packages.yml", "pack"],
    ["publish-python.yml", "build"],
  ]) {
    const { job, step } = guardOf(file);
    assert.deepEqual(list(workflow(file).jobs[id].needs), ["green"], `${file}: ${id} does not wait`);
    assert.equal(step.run, `${GUARD} --wait`, `${file}: it does not wait for a run still going`);
    assert.ok(job["timeout-minutes"] > 60, `${file}: the job stops before the wait does`);
    assert.equal(job.if, workflow(file).jobs[id].if, `${file}: guarded on other refs than it guards`);
  }
});

test("the nightly image is built only from a commit whose ci run is green, without waiting", () => {
  const { job, step } = guardOf("nightly.yml");
  assert.equal(step.run, GUARD);
  assert.equal(job.outputs?.green, `\${{ steps.${step.id}.outputs.green }}`);
  const { image } = workflow("nightly.yml").jobs;
  assert.deepEqual(list(image.needs), ["green"]);
  assert.match(image.if, /needs\.green\.outputs\.green == 'true'/);
  const events = job.if.replace(/ \}\}$/, "");
  assert.ok(image.if.startsWith(events), "the guard runs on other events than the image");
});

test("no run step in release.yml or nightly.yml holds an expression", () => {
  for (const name of ["release.yml", "nightly.yml", "publish-packages.yml", "publish-python.yml"]) {
    for (const [id, job] of Object.entries(workflow(name).jobs)) {
      for (const text of runs(job)) assert.doesNotMatch(text, /\$\{\{/, `${name}: ${id}`);
    }
  }
});

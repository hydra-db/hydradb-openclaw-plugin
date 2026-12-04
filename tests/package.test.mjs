// Release metadata checks. The publish workflow runs these before `npm publish`,
// so a wrong package name or a version mismatch stops the release.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const manifest = JSON.parse(read("openclaw.plugin.json"));

// The last version of the retired plugin (hydra-db/openclaw-hydradb) on npm.
const RETIRED_VERSION = "0.0.1";

const semver = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  assert.ok(m, `version ${v} must be a plain x.y.z release version`);
  return m.slice(1).map(Number);
};

test("the package is published under the @hydradb npm scope", () => {
  assert.equal(pkg.name, "@hydradb/openclaw");
  assert.equal(pkg.publishConfig?.access, "public");
});

test("the version is above the retired 0.0.1 release", () => {
  const [a, b, c] = semver(pkg.version);
  const [x, y, z] = semver(RETIRED_VERSION);
  assert.ok(a > x || (a === x && (b > y || (b === y && c > z))),
    `version ${pkg.version} must be above ${RETIRED_VERSION}`);
});

test("the manifest and the lockfile agree with package.json", () => {
  assert.equal(manifest.version, pkg.version);
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].name, pkg.name);
  assert.equal(lock.packages[""].version, pkg.version);
});

// Recent OpenClaw versions look up a name with no prefix only on ClawHub,
// so the install command must keep the `npm:` prefix.
test("the README installs the plugin by its npm name", () => {
  const readme = read("README.md");
  assert.ok(readme.includes(`openclaw plugins install npm:${pkg.name}\n`),
    `README must show: openclaw plugins install npm:${pkg.name}`);
  assert.doesNotMatch(readme, /@hydra-db\//);
});

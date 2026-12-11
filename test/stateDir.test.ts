import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveStateDir } from "../src/config.js";

// Compiled to dist-test/test/, so the package root resolveStateDir falls back to is dist-test/.
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const fs = (...present: string[]) => (p: string) => present.includes(p);

test("resolveStateDir prefers SIMPRO_STATE_DIR over everything", () => {
  assert.equal(resolveStateDir({ SIMPRO_STATE_DIR: "/srv/state" }, fs("/.dockerenv", "/data")), "/srv/state");
});

test("resolveStateDir ignores a blank SIMPRO_STATE_DIR", () => {
  assert.equal(resolveStateDir({ SIMPRO_STATE_DIR: "  " }, fs()), packageRoot);
});

test("resolveStateDir ignores a host /data outside a container", () => {
  assert.equal(resolveStateDir({}, fs("/data")), packageRoot);
});

test("resolveStateDir uses /data inside a Docker or Podman container", () => {
  assert.equal(resolveStateDir({}, fs("/.dockerenv", "/data")), "/data");
  assert.equal(resolveStateDir({}, fs("/run/.containerenv", "/data")), "/data");
});

test("resolveStateDir falls back to the package root in a container without /data", () => {
  assert.equal(resolveStateDir({}, fs("/.dockerenv")), packageRoot);
});

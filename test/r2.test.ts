import { test } from "node:test";
import assert from "node:assert/strict";
import { loadR2Config } from "../src/config.js";
import { R2Store } from "../src/r2.js";

const R2_VARS = ["SIMPRO_DOWNLOAD_STORE", "SIMPRO_R2_ACCOUNT_ID", "SIMPRO_R2_ENDPOINT", "SIMPRO_R2_BUCKET", "SIMPRO_R2_ACCESS_KEY_ID", "SIMPRO_R2_SECRET_ACCESS_KEY"];

function withEnv(vars: Record<string, string>, fn: () => void) {
  const saved = Object.fromEntries(R2_VARS.map((k) => [k, process.env[k]]));
  for (const k of R2_VARS) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    fn();
  } finally {
    for (const k of R2_VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const full = { SIMPRO_DOWNLOAD_STORE: "r2", SIMPRO_R2_ACCOUNT_ID: "abc123", SIMPRO_R2_BUCKET: "forms", SIMPRO_R2_ACCESS_KEY_ID: "id", SIMPRO_R2_SECRET_ACCESS_KEY: "secret" };

test("R2 is off unless SIMPRO_DOWNLOAD_STORE=r2", () => {
  withEnv({}, () => assert.equal(loadR2Config(), undefined));
  withEnv({ SIMPRO_DOWNLOAD_STORE: "local" }, () => assert.equal(loadR2Config(), undefined));
  withEnv({ SIMPRO_DOWNLOAD_STORE: "s3" }, () => assert.throws(() => loadR2Config(), /must be "local" or "r2"/));
});

test("R2 builds the account endpoint, or takes an override", () => {
  withEnv(full, () => assert.equal(loadR2Config()?.endpoint, "https://abc123.r2.cloudflarestorage.com"));
  withEnv({ ...full, SIMPRO_R2_ENDPOINT: "https://abc123.eu.r2.cloudflarestorage.com/" }, () =>
    assert.equal(loadR2Config()?.endpoint, "https://abc123.eu.r2.cloudflarestorage.com"));
});

test("R2 names every missing setting at startup", () => {
  withEnv({ SIMPRO_DOWNLOAD_STORE: "r2", SIMPRO_R2_BUCKET: "forms" }, () =>
    assert.throws(() => loadR2Config(), /SIMPRO_R2_ACCOUNT_ID \(or SIMPRO_R2_ENDPOINT\), SIMPRO_R2_ACCESS_KEY_ID, SIMPRO_R2_SECRET_ACCESS_KEY/));
});

test("presigned GET is a query-signed URL with a clamped expiry and an encoded key", async () => {
  const store = new R2Store({ endpoint: "https://abc123.r2.cloudflarestorage.com", bucket: "forms", accessKeyId: "id", secretAccessKey: "secret" });
  const key = R2Store.newKey("Quote 1.pdf");
  assert.match(key, /^forms\/[0-9a-f]{32}\/Quote 1\.pdf$/);
  const url = new URL(await store.presignGet(key, 300));
  assert.equal(url.host, "abc123.r2.cloudflarestorage.com");
  assert.ok(url.pathname.startsWith("/forms/forms/") && url.pathname.endsWith("/Quote%201.pdf"));
  assert.equal(url.searchParams.get("X-Amz-Expires"), "300");
  assert.equal(url.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.match(url.searchParams.get("X-Amz-Credential") ?? "", /^id\/\d{8}\/auto\/s3\/aws4_request$/);
  assert.match(url.searchParams.get("X-Amz-Signature") ?? "", /^[0-9a-f]{64}$/);
  assert.equal(new URL(await store.presignGet(key, 10_000_000)).searchParams.get("X-Amz-Expires"), "604800");
});

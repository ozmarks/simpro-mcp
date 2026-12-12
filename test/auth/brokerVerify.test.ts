import { test } from "node:test";
import assert from "node:assert/strict";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { requireBearerAuth } from "@modelcontextprotocol/express";
import { verifyBrokerAccessToken } from "../../src/auth/broker.js";
import { sealAccess, sealRefresh } from "../../src/auth/seal.js";

const cfg = {
  sealKey: Buffer.alloc(32, 7),
  resourceUrl: "https://broker.example/mcp",
  publicUrl: "https://broker.example",
};
const isInvalidToken = (e: unknown) => e instanceof OAuthError && e.code === OAuthErrorCode.InvalidToken;
const now = () => Math.floor(Date.now() / 1000);
const access = (over: Partial<{ aud: string; exp: number }> = {}) =>
  sealAccess(cfg.sealKey, { aud: cfg.resourceUrl, exp: now() + 600, simproAccessToken: "simpro-tok", ...over });

test("a valid token yields AuthInfo carrying the Simpro token", () => {
  const info = verifyBrokerAccessToken(cfg, access());
  assert.equal(info.extra?.simproAccessToken, "simpro-tok");
  assert.equal(info.clientId, cfg.publicUrl);
  assert.equal(info.resource?.href, cfg.resourceUrl);
});

for (const [name, token] of [
  ["garbage", "not-a-token"],
  ["empty", ""],
  ["expired", access({ exp: now() - 1 })],
  ["wrong audience", access({ aud: "https://elsewhere.example/mcp" })],
  ["sealed under another key", sealAccess(Buffer.alloc(32, 9), { aud: cfg.resourceUrl, exp: now() + 600, simproAccessToken: "x" })],
  ["a refresh token presented as access", sealRefresh(cfg.sealKey, { aud: cfg.resourceUrl, exp: now() + 600, simproRefreshToken: "r", family: "f", gen: 0 })],
] as const) {
  test(`${name} token is rejected as invalid_token`, () => {
    assert.throws(() => verifyBrokerAccessToken(cfg, token), isInvalidToken);
  });
}

test("tampered ciphertext is rejected as invalid_token", () => {
  const raw = Buffer.from(access(), "base64url");
  raw[raw.length - 1] ^= 0xff;
  assert.throws(() => verifyBrokerAccessToken(cfg, raw.toString("base64url")), isInvalidToken);
});

// End to end through the SDK middleware: an expired token must produce 401 + a challenge, not 500.
test("bearer middleware answers 401 with WWW-Authenticate for an expired token", async () => {
  const mw = requireBearerAuth({
    verifier: { verifyAccessToken: async (t: string) => verifyBrokerAccessToken(cfg, t) },
    resourceMetadataUrl: `${cfg.publicUrl}/.well-known/oauth-protected-resource`,
  });
  const headers: Record<string, string> = {};
  let status = 0;
  const res = {
    set(k: string, v: string) { headers[k.toLowerCase()] = v; return res; },
    status(s: number) { status = s; return res; },
    json() { return res; },
  };
  let nextCalled = false;
  await mw(
    { headers: { authorization: `Bearer ${access({ exp: now() - 1 })}` } } as never,
    res as never,
    () => { nextCalled = true; },
  );
  assert.equal(nextCalled, false);
  assert.equal(status, 401);
  assert.match(headers["www-authenticate"] ?? "", /error="invalid_token"/);
  assert.match(headers["www-authenticate"] ?? "", /resource_metadata=/);
});

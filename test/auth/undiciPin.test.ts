import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

// The CIMD SSRF guard (src/auth/cimd.ts) relies on undici routing every connection through
// Agent({ connect: { lookup } }), so the fetch can only reach the address we validated. This pins
// that contract across undici upgrades: a hostname that does not resolve in DNS must still connect,
// because our lookup answers for it.
test("undici Agent connects via the supplied lookup, not system DNS", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const seen: string[] = [];
  const lookup: LookupFunction = (hostname, opts, cb) => {
    seen.push(hostname);
    if (opts && opts.all) cb(null, [{ address: "127.0.0.1", family: 4 }]);
    else cb(null, "127.0.0.1", 4);
  };
  const dispatcher = new Agent({ connect: { lookup } });
  try {
    const res = await undiciFetch(`http://pinned.invalid:${port}/`, { dispatcher, redirect: "error" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.deepEqual(seen, ["pinned.invalid"]);
  } finally {
    await dispatcher.close();
    server.close();
  }
});

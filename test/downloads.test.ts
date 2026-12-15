import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import {
  DownloadStore,
  DownloadError,
  partBytesFor,
  partCount,
  partOf,
  downloadIdFromPath,
  contentDisposition,
  serveDownload,
  DOWNLOAD_PATH_PREFIX,
} from "../src/downloads.js";
import { formFilename, pickTemplate, statementPeriod } from "../src/tools.js";
import { isBinaryContentType } from "../src/simproClient.js";

const pdf = (n: number) => Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(n, 7)]);

test("put returns an unguessable 43-char base64url id and stores the hash", () => {
  const store = new DownloadStore({ ttlMs: 60_000, memoryBytes: 1e6 });
  const bytes = pdf(100);
  const { id, file } = store.put("a.pdf", "application/pdf", bytes);
  assert.match(id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(file.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(store.get(id)?.filename, "a.pdf");
  assert.notEqual(store.put("b.pdf", "application/pdf", bytes).id, id);
});

test("files expire after the TTL and release their memory", () => {
  let now = 1_000;
  const store = new DownloadStore({ ttlMs: 5_000, memoryBytes: 300, now: () => now });
  const { id } = store.put("a.pdf", "application/pdf", pdf(200));
  assert.throws(() => store.put("b.pdf", "application/pdf", pdf(200)), DownloadError);
  now += 5_000;
  assert.equal(store.get(id), undefined);
  assert.doesNotThrow(() => store.put("b.pdf", "application/pdf", pdf(200)));
});

test("base64 parts fit the response budget and join back to the original bytes", () => {
  const partBytes = partBytesFor(100_000);
  assert.ok(Math.ceil(partBytes / 3) * 4 < 100_000 * 0.75);
  const bytes = pdf(240_000);
  const parts = partCount(bytes.length, partBytes);
  const joined = Buffer.concat(Array.from({ length: parts }, (_, i) => Buffer.from(partOf(bytes, i, partBytes), "base64")));
  assert.ok(joined.equals(bytes));
  assert.equal(partCount(0, partBytes), 1);
});

test("downloadIdFromPath accepts only well-formed ids", () => {
  const id = "a".repeat(43);
  assert.equal(downloadIdFromPath(`${DOWNLOAD_PATH_PREFIX}${id}`), id);
  assert.equal(downloadIdFromPath(`${DOWNLOAD_PATH_PREFIX}../etc/passwd`), "");
  assert.equal(downloadIdFromPath(`${DOWNLOAD_PATH_PREFIX}${id}/x`), "");
  assert.equal(downloadIdFromPath("/mcp"), undefined);
});

test("contentDisposition keeps the header ASCII and carries the UTF-8 name", () => {
  const h = contentDisposition('Rapport "été".pdf');
  assert.equal(h, `attachment; filename="Rapport __t__.pdf"; filename*=UTF-8''Rapport%20%22%C3%A9t%C3%A9%22.pdf`);
  assert.ok(!/[^\x20-\x7e]/.test(h));
});

test("formFilename is Type_Number, plus a short safe form of the record name", () => {
  assert.equal(formFilename("invoice", 42), "Invoice_42.pdf");
  assert.equal(formFilename("quote", 1234, "Smith St, Example"), "Quote_1234_Smith_St_Example.pdf");
  assert.equal(formFilename("job", 7, "it's $(rm -rf) ../../x"), "Job_7_it_s_rm_rf_x.pdf");
  assert.equal(formFilename("job", 7, "  "), "Job_7.pdf");
  assert.equal(formFilename("job", 7, null), "Job_7.pdf");
  const long = formFilename("quote", 1, "Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel");
  assert.equal(long, "Quote_1_Alpha_Bravo_Charlie_Delta_Echo_Foxtrot.pdf");
});

test("statement filenames carry the customer and the period", () => {
  assert.equal(statementPeriod(undefined, undefined, "2026-12-15"), "to_2026-12-15");
  assert.equal(statementPeriod("2026-01-01", "2026-06-30"), "2026-01-01_to_2026-06-30");
  assert.equal(statementPeriod(undefined, "2026-06-30"), "to_2026-06-30");
  assert.equal(formFilename("statement", 12, "Example Pty Ltd", "2026-01-01_to_2026-06-30"), "Statement_12_Example_Pty_Ltd_2026-01-01_to_2026-06-30.pdf");
  assert.equal(formFilename("statement", 12, undefined, "to_2026-12-15"), "Statement_12_to_2026-12-15.pdf");
});

test("pickTemplate matches a name case-insensitively, or an ID", () => {
  const ts = [{ ID: 3, Name: "Quote - Itemised (PDF)" }, { ID: 9, Name: "Quote - Description (PDF)" }, { ID: 4, Name: "Description w/ Total (PDF)" }];
  assert.equal(pickTemplate(ts, "quote - description")?.ID, 9);
  assert.equal(pickTemplate(ts, "Quote - Description (PDF)")?.ID, 9);
  assert.equal(pickTemplate(ts, "3")?.ID, 3);
  assert.equal(pickTemplate(ts, "Description"), undefined);
});

test("isBinaryContentType flags files but not JSON or text", () => {
  for (const t of ["application/pdf", "application/octet-stream", "image/png"]) assert.equal(isBinaryContentType(t), true, t);
  for (const t of ["application/json; charset=utf-8", "text/html", "application/problem+json", null, ""]) assert.equal(isBinaryContentType(t), false, String(t));
});

test("serveDownload serves once, then 404s; HEAD doesn't use it up", async () => {
  const store = new DownloadStore({ ttlMs: 60_000, memoryBytes: 1e6 });
  const bytes = pdf(5_000);
  const { id } = store.put("Job 1.pdf", "application/pdf", bytes);
  const server = createServer((req, res) => serveDownload(store, req.method ?? "GET", new URL(req.url!, "http://x").pathname, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}${DOWNLOAD_PATH_PREFIX}${id}`;
  try {
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(bytes.length));

    const first = await fetch(url);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-type"), "application/pdf");
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.match(first.headers.get("content-disposition") ?? "", /^attachment; filename="Job 1\.pdf"/);
    assert.ok(Buffer.from(await first.arrayBuffer()).equals(bytes));

    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await fetch(url)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}${DOWNLOAD_PATH_PREFIX}nope`)).status, 404);
    assert.equal((await fetch(url, { method: "POST" })).status, 405);
  } finally {
    server.close();
  }
});

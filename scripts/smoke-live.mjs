#!/usr/bin/env node
// Live smoke test against a real Simpro instance, for agents and humans.
//
//   SIMPRO_TEST_API_KEY=<key> npm run test:live      (after npm run build)
//
// Reads SIMPRO_BASE_URL / SIMPRO_COMPANY_ID from the environment or .env, like
// the server. The key lives in its own variable so it never sits in a .env that
// an HTTP transport reads (those refuse to start with SIMPRO_API_KEY set). Each
// child server gets only what its transport needs:
//   stdio — SIMPRO_API_KEY=<key>, SIMPRO_AUTH_MODE=api_key
//   proxy — no key in env; the key is sent as the request's Authorization: Bearer
//
// Read-only: every tool called carries readOnlyHint. Output is pass/fail lines and
// counts only, never record contents.

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "dist", "index.js");
const key = process.env.SIMPRO_TEST_API_KEY?.trim();
if (!key) {
  console.error("SIMPRO_TEST_API_KEY is not set. Put the test API key in it and re-run.");
  process.exit(2);
}

const PROTOCOL = "2025-06-18";
const EXPECTED_TOOLS = 29;
let failures = 0;
const pass = (name, detail = "") => console.log(`ok   ${name}${detail ? ` — ${detail}` : ""}`);
const fail = (name, detail) => {
  failures++;
  console.log(`FAIL ${name} — ${detail}`);
};

// Child env: inherit, but strip every Simpro credential, then add back only what
// the transport needs. Empty strings (not deletes) so the .env loader, which only
// fills undefined keys, can't re-add a credential from the file.
function childEnv(extra) {
  const env = { ...process.env };
  delete env.SIMPRO_TEST_API_KEY;
  for (const k of ["SIMPRO_API_KEY", "SIMPRO_CLIENT_ID", "SIMPRO_CLIENT_SECRET", "SIMPRO_AUTH_MODE"]) env[k] = "";
  return { ...env, ...extra };
}

const textOf = (result) => (result?.content ?? []).map((c) => c.text ?? "").join("\n");
const parsed = (result) => {
  try {
    return JSON.parse(textOf(result));
  } catch {
    return undefined;
  }
};

// Shared checks, run over any transport via call(method, params) → JSON-RPC message.
async function runChecks(label, call) {
  const init = await call("initialize", {
    protocolVersion: PROTOCOL,
    capabilities: {},
    clientInfo: { name: "smoke-live", version: "1" },
  });
  init.result?.serverInfo ? pass(`${label} initialize`) : fail(`${label} initialize`, JSON.stringify(init.error ?? init));

  const list = await call("tools/list", {});
  const tools = list.result?.tools ?? [];
  tools.length === EXPECTED_TOOLS
    ? pass(`${label} tools/list`, `${tools.length} tools`)
    : fail(`${label} tools/list`, `expected ${EXPECTED_TOOLS}, got ${tools.length}`);
  const loose = tools.filter((t) => t.inputSchema?.additionalProperties !== false).map((t) => t.name);
  loose.length === 0 ? pass(`${label} strict schemas`) : fail(`${label} strict schemas`, `not strict: ${loose.join(", ")}`);

  for (const entity of ["job", "quote"]) {
    const r = (await call("tools/call", { name: "find_work", arguments: { entity, pageSize: 1 } })).result;
    const body = parsed(r);
    !r?.isError && body?.pagination
      ? pass(`${label} find_work ${entity}`, `totalRows=${body.pagination.totalRows}`)
      : fail(`${label} find_work ${entity}`, textOf(r).slice(0, 300));
  }

  const g = (
    await call("tools/call", {
      name: "simpro_api_get",
      arguments: { path: "/api/v1.0/companies/{companyID}/customers/", query: { pageSize: 1, columns: "ID" } },
    })
  ).result;
  !g?.isError ? pass(`${label} simpro_api_get customers`) : fail(`${label} simpro_api_get customers`, textOf(g).slice(0, 300));

  // get_form: list a job's templates, then fetch the first PDF as base64 part 0 (both transports
  // support base64; the URL path needs SIMPRO_DOWNLOAD_BASE_URL and is covered by unit tests).
  const jobs = parsed((await call("tools/call", { name: "find_work", arguments: { entity: "job", pageSize: 1, orderby: ["-ID"] } })).result);
  const jobId = jobs?.rows?.[0]?.ID;
  const tl = parsed((await call("tools/call", { name: "get_form", arguments: { entity: "job", id: jobId, listTemplates: true } })).result);
  const tid = tl?.templates?.[0]?.ID;
  if (!tid) fail(`${label} get_form templates`, `no PDF templates for job ${jobId}`);
  else {
    pass(`${label} get_form templates`, `${tl.templates.length} PDF templates`);
    const f = parsed((await call("tools/call", { name: "get_form", arguments: { entity: "job", id: jobId, templateId: tid, delivery: "base64" } })).result);
    const head = f?.base64 ? Buffer.from(f.base64, "base64").subarray(0, 5).toString("latin1") : "";
    head === "%PDF-" ? pass(`${label} get_form base64`, `${f.bytes} bytes in ${f.parts} part(s)`) : fail(`${label} get_form base64`, JSON.stringify(f ?? {}).slice(0, 300));
    const raw = parsed((await call("tools/call", { name: "simpro_api_get", arguments: { path: `/api/v1.0/companies/{companyID}/jobs/${jobId}/viewForm/${tid}` } })).result);
    raw?.binaryResponse ? pass(`${label} simpro_api_get on a file route explains itself`) : fail(`${label} simpro_api_get on a file route`, JSON.stringify(raw ?? {}).slice(0, 200));
  }

  const op = (await call("tools/call", { name: "find_operation", arguments: { intent: "list customer contacts", limit: 3 } })).result;
  !op?.isError ? pass(`${label} find_operation`) : fail(`${label} find_operation`, textOf(op).slice(0, 300));

  const bad = (await call("tools/call", { name: "find_work", arguments: { entity: "job", bogus: 1 } })).result;
  bad?.isError && /Unknown argument/.test(textOf(bad))
    ? pass(`${label} unknown argument rejected`)
    : fail(`${label} unknown argument rejected`, textOf(bad).slice(0, 300));
}

// --- stdio -------------------------------------------------------------------
async function stdio() {
  const child = spawn(process.execPath, [entry], {
    env: childEnv({ SIMPRO_TRANSPORT: "stdio", SIMPRO_API_KEY: key, SIMPRO_AUTH_MODE: "api_key" }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const pending = new Map();
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  let id = 0;
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const myId = ++id;
      const t = setTimeout(() => reject(new Error(`${method} timed out. Server stderr:\n${stderr.slice(-2000)}`)), 60_000);
      pending.set(myId, (m) => {
        clearTimeout(t);
        resolve(m);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n");
      if (method === "initialize") {
        // Sent after the request is queued; the server handles stdin in order.
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      }
    });
  try {
    await runChecks("stdio", call);
  } finally {
    child.kill();
  }
}

// --- proxy (HTTP passthrough) ------------------------------------------------
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function proxy() {
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    env: childEnv({ SIMPRO_TRANSPORT: "proxy", PORT: String(port), HOST: "127.0.0.1" }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const url = `http://127.0.0.1:${port}/mcp`;
  try {
    for (let i = 0; ; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break;
      } catch {}
      if (i > 50 || child.exitCode !== null) throw new Error(`proxy didn't start. stderr:\n${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    let id = 0;
    const post = async (method, params, bearer) => {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      const text = await res.text();
      // 2025-era responses may arrive as SSE; take the last data: line.
      const data = text.includes("data:")
        ? text
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim())
            .pop()
        : text;
      return JSON.parse(data);
    };
    await runChecks("proxy", (m, p) => post(m, p, key));

    const anon = (await post("tools/call", { name: "find_work", arguments: { entity: "job", pageSize: 1 } })).result;
    anon?.isError && /Unauthorized/.test(textOf(anon))
      ? pass("proxy no bearer → Unauthorized")
      : fail("proxy no bearer → Unauthorized", textOf(anon).slice(0, 300));

    const wrong = (await post("tools/call", { name: "find_work", arguments: { entity: "job", pageSize: 1 } }, "not-a-real-key")).result;
    wrong?.isError ? pass("proxy bad bearer → error") : fail("proxy bad bearer → error", "Simpro accepted a bogus token");
  } finally {
    child.kill();
  }
}

try {
  await stdio();
  await proxy();
} catch (e) {
  fail("harness", e instanceof Error ? e.message : String(e));
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);

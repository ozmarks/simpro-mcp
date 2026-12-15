# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

An MCP (Model Context Protocol) server that exposes Simpro operations via its REST API to MCP clients. It runs over **stdio** (local) or **streamable HTTP**.

## Commands

```bash
npm run build      # tsc → dist/, then copy data/ → dist/data/ (run before start)
npm run dev        # tsc --watch
npm start          # node dist/index.js (must build first)
npm run login      # node dist/login.js — run the stdio authorization_code browser flow, cache the refresh token, exit
npm run copy-data  # re-run just the data copy step
npm test           # tsc -p tsconfig.test.json → dist-test/, then node --test
npm run test:live  # live read-only smoke (stdio + proxy) against Simpro; needs SIMPRO_TEST_API_KEY + a build
```

There is a **test suite** (`npm test`: compiles via `tsconfig.test.json` to
`dist-test/`, then runs `node --test` over `dist-test/test/**/*.test.js`). It covers the deterministic units. No network mocking, so the HTTP client, token provider, and broker routes are not unit-tested. Beyond the unit tests, "verifying" a change still means building and exercising tools against a live Simpro instance: `npm run build && npm run test:live` does that for agents. It reads the key from `SIMPRO_TEST_API_KEY` (never put it in `.env` as `SIMPRO_API_KEY`: HTTP modes refuse to start with that set), runs only read-only tools, and prints counts, never record contents. It doesn't cover broker mode, which needs a real OAuth login. 

### Running / debugging locally

1. Copy `.env.example` → `.env` and fill in `SIMPRO_BASE_URL`, `SIMPRO_COMPANY_ID`, and `SIMPRO_CLIENT_ID` + `SIMPRO_CLIENT_SECRET` (a Simpro **client-credentials** OAuth app. `SIMPRO_API_KEY` still works when no client credentials are set, but prefer OAuth. `SIMPRO_TRANSPORT=stdio` to set stdio output
2. `npm run build && npm start` — defaults to stdio.
**`SIMPRO_API_KEY` must be unset on HTTP paths** — the server refuses to
   start otherwise (it's a stdio-only credential).

## Architecture

`src/index.ts` selects one of three transports by `SIMPRO_TRANSPORT`: `stdio`
(default), `proxy`, or `broker`. All three end at `buildServer()` →
`registerTools(server, client, cfg)`; the tool layer is identical and auth is the
only thing that flows through differently (the `requestBearer` wiring in
`simproClient.ts`). Built on the **v2 TypeScript SDK** (`@modelcontextprotocol/server`,
`/node`, `/express`; zod 4): every transport serves both MCP 2026-07-28 and 2025-era
clients from one server factory. The non-obvious parts:

- **stdio** keeps one long-lived client. `SIMPRO_AUTH_MODE`, when unset, is
  *inferred*: `client_credentials` if both id+secret are present, else `api_key`.
  In `authorization_code` mode the callback is a **localhost URI**
  (`http://localhost:<port>/callback`; only the port is configurable, via
  `SIMPRO_AUTH_REDIRECT_PORT`, default 8237 — host and `/callback` path are
  hardcoded) that **must be registered on the Simpro app**.
  Unlike the broker, the stdio flow **does** send `redirect_uri` on both
  `/authorize` and the token exchange. Auth happens **eagerly at startup** when no
  refresh token is cached. `serveStdio` may call the server factory more than once
  per connection (e.g. a throwaway `server/discover` probe), so the client and
  version checker are built once, outside it.
- **HTTP passthrough** (`runHttp`): one `createMcpHandler` per process whose factory
  builds a fresh server + client per request (`mcpHandler()`). That rebuild is
  for **auth isolation** (each request carries its own bearer), **not** scaling —
  the server is single-instance by design. Consequently the rate limiter is a
  process-wide singleton (see below), not a client field. No bearer is **not**
  rejected at the HTTP layer: `initialize`/`tools/list` answer 200, and only a tool
  call fails (`ensureToken()` → "Unauthorized: …no Authorization: Bearer token").
  The api key is never a fallback here. Broker mode, by contrast, 401s any `/mcp`
  request without a valid broker token.
- **Broker token failures must be `OAuthError(OAuthErrorCode.InvalidToken)`**
  (`verifyBrokerAccessToken`). The bearer middleware answers 401 + `WWW-Authenticate`
  only for that; any other throw becomes a 500, which clients treat as a server
  fault and never refresh on.
- **broker** (`runBrokerHttp`, `src/auth/`): OAuth 2.0 broker in front of Simpro
  for the Claude connector. The key design choices:
  - **Stateless sealed-envelope tokens** (`seal.ts`, AES-256-GCM, `TOKEN_SEAL_KEY`):
    the broker issues its own tokens with the Simpro tokens encrypted inside, so
    there is **no token store**.
  - **Single-instance only — do not load-balance.** Flow correlation lives in an
    in-process `Map` (`flowState.ts`).
  - PKCE is enforced **locally** (Simpro does none).
  - **Three coexisting client-identity schemes**, resolved at `/authorize` in
    order: static client → DCR → CIMD. DCR client_ids are random opaque strings
    specifically so they're unambiguous against URL-shaped CIMD ids and static ids
    (static ids are forbidden from being URLs).
  - **CIMD SSRF guard**: resolves the host once, classifies the resolved *bytes*
    (canonicalizing IPv4-mapped IPv6 — a string-prefix check is defeated by
    `::ffff:` literals), then **pins the undici fetch to that address** so a DNS
    rebind can't swing to a private IP between check and connect.
  - The redirect to Simpro **must carry `client_id`** (Simpro 400s "invalid client"
    without it) and is **identical across all three schemes** — the downstream
    client's identity never reaches Simpro, which holds one fixed registration.

### Tool surface design (read this before adding a tool)

The surface is **hybrid**: a small set of intent/workflow tools **plus a generic
escape hatch** (`find_operation` → `simpro_api_get`/`simpro_api_post`/`simpro_api_put`/`simpro_api_delete`) that reaches
all ~1,500 Simpro endpoints. A new endpoint does **not** need a dedicated tool — it's
already reachable via the escape hatch. A tool earns a dedicated slot only if it is:

- **multi-call orchestration** (e.g. `get_breakdown`, `duplicate_work`, `customer_overview`),
- a **consolidation** of several endpoints (e.g. line-item tools across 7 types,
  `find_customers` hiding the company/individual split), or
- a **high-traffic guarded entry point** (e.g. `find_work`, `create_work`).

Thin single-endpoint update/delete verbs intentionally live in the escape hatch.

### Key files

| File | Role |
|------|------|
| `src/index.ts` | Transport selection (stdio vs stateless HTTP), per-request logging tee. |
| `src/config.ts` | Dependency-free `.env` loader + `loadConfig()`. Precedence: existing env → `$SIMPRO_ENV_FILE` → repo-root `.env`. |
| `src/simproClient.ts` | HTTP client: URL building, rate limiter, 429 retry, pagination, async token resolution (bearer / OAuth provider / api-key) + 401 refresh-retry. |
| `src/auth/simproToken.ts` | The shared Simpro token contract (`fetchSimproToken`) + the stdio `ClientCredentialsProvider`. Used by the broker and stdio. |
| `src/auth/authCodeProvider.ts` | stdio `authorization_code` provider: refresh-token cache (`.simpro-tokens.json`) + lazy re-auth via the browser flow. |
| `src/auth/authCodeFlow.ts` | One-time browser login over a fixed-port localhost callback; returns the Simpro refresh token. |
| `src/login.ts` | `npm run login` entry — runs the `authorization_code` browser flow and caches the token without starting the server. |
| `src/tools.ts` | All MCP tool registrations + helpers (~990 lines; the bulk of the logic). |
| `src/billing.ts` | Pure logic for `find_unsent_invoices` / `find_uninvoiced_work`: cutoff resolution, schedule/claim/invoice joins. |
| `src/lineItems.ts` | The 7 cost-center item types: URL segment, required anchor field, supported verbs. |
| `src/downloads.ts` | `get_form` delivery: in-process `DownloadStore` singleton (TTL, memory cap), one-time `GET /downloads/{id}` route on both HTTP transports (the 256-bit id is the credential; the access log masks it), base64 parts. |
| `src/r2.ts` | `SIMPRO_DOWNLOAD_STORE=r2`: puts forms in a private R2 bucket (SigV4 via `aws4fetch`) and returns presigned GET links; deletes each object after the TTL. The in-memory copy is still kept for the base64 fallback. |
| `src/uploads.ts` | Chunked attachment upload: in-process `UploadStore` singleton (TTL sessions, memory cap), join + SHA-256 verify, background post with dedupe + retry. |
| `src/catalog.ts` | Loads `simpro-api-index.json`, keyword-scores endpoints for `find_operation`. |
| `src/format.ts` | Output shaping: HTML rich-text → compact text/markdown, recursive cleaning. |
| `data/simpro-api-index.json` | Prebuilt index of ~1,500 endpoints (method/path/summary/tags/params). Ships with the build. |
| `scripts/copy-data.mjs` | Copies `data/` → `dist/data/` so `dist/` is self-contained in prod. |
| `tsconfig.test.json` | Test build: compiles `src/` + `test/` to `dist-test/` for `node --test`. |

## Hard-won Simpro API constraints for Claude (don't re-learn these)

These are non-obvious and were verified live; the code comments hold the full detail. You can't read the Simpro API documentation because they are mean and block access. 

- **`search` is a match scheme, not free text.** Simpro's `search` query param only
  accepts `all` (AND) / `any` (OR). Passing keywords → `422`. Free-text matching is
  done with **wildcard column filters** (`%kw%`). `buildSearchQuery()` in `tools.ts`
  encapsulates this — use it; don't pass keywords to `search`.
- **Trailing-slash routing is load-bearing.** Item routes ending in `/{id}` must have
  **no** trailing slash; collection routes must **have** one. The wrong slash → opaque
  `404 Invalid route`. `normalizePath()` keys off whether the last segment is numeric.
- **Bulk routes use `/multiple/`.** POSTing an *array* to a bare collection makes Simpro
  read index 0 as a column name (`422 /0: Invalid column`). For many items, append
  `/multiple/` (see `manage_line_items`).
- **`Post-Mode: merge` doesn't work.** Simpro documents it (increment a matching line's Qty), but
  live it 422s with a bogus "currently opened by another user" lock error on both `/multiple/` and
  the bare collection, even while holding the lock. To bump a qty, PATCH the line's `Total.Qty`.
- **Writes often return 204 No Content** → `data` is `undefined`. `ok()` serializes that
  to `{success:true}` so a successful write doesn't look like a JSON error.
- **Rate limit is 10 req/s per integration**, shared across all users on the Cowork
  OAuth client. The token-bucket limiter runs at ~8/s with burst and is a
  **process-wide singleton** (`sharedLimiter` in `simproClient.ts`), NOT a
  `SimproClient` field — so the fresh per-request clients the HTTP transports build
  all draw from one bucket and concurrent requests throttle together. (As an
  instance field it was effectively defeated: each request started with a full
  bucket.) This is correct because the server is single-instance; load-balancing
  across processes would need a cross-instance limiter (Redis), but the upstream
  10/s ceiling makes scaling out pointless. Simpro sends no `Retry-After`/rate-limit
  headers, so 429 uses our own exponential backoff with jitter (capped under
  Cowork's 30s/call budget).
- **Attachments are whole-file only.** `POST {quotes|jobs}/{id}/attachments/files/` takes
  `{Filename, Base64Data}` in one request; there is no append, so `*_attachment_upload*` tools
  join chunks in-process first. Attachment `ID`s are **strings**, not numbers. Upload sessions
  live in a process-wide singleton (same single-instance assumption as the limiter), and the
  background post uses the bearer from the `finish` request, which HTTP modes can't refresh.
- **Bulk `/multiple/` answers 200 even when items fail.** Each element carries its own
  `status`; `summarizeBulk()` leads the result with a `{total, succeeded, failed}` tally and
  the failed items' errors so a batch of 404s can't read as success.
- **Open records are locked.** Simpro locks a quote, job, cost centre (and other records) while
  someone has it open in the UI; writes 422 with "This quote is currently locked by <name>".
  There are POST/DELETE `…/lock/` routes but no GET, so a lock can't be inspected or waited on.
  `footgunHint()` tells the agent to have the user close the item in Simpro. Never DELETE the
  lock to force a write.
- **Pre-builds are set price or standard price, on separate routes.** Each ID answers on only
  one of `prebuilds/setPrice/{id}` / `prebuilds/standardPrice/{id}` (the other 404s "…-price
  prebuild not found"); the generic `prebuilds/` list shows which via `_href`. A standard-price
  pre-build's price can't be set via `TotalEx` (422 "add a default labour rate") or with
  `MaterialSale: 'Default'` (422); send `MaterialSale: 'None'` + `MaterialSellPrice`, and attach
  materials first: without them a bulk update reports success but the price stays 0.
- **Sites are top-level.** List a customer's sites at `sites/` filtered by `Customers.ID`;
  create with `Customers: [id]`. `customers/{id}/sites/` doesn't exist.
- **Quote/job `Description` is rich text (HTML)**; plain-text line breaks collapse. Cost centre
  `Notes` are plain text.
- **Filter schedules by job with `JobID`, not `Reference`.** `schedules/` takes `JobID=in(...)` (and the usual
  operators), so many jobs' bookings come back in one paged query.
  `Reference=in(<jobIDs>)` returns **0 rows with no error**, `Reference=in(<a-b>,…)` 422s ("cannot contain more
  than 1 '-'"), and `Project.ID` 422s ("does not allow search requests on its child objects").
- **Cost-centre stage is only readable in bulk from the job log.** `jobCostCenters/` has no stage (a `Stage` filter
  is silently ignored), the `jobs/` `display=all` embed omits it, and `Sections.CostCenters.Stage` 422s. `logs/jobs/`
  takes `JobID=in(...)` + a `Message` wildcard and records `Updated Stage from "X" to "Y" for Cost Centre … (#job-cc)`
  with `Staff` and `DateLogged`; take the latest change per cost centre. Simpro sets Complete **without** a log line
  when a cost centre is fully claimed, and on some variations, so the log reflects manual marks only.
- **Unclaimed cost centres omit `Claimed`.** On `jobs/` with `display=all`, a cost centre never invoiced has no
  `Claimed` block; treat it as 0% claimed. `invoices/` accepts `Jobs.ID=in(...)`.
- **Per-item jobs have no cost-centre `Claimed`.** Their claims are on each item instead
  (`Items.{Prebuilds,OneOffs,Labors,Catalogs,ServiceFees}[].Claimed.ToDate.Amount.ExTax`), which sum to the invoice
  claims; Pending invoices count, credit notes don't. An invoice lists every cost centre on its job in `CostCenters`,
  with `Claim.ExTax` 0 on the ones it didn't claim.
- **Retention release invoices show full claims.** In the `invoices/` list a release is a `TaxInvoice` whose
  `CostCenters[].Claim` equals the cost-centre totals. Detect it by `RetainageRebate[].ExTax > 0`. Fetch one at
  `invoices/retainages/{id}`; the plain route 404s.
- **Invoice sends are only visible in the log.** `logs/customerInvoices/` gets an `Emailed <recipients> Invoice no. N`
  line per send; `Message` takes a case-insensitive `%wildcard%` filter and combines with `CustomerInvoiceID=in(...)`.
  The `Sent to Client` status is no evidence of a send: Simpro sets it automatically when the invoice is viewed.
- **Forms render as PDF from `viewForm`.** `GET {jobs|quotes|invoices}/{id}/viewForm/{templateID}` (no trailing slash) returns the
  raw PDF (`application/pdf`, `Content-Disposition` filename), not JSON or base64; the index's `{FileName, MimeType}` is wrong.
  List templates at `…/{id}/formTemplates/`. Word templates also come back as PDF (no query param or `Accept` changes it).
  Each render differs by a few bytes, so `get_form` fetches once and serves URL and base64 parts from that copy.
  Template names carry a format suffix ("Quote - Description (PDF)"); `pickTemplate` ignores it when matching the defaults.
- **Customer statements are a template-less `viewForm`.** `GET customers/{id}/statements/viewForm` (no trailing slash; `viewForm/` 404s)
  returns the PDF directly; optional `StartDate`/`EndDate` (YYYY-MM-DD, bad dates 422). There's no `formTemplates` route for it.
  `customers/{id}/statements/invoices/` (trailing slash required) lists the statement's invoices as JSON. `…/statements/paymentLink/`
  503s "online payment is not enabled" unless Simpro's online payments are set up.
- **`oneOff` sell price**: write `SellPriceExDiscount` (number) or
  `EstimatedCost`+`Markup`; never POST `SellPrice: { ExTax }` (that's the read shape →
  422). See `ITEM_TYPES.oneOff.createHint`.

## Conventions

- **`ok()` / `fail()`** in `tools.ts` wrap every tool result. `fail()` surfaces Simpro's
  structured `{path, message, value}` errors legibly — keep using them.
- **Never log to stdout** — stdio transport owns it. All diagnostics go to `console.error`.
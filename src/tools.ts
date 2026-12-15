import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Config } from "./config.js";
import { SimproClient, SimproError, topLevelRoute } from "./simproClient.js";
import { cleanRichText, applyLean } from "./format.js";
import { searchEndpoints, getEndpoint, closestRoutes } from "./catalog.js";
import {
  ITEM_TYPES,
  ITEM_TYPE_KEYS,
  itemCollectionPath,
  planLineItemOps,
  validateLineItemOps,
  type ItemType,
  type LineItemOp,
} from "./lineItems.js";
import { selectRecords, columnsForFields, describeRecord } from "./select.js";
import type { VersionChecker, UpdateInfo } from "./versionCheck.js";
import { sharedUploadStore, validateStart, UploadError, CHUNK_MAX_BYTES, ALLOWED_EXTENSIONS } from "./uploads.js";
import { sharedDownloadStore, partBytesFor, partCount, partOf, DOWNLOAD_PATH_PREFIX } from "./downloads.js";
import { sharedR2Store, R2Store } from "./r2.js";
import {
  chunk,
  mapLimit,
  isIsoDate,
  localToday,
  resolveCutoff,
  parseReference,
  wildcard,
  shapeUnsentInvoices,
  buildUninvoicedReport,
  markedCompleteFromLogs,
  STAGE_LOG_FILTER,
  UNINVOICED_CHECKS,
  type MarkedComplete,
  type UninvoicedCheck,
  type ScheduleRow,
  type JobCostCenterRow,
} from "./billing.js";

// One-line agent-facing update notice (stdio surfaces it on a tool result; HTTP logs it instead).
export function formatUpdateNotice(u: UpdateInfo): string {
  return (
    `A newer version of simpro-mcp-server is available: ${u.latest} (running ${u.current}).` +
    (u.notice ? ` ${u.notice}` : "") +
    (u.url ? ` See ${u.url}.` : "")
  );
}

type ToolResult = { content: Array<{ type: "text"; text: string }> };

// Append the update notice as an extra content block. Pure; the once-per-session latch lives in
// registerTools (it owns the `sent` flag).
export function appendUpdateNotice(result: ToolResult, update: UpdateInfo | undefined): ToolResult {
  if (!update) return result;
  return { content: [...result.content, { type: "text", text: formatUpdateNotice(update) }] };
}

// Deprecated argument name -> its replacement.
export type ArgAliases = Record<string, string>;
export type AliasUse = { alias: string; name: string };

export function resolveArgAliases(
  args: Record<string, unknown>,
  aliases: ArgAliases,
): { args: Record<string, unknown>; used: AliasUse[]; conflict?: string } {
  const out: Record<string, unknown> = { ...args };
  const used: AliasUse[] = [];
  for (const [alias, name] of Object.entries(aliases)) {
    if (out[alias] === undefined) continue;
    if (out[name] !== undefined && JSON.stringify(out[name]) !== JSON.stringify(out[alias])) {
      return { args, used, conflict: `Pass ${name} or its deprecated alias ${alias}, not both with different values.` };
    }
    out[name] ??= out[alias];
    delete out[alias];
    used.push({ alias, name });
  }
  return { args: out, used };
}

export function formatDeprecationNotice(used: AliasUse[]): string {
  const list = used.map((u) => `'${u.alias}' (use '${u.name}')`).join(", ");
  return (
    `Deprecated argument name${used.length > 1 ? "s" : ""}: ${list}. ` +
    `${used.length > 1 ? "These" : "This"} will be removed in a future version of simpro-mcp-server; use the new name${used.length > 1 ? "s" : ""} from now on.`
  );
}

export function aliasArg<T extends z.ZodTypeAny>(schema: T, name: string): z.ZodOptional<T> {
  return schema.optional().describe(`Deprecated alias of ${name}; will be removed in a future version.`) as z.ZodOptional<T>;
}

// The SDK wraps a raw input shape in a plain z.object(), which silently strips keys it doesn't know. A
// misnamed argument (e.g. `params` for `query`) then vanishes and the call runs unfiltered, returning
// plausible but wrong data. Strict objects reject it instead, naming the arguments the tool accepts,
// and advertise additionalProperties: false in tools/list. Aliases are in the shape, so they still pass.
export function strictInput<S extends z.ZodRawShape>(shape: S): z.ZodObject<S, z.core.$strict> {
  const accepted = Object.keys(shape);
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `Unknown argument${issue.keys.length > 1 ? "s" : ""}: ${issue.keys.join(", ")}. ` +
          (accepted.length ? `This tool accepts: ${accepted.join(", ")}.` : "This tool takes no arguments.")
        : undefined,
  });
}

function okWithBudget(data: unknown, maxBytes = Number.POSITIVE_INFINITY, doLean = false) {
  const cleaned = doLean ? applyLean(cleanRichText(data)) : cleanRichText(data);
  const text = cleaned === undefined ? JSON.stringify({ success: true }) : JSON.stringify(cleaned);

  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    const count = Array.isArray(cleaned)
      ? cleaned.length
      : Array.isArray((cleaned as { rows?: unknown[] } | undefined)?.rows)
        ? (cleaned as { rows: unknown[] }).rows.length
        : undefined;
    const pagination = (cleaned as { pagination?: unknown } | undefined)?.pagination;
    const note =
      `Result withheld: ${bytes} bytes exceeds the ${maxBytes}-byte response budget` +
      (count !== undefined ? ` (${count} rows on this page)` : "") +
      ". Narrow the request — request fewer columns, a smaller pageSize, or tighter filters — then retry.";
    return { content: [{ type: "text" as const, text: JSON.stringify({ tooLarge: true, bytes, maxBytes, rows: count, pagination, note }) }] };
  }
  return { content: [{ type: "text" as const, text }] };
}
export type SimproFieldError = { path?: string; message?: string; value?: unknown };

// Known Simpro footguns where the raw 422 path/message is opaque. Maps a matched error to a
// concrete fix hint so the agent self-corrects (per the "clearer errors, no silent translation" rule).
export function footgunHint(e: SimproFieldError): string | undefined {
  const path = (e.path ?? "").toLowerCase();
  const message = e.message ?? "";
  // Live: POSTing SellPrice.ExTax → path "/SellPrice/ExTax", message "This API Column does not allow POST requests."
  if (path.includes("sellprice")) {
    return "SellPrice as an object ({ ExTax, IncTax }) is the read shape and is rejected on writes. SellPrice as a plain number is deprecated but still accepted. To set a one-off's price, prefer SellPriceExDiscount (a number) for an exact sell, or EstimatedCost + Markup.";
  }
  // Live: "This quote is currently locked by Jane Citizen. Please try again later."
  const lock = message.match(/currently locked by ([^.]+)/i);
  if (lock) {
    return (
      `The record is open in Simpro by ${lock[1].trim()}, and Simpro locks it until they close it. ` +
      "The API can't read who holds a lock or when it clears, so retrying won't help. Tell the user the item is locked " +
      "and must be closed inside Simpro, then retry. Don't DELETE the …/lock/ route to force the write."
    );
  }
  if (/(standard|set)-price prebuild not found/i.test(message)) {
    return (
      "Pre-builds are either set price (/prebuilds/setPrice/{id}) or standard price (/prebuilds/standardPrice/{id}), and each ID " +
      "answers on only one route. GET prebuilds/ with columns 'ID,_href' shows which route each pre-build uses."
    );
  }
  if (/Material Sell mode is 'Default'/i.test(message) || /add a default labour rate/i.test(message)) {
    return (
      "A standard-price pre-build's price comes from its materials and labour, so TotalEx can't be set directly. Send " +
      "{ MaterialSale: 'None', MaterialSellPrice: <price> }. The price only sticks once the pre-build has materials " +
      "(POST prebuilds/{id}/catalogs/); without them an update can report success while the price stays 0."
    );
  }
  return undefined;
}

function formatFieldErrors(errors: SimproFieldError[]): string {
  return errors
    .map((e) => {
      const hint = footgunHint(e);
      return (
        `  - ${e.path ?? "(root)"}: ${e.message}${e.value !== undefined && e.value !== null ? ` (got: ${JSON.stringify(e.value)})` : ""}` +
        (hint ? `\n    → ${hint}` : "")
      );
    })
    .join("\n");
}

export type RouteContext = { method: string; path: string };

export function routeHint(err: SimproError, ctx: RouteContext | undefined): string | undefined {
  if (!ctx || err.status !== 404) return undefined;
  const errors = (err.body as { errors?: SimproFieldError[] } | undefined)?.errors ?? [];
  if (!errors.some((e) => /invalid route/i.test(e.message ?? ""))) return undefined;
  const near = closestRoutes(ctx.method, ctx.path);
  if (!near.length) return "→ Simpro has no such route. Use find_operation to get the exact path.";
  return `→ Simpro has no such route. Closest ${ctx.method} routes: ${near.join(", ")}. Use find_operation if none fit.`;
}

export function fail(err: unknown, ctx?: RouteContext) {
  let msg: string;
  if (err instanceof SimproError) {
    const body = err.body as { errors?: SimproFieldError[] } | undefined;
    if (body?.errors?.length) {
      msg = `${err.message}\n${formatFieldErrors(body.errors)}`;
    } else {
      msg = `${err.message}${err.body ? `\n${JSON.stringify(err.body)}` : ""}`;
    }
    const hint = routeHint(err, ctx);
    if (hint) msg += `\n${hint}`;
  } else {
    msg = err instanceof Error ? err.message : String(err);
  }
  return { isError: true, content: [{ type: "text" as const, text: msg }] };
}

type BulkItem = { status: number; headers?: Record<string, unknown>; body?: unknown };

function isBulkResponse(body: unknown): body is BulkItem[] {
  return (
    Array.isArray(body) &&
    body.length > 0 &&
    body.every((r) => r && typeof r === "object" && typeof (r as BulkItem).status === "number")
  );
}

// A /multiple/ call answers 200 even when every item inside failed, so lead with the tally.
export function summarizeBulk(body: unknown): unknown {
  if (!isBulkResponse(body)) return body;
  const failed = body.filter((r) => r.status >= 400);
  const summary: Record<string, unknown> = {
    bulk: { total: body.length, succeeded: body.length - failed.length, failed: failed.length },
  };
  if (failed.length) {
    summary.failures = failed.map((r) => {
      // Live: a failed item's body arrives as a JSON string, not an object.
      let itemBody: unknown = r.body;
      if (typeof itemBody === "string") {
        try {
          itemBody = JSON.parse(itemBody);
        } catch {
          // leave the raw string
        }
      }
      const errors = (itemBody as { errors?: SimproFieldError[] } | undefined)?.errors;
      return {
        batchId: r.headers?.["Batch-ID"],
        status: r.status,
        errors: Array.isArray(errors) && errors.length ? formatFieldErrors(errors) : itemBody,
      };
    });
  }
  summary.results = body;
  return summary;
}

// Each update/delete is its own request, so this bounds a call to a few seconds at the shared ~8 req/s.
const MAX_LINE_ITEM_OPS = 50;
const MAX_UNINVOICED_JOBS = 200;

const entityArg = z
  .enum(["job", "quote"])
  .describe("'job' or 'quote' — collectively 'work'. Jobs and quotes share the same structure.");

const workTypeArg = z
  .enum(["Project", "Service", "Prepaid"])
  .describe("Work type (required by Simpro): 'Project', 'Service', or 'Prepaid'.");

const DEFAULT_LIST_COLUMNS = ["ID", "Name", "Customer", "Status", "Stage", "Total", "DateIssued", "DueDate"];
const base = (entity: "job" | "quote") => (entity === "quote" ? "quotes" : "jobs");

const matchSchemeArg = z
  .enum(["all", "any"])
  .optional()
  .describe("Match scheme across filters: 'all' = AND (default), 'any' = OR. This is Simpro's `search` param — NOT a keyword field.");

function buildSearchQuery(
  keywords: string | undefined,
  searchColumns: string[],
  filters: Record<string, unknown> | undefined,
  matchScheme: "all" | "any" | undefined,
): Record<string, unknown> {
  const q: Record<string, unknown> = { ...(filters ?? {}) };
  const kw = keywords?.trim();
  if (kw) {
    const pattern = `%${kw}%`;
    for (const col of searchColumns) {
      if (q[col] === undefined) q[col] = pattern;
    }
    if (matchScheme === undefined && searchColumns.length > 1) q.search = "any";
  }
  if (matchScheme !== undefined) q.search = matchScheme;
  return q;
}

// Shape a write result so it always carries the resource id Simpro reported (from the Location /
// Resource-ID header). On a 204 (no body) this is the only id the agent gets back; on a 200/201
// the id is surfaced alongside the body so a client that lost the socket can confirm-by-id.
export function writeReceipt(body: unknown, resourceId: string | number | undefined): unknown {
  if (resourceId === undefined) return body;
  if (body === undefined) return { success: true, resourceId };
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    return rec.resourceId === undefined ? { ...rec, resourceId } : rec;
  }
  return { resourceId, result: body };
}

export const SERVER_INSTRUCTIONS = [
  "Tools for one connected Simpro account. Prefer the dedicated tools; for anything else, find_operation locates the endpoint and simpro_api_get / simpro_api_post / simpro_api_put / simpro_api_delete call it.",
  "Writes change real data. Simpro has no transactions, and bulk writes report success or failure per item, so check the tally in the result.",
  "A record someone has open in Simpro is locked: writes fail with 'currently locked by <name>'. Ask the user to close it in Simpro, then retry. Never DELETE a …/lock/ route to force a write.",
  "Simpro's `search` query param only takes 'all' or 'any'. Match free text with wildcard column filters ({ Name: '%word%' }) or a tool's `keywords` argument.",
  "Quote and job Description fields are HTML: use <p>, <br> and <ul><li>, since plain line breaks collapse.",
  "A write that returns no body comes back as { success: true } with the resourceId Simpro reported.",
].join("\n");

// Filename from Simpro's Content-Disposition, reduced to characters that are safe in a shell
// command and on every filesystem; falls back to a name built from the record.
export type FormEntity = "job" | "quote" | "invoice";

// Simpro's standard customer-facing templates; SIMPRO_FORM_DEFAULT_{JOB,QUOTE,INVOICE} override them.
export const DEFAULT_FORM_TEMPLATES: Record<FormEntity, string> = {
  job: "Job - Description",
  quote: "Quote - Description",
  invoice: "Description",
};

/**
 * The template matching `want` (an ID, or a name compared case-insensitively), if the record has it.
 * Simpro appends the format to names ("Quote - Description (PDF)"), so a trailing "(…)" is ignored.
 */
export function pickTemplate<T extends { ID: number; Name: string }>(templates: T[], want: string): T | undefined {
  const norm = (n: string) => n.trim().replace(/\s*\((pdf|docx?|csv)\)$/i, "").trim().toLowerCase();
  const w = want.trim();
  if (/^\d+$/.test(w)) return templates.find((t) => t.ID === Number(w));
  return templates.find((t) => norm(t.Name) === norm(w));
}

/**
 * `Quote_5761_Some_Street.pdf`: the record type and number, plus a short form of the record's
 * name when there is one. Simpro's own filename is ignored so every type is named the same way.
 */
export function formFilename(entity: FormEntity | "statement", id: number, name?: string | null, suffix?: string): string {
  const label = entity[0].toUpperCase() + entity.slice(1);
  let slug = (name ?? "").normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (slug.length > 40) slug = slug.slice(0, 40).replace(/_[^_]*$/, "") || slug.slice(0, 40);
  const tail = (suffix ?? "").replace(/[^A-Za-z0-9-]+/g, "_").replace(/^_+|_+$/g, "");
  return `${label}_${id}${slug ? `_${slug}` : ""}${tail ? `_${tail}` : ""}.pdf`;
}

/** The statement period for a filename: `2026-01-01_to_2026-12-15`, or `to_<end or today>`. */
export function statementPeriod(startDate?: string, endDate?: string, today = localDate()): string {
  return `${startDate ? `${startDate}_` : ""}to_${endDate ?? today}`;
}

function localDate(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function registerTools(
  server: McpServer,
  client: SimproClient,
  cfg: Config,
  versionChecker?: VersionChecker,
): void {
  // Every tool registers through here so its input schema is strict (see strictInput).
  const register = ((name: string, config: { inputSchema?: z.ZodRawShape }, cb: unknown) =>
    server.registerTool(
      name,
      { ...config, inputSchema: config.inputSchema && strictInput(config.inputSchema) },
      cb as never,
    )) as unknown as typeof server.registerTool;

  const defaultPageSize = cfg.defaultPageSize;
  const uploads = sharedUploadStore({ maxUploadBytes: cfg.maxUploadBytes, memoryBytes: cfg.uploadMemoryBytes });
  const downloads = sharedDownloadStore({ ttlMs: cfg.downloadTtlMs, memoryBytes: cfg.downloadMemoryBytes });
  const downloadPartBytes = partBytesFor(cfg.maxResultBytes);

  // Surface a "new version available" notice as an extra content block on the FIRST tool result
  // of this server's lifetime, then latch off. stdio = one long-lived server, so this fires once
  // per session; the HTTP transports rebuild per request (and log the notice instead), so they
  // pass no checker here and never reach this path.
  let updateNoticeSent = false;
  const withUpdateNotice = (result: { content: Array<{ type: "text"; text: string }> }) => {
    if (updateNoticeSent || !versionChecker) return result;
    const update = versionChecker.getUpdate();
    if (!update) return result;
    updateNoticeSent = true;
    return appendUpdateNotice(result, update);
  };

  // Wraps a handler whose tool still accepts old argument names: maps them to the new ones, enforces
  // `required` after mapping (the schema can't, since either name may carry the value), and appends a
  // deprecation notice when an alias was used.
  const withAliases =
    <R extends { content: Array<{ type: "text"; text: string }> }>(
      aliases: ArgAliases,
      required: string[],
      handler: (args: any) => Promise<R>,
    ) =>
    async (raw: Record<string, unknown>) => {
      const { args, used, conflict } = resolveArgAliases(raw, aliases);
      const withNotice = <T extends { content: Array<{ type: "text"; text: string }> }>(result: T): T =>
        used.length ? { ...result, content: [...result.content, { type: "text" as const, text: formatDeprecationNotice(used) }] } : result;
      if (conflict) return fail(new Error(conflict));
      const missing = required.filter((k) => args[k] === undefined);
      if (missing.length) return withNotice(fail(new Error(`Missing required argument${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}.`)));
      return withNotice(await handler(args));
    };

  const ok = (data: unknown) => withUpdateNotice(okWithBudget(data, cfg.maxResultBytes, false));
  const okLean = (data: unknown) => withUpdateNotice(okWithBudget(data, cfg.maxResultBytes, true));

  // POST/PUT/PATCH/DELETE through one path that echoes the resource id as a receipt.
  const okWrite = async (
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    opts: { body?: unknown; query?: Record<string, unknown> } = {},
  ) => {
    const { body, resourceId } = await client.requestWithReceipt(method, path, opts);
    return ok(writeReceipt(summarizeBulk(body), resourceId));
  };

  register(
    "find_work",
    {
      title: "Find Work (Jobs/Quotes)",
      description:
        "Search or browse jobs or quotes. `keywords` matches the Name; `filters` narrows server-side and supports operators like gt()/between()/in() and nested columns (Customer.ID). Returns one page as { rows, pagination: { page, totalPages, totalRows } }; request later pages with `page`. Returns a lean column set; `columns` adds more (a large pageSize with many columns can exceed the response budget — keep one or the other modest). Simpro can't filter or sort by total.",
      inputSchema: {
        entity: entityArg,
        keywords: z.string().optional().describe("Free-text to match on the work Name (e.g. 'Croydon'). Applied internally as a wildcard Name filter; this is plain text, not a Simpro search scheme."),
        filters: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe("Server-side column filters { Column: value }, e.g. { Stage: 'InProgress' }. Quote stages: InProgress | Complete | Approved. Job stages: Pending | Progress | Complete | Invoiced | Archived."),
        matchScheme: matchSchemeArg,
        columns: z.array(z.string()).optional().describe("Columns to return (omit for default)."),
        page: z.number().int().positive().optional(),
        pageSize: z.number().int().positive().max(250).optional().describe(`Rows per page (max 250; defaults to ${defaultPageSize}). Larger pages risk exceeding the response budget.`),
        orderby: z.array(z.string()).optional().describe("e.g. ['-ID'] for newest first."),
      },
      annotations: { title: "Find Work", readOnlyHint: true },
    },
    async ({ entity, keywords, filters, matchScheme, columns, page, pageSize, orderby }) => {
      try {
        return okLean(
          await client.getList(`${base(entity)}/`, {
            columns: columns ?? DEFAULT_LIST_COLUMNS,
            page,
            pageSize: pageSize ?? defaultPageSize,
            orderby,
            ...buildSearchQuery(keywords, ["Name"], filters, matchScheme),
          }),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "get_work",
    {
      title: "Get Work (Job/Quote)",
      description:
        "Retrieve one job or quote's top-level details by ID (no nested tree). For its structure use get_breakdown; for cost-center lines use list_line_items. Returns a lean payload (empty/null fields and Simpro's duplicate 'Revized' figures stripped; see the _lean note on the result for the rule).",
      inputSchema: {
        entity: entityArg,
        id: z.number().int().positive().describe("The job/quote Simpro ID."),
        columns: z.array(z.string()).optional().describe("Limit fields (omit for all top-level)."),
      },
      annotations: { title: "Get Work", readOnlyHint: true },
    },
    async ({ entity, id, columns }) => {
      try {
        return okLean(await client.get(`${base(entity)}/${id}`, { columns }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "create_work",
    {
      title: "Create Work (Job/Quote)",
      description:
        "Create a new job or quote. Simpro requires three fields for both: a Customer (ID), a Site (ID), and a Type ('Project' | 'Service' | 'Prepaid'). " +
        "Find a customer's sites with simpro_api_get path 'sites/' and query { 'Customers.ID': <customerID>, columns: 'ID,Name,Address' }. " +
        "A brand-new customer has no site until one is created with simpro_api_post path 'sites/' and body { Name, Address?, Customers: [<customerID>] }. " +
        "Other fields (Name, Description, DueDate, …) go in `fields`. Description is rich text (HTML): plain-text line breaks are collapsed, so use <p>, <br>, <strong> and <ul><li>.",
      inputSchema: {
        entity: entityArg,
        customerID: z.number().int().positive().optional().describe("Customer ID (required)."),
        siteID: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Site ID (required by Simpro). A customer's sites: GET sites/ filtered by { 'Customers.ID': <customerID> }."),
        type: workTypeArg,
        fields: z.record(z.string(), z.unknown()).optional().describe("Additional body fields, merged in."),
        customer: aliasArg(z.number().int().positive(), "customerID"),
        site: aliasArg(z.number().int().positive(), "siteID"),
      },
      annotations: { title: "Create Work", readOnlyHint: false, destructiveHint: false },
    },
    withAliases({ customer: "customerID", site: "siteID" }, ["customerID", "siteID"], async ({ entity, customerID, siteID, type, fields }) => {
      try {
        return await okWrite("POST", `${base(entity)}/`, {
          body: { Customer: customerID, Site: siteID, Type: type, ...(fields ?? {}) },
        });
      } catch (e) {
        return fail(e);
      }
    }),
  );

  // Only the work-level display=all read inlines the full Items tree; the costCenters collection does not (verified live).
  register(
    "get_breakdown",
    {
      title: "Get Breakdown",
      description:
        "Get a job/quote's structure in one call: every section with its cost centers. Each cost center carries an `itemCounts` map (e.g. { prebuild: 4 }) showing how many line items of each type it holds — call list_line_items once per populated type instead of probing all seven. " +
        "Pass items:true to also get every cost center's line items inline from the same call (each with its ID, description, qty and sell price) — use this to scan many cost centers or quotes without a list_line_items call each. " +
        "Inline items carry ID, the linked item (with PartNo for catalog and prebuild lines), qty, discount and sell price. Catalog lines also carry BasePrice and Markup. For a one-off's or labour line's cost (EstimatedCost, LaborRate), use list_line_items.",
      inputSchema: {
        entity: entityArg,
        id: z.number().int().positive().describe("The job/quote Simpro ID."),
        items: z.boolean().optional().describe("Include each cost center's line items inline (no extra calls). Default false."),
      },
      annotations: { title: "Get Breakdown", readOnlyHint: true },
    },
    async ({ entity, id, items }) => {
      try {
        const work = (await client.get(`${base(entity)}/${id}`, { display: "all" })) as Record<string, any>;
        const sections = (Array.isArray(work.Sections) ? work.Sections : []).map((s: any) => ({
          ID: s.ID,
          Name: s.Name,
          DisplayOrder: s.DisplayOrder,
          costCenters: (Array.isArray(s.CostCenters) ? s.CostCenters : []).map((cc: any) => {
            const { Items, ...rest } = cc;
            return { ...rest, itemCounts: countItems(Items), ...(items ? { items: Items ?? {} } : {}) };
          }),
        }));
        return okLean({ entity, id, sections });
      } catch (e) {
        return fail(e);
      }
    },
  );

  const itemLocator = {
    entity: entityArg,
    id: z.number().int().positive().describe("The job/quote Simpro ID."),
    sectionID: z.number().int().positive().describe("Section ID (from get_breakdown)."),
    costCenterID: z.number().int().positive().describe("Cost center ID (from get_breakdown)."),
    itemType: z
      .enum(ITEM_TYPE_KEYS)
      .describe("catalog | labor | oneOff | prebuild | serviceFee | stock | asset."),
  };

  register(
    "list_line_items",
    {
      title: "List Line Items",
      description:
        "List line items of one type within a cost center. Get sectionID + costCenterID from get_breakdown (its itemCounts tells you which types are populated, so you can call this once per populated type instead of probing all seven). Returns { rows, _lean }: each row's SellPrice is slimmed to ExTax (+ ExDiscountExTax only when a discount applies) and the _lean note on the result states the leaning rule. " +
        "Valid `columns` vary by type and an unknown one is a 422 (there is no CostPrice; a line's cost is EstimatedCost). " +
        "describe_operation with GET on the cost center's item collection lists the valid columns for any type.",
      inputSchema: { ...itemLocator, columns: z.array(z.string()).optional() },
      annotations: { title: "List Line Items", readOnlyHint: true },
    },
    async ({ entity, id, sectionID, costCenterID, itemType, columns }) => {
      try {
        const path = itemCollectionPath(entity, id, sectionID, costCenterID, itemType as ItemType);
        return okLean(await client.get(path, { columns }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // Fresh schemas per branch: shared ones serialize as a $ref that some MCP clients don't resolve.
  const lineItemType = () => z.enum(ITEM_TYPE_KEYS).describe(itemLocator.itemType.description ?? "");
  const lineItemFields = () => z.record(z.string(), z.unknown());
  const lineItemOp = z.discriminatedUnion("op", [
    z.object({
      op: z.literal("add"),
      itemType: lineItemType(),
      fields: lineItemFields().describe("Body for the new line (required fields per type are in the tool description)."),
    }),
    z.object({
      op: z.literal("update"),
      itemType: lineItemType(),
      itemID: z.number().int().positive().describe("The line's own ID (from list_line_items), not its catalog/anchor ID."),
      fields: lineItemFields().describe("Fields to change (PATCH: omit what stays the same)."),
    }),
    z.object({
      op: z.literal("delete"),
      itemType: lineItemType(),
      itemID: z.number().int().positive().describe("The line's own ID (from list_line_items)."),
    }),
  ]);

  register(
    "manage_line_items",
    {
      title: "Manage Line Items",
      description:
        "Add, update and delete line items in one cost center, one or many per call. Each op names its own itemType and the tool routes it to the right Simpro collection. " +
        "Ops run in the order given; consecutive adds of the same type are sent as one bulk request. " +
        "add — required fields per type: " +
        ITEM_TYPE_KEYS.map((k) => `${k}: ${ITEM_TYPES[k].createHint}`).join("; ") +
        ". The catalog/labor/prebuild anchor fields take a numeric ID; find_materials resolves a catalog or prebuild ID from a name or part number. " +
        "update — PATCH by the line's own itemID (from list_line_items); only the fields you pass change. Qty via fields.Total ({ Qty }); a oneOff's sell price via fields.SellPriceExDiscount (number). SellPrice as a number is deprecated but works; the SellPrice: { ExTax } object form is rejected. " +
        "To change which catalog/labor/prebuild a line points at, delete it and add the new one. " +
        "asset lines can't be updated and stock lines can't be deleted; such ops are rejected before anything is written. " +
        "To raise the qty of a line that already exists, update its Total.Qty rather than adding the item again (an add always creates a new line). " +
        "Simpro has no transactions: on the first failed op the rest are skipped (unless continueOnError) and the result lists what was done, what failed and what was skipped. " +
        "Single adds, updates and deletes carry `resourceId`; bulk adds return a per-item status tally.",
      inputSchema: {
        entity: itemLocator.entity,
        id: itemLocator.id,
        sectionID: itemLocator.sectionID,
        costCenterID: itemLocator.costCenterID,
        ops: z.array(lineItemOp).min(1).max(MAX_LINE_ITEM_OPS).describe(`Line item operations, run in order (max ${MAX_LINE_ITEM_OPS}).`),
        continueOnError: z.boolean().optional().describe("Keep running later ops after one fails. Default false (stop at the first failure)."),
      },
      annotations: { title: "Manage Line Items", readOnlyHint: false, destructiveHint: true },
    },
    async ({ entity, id, sectionID, costCenterID, ops, continueOnError }) => {
      const invalid = validateLineItemOps(ops as LineItemOp[]);
      if (invalid.length) return fail(new Error(`Nothing was written.\n${invalid.join("\n")}`));

      const steps = planLineItemOps(ops as LineItemOp[]);
      const results: Record<string, unknown>[] = [];
      let failed = 0;
      let skipped = 0;
      for (const step of steps) {
        const summary: Record<string, unknown> = { ops: step.indexes, op: step.op, itemType: step.itemType };
        if ("itemID" in step) summary.itemID = step.itemID;
        if (failed && !continueOnError) {
          skipped += step.indexes.length;
          results.push({ ...summary, status: "skipped" });
          continue;
        }
        const collection = itemCollectionPath(entity, id, sectionID, costCenterID, step.itemType);
        try {
          if (step.op === "add" && step.bodies.length > 1) {
            const bulk = summarizeBulk(
              await client.post(`${collection}multiple/`, step.bodies),
            ) as { bulk?: { failed: number } };
            const bad = bulk.bulk?.failed ?? 0;
            if (bad) failed += bad;
            results.push({ ...summary, status: bad ? "failed" : "ok", result: bulk });
            continue;
          }
          const [method, path, body] =
            step.op === "add"
              ? (["POST", collection, step.bodies[0]] as const)
              : step.op === "update"
                ? (["PATCH", `${collection}${step.itemID}`, step.fields] as const)
                : (["DELETE", `${collection}${step.itemID}`, undefined] as const);
          const { resourceId } = await client.requestWithReceipt(method, path, { body });
          results.push({ ...summary, status: "ok", ...(resourceId !== undefined ? { resourceId } : {}) });
        } catch (e) {
          failed += step.indexes.length;
          results.push({ ...summary, status: "failed", error: fail(e).content[0].text });
        }
      }
      return ok({ total: ops.length, failed, skipped, results });
    },
  );

  register(
    "convert_work",
    {
      title: "Convert / Create From",
      description:
        "Run a Simpro conversion: convert a lead to a quote, a quote to a job, or create a job from a recurring job. " +
        "No other fields are needed. (These are not in the API catalog, so this is the only way to reach them.)",
      inputSchema: {
        from: z
          .enum(["lead", "quote", "recurringJob"])
          .describe("Source type: 'lead' → quote, 'quote' → job, 'recurringJob' → job."),
        id: z.number().int().positive().describe("ID of the source lead / quote / recurring job."),
      },
      annotations: { title: "Convert / Create From", readOnlyHint: false, destructiveHint: false },
    },
    async ({ from, id }) => {
      try {
        const path =
          from === "lead"
            ? `leads/${id}/convert/`
            : from === "quote"
              ? `quotes/${id}/convert/`
              : `recurringJobs/${id}/createJob/`;
        return await okWrite("POST", path);
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "duplicate_work",
    {
      title: "Duplicate Work (Job/Quote)",
      description:
        "Clone a job or quote — including its sections, cost centers and line items — into a new one. " +
        "Optionally reassign to a different customer. Reads the source in one call and recreates it.",
      inputSchema: {
        entity: entityArg,
        id: z.number().int().positive().describe("Source job/quote ID to clone."),
        intoCustomerID: z.number().int().positive().optional().describe("Customer ID for the copy (defaults to the source's customer)."),
        name: z.string().optional().describe("Name for the copy (defaults to source name + ' (copy)')."),
        intoCustomer: aliasArg(z.number().int().positive(), "intoCustomerID"),
      },
      annotations: { title: "Duplicate Work", readOnlyHint: false, destructiveHint: false },
    },
    withAliases({ intoCustomer: "intoCustomerID" }, [], async ({ entity, id, intoCustomerID, name }) => {
      try {
        const b = base(entity);
        const src = (await client.get(`${b}/${id}`, { display: "all" })) as Record<string, any>;
        const body = buildDuplicateBody(entity, src, { intoCustomer: intoCustomerID, name });
        return await okWrite("POST", `${b}/`, { body });
      } catch (e) {
        return fail(e);
      }
    }),
  );

  register(
    "start_attachment_upload",
    {
      title: "Start Attachment Upload",
      description:
        "Begin attaching a file (up to 50 MB) to a quote or job in pieces. Use this for any file over about 700 KB: Simpro's " +
        "attachment route takes the whole file base64-encoded in one request, which is too large for one connector call beyond that size. " +
        "Order: start_attachment_upload once → upload_attachment_chunk per piece (any order, resends overwrite) → finish_attachment_upload → poll attachment_upload_status until done/failed. " +
        `Split the raw file into ${CHUNK_MAX_BYTES} bytes per chunk or fewer (before base64); a small file is just one chunk. ` +
        `Allowed types: ${ALLOWED_EXTENSIONS.join(" ")}. The file is posted byte-for-byte under its original name.`,
      inputSchema: {
        entity: entityArg,
        id: z.number().int().positive().describe("Quote or job ID to attach to."),
        filename: z.string().min(1).describe("Original filename including extension; spaces and brackets are kept."),
        size: z.number().int().positive().describe("Total file size in bytes."),
        sha256: z.string().describe("Hex SHA-256 of the whole file, checked after joining."),
        chunks: z.number().int().positive().describe(`Number of chunks the file will be sent in (each at most ${CHUNK_MAX_BYTES} bytes decoded).`),
      },
      annotations: { title: "Start Attachment Upload", readOnlyHint: false, destructiveHint: false },
    },
    async ({ entity, id, filename, size, sha256, chunks }) => {
      try {
        validateStart({ filename, size, sha256, chunks }, cfg.maxUploadBytes);
        try {
          await client.get(`${base(entity)}/${id}`, { columns: "ID" });
        } catch (e) {
          if (e instanceof SimproError && e.status === 404) throw new UploadError(`${entity} ${id} does not exist in Simpro.`);
          throw e;
        }
        const { uploadId, ...started } = uploads.start({ entity, id, filename, size, sha256, chunks });
        return ok({ uploadID: uploadId, ...started });
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "upload_attachment_chunk",
    {
      title: "Upload Attachment Chunk",
      description:
        "Send one piece of a file started with start_attachment_upload. Indexes are 0-based, may arrive in any order or in parallel, and resending an index overwrites it. " +
        "Returns how many of the chunks have arrived.",
      inputSchema: {
        uploadID: z.string().min(1).optional().describe("uploadID from start_attachment_upload (required)."),
        index: z.number().int().min(0).describe("0-based chunk index."),
        data: z.string().min(1).describe(`Base64 of this chunk's raw bytes (at most ${CHUNK_MAX_BYTES} bytes decoded).`),
        uploadId: aliasArg(z.string().min(1), "uploadID"),
      },
      annotations: { title: "Upload Attachment Chunk", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    withAliases({ uploadId: "uploadID" }, ["uploadID"], async ({ uploadID, index, data }) => {
      try {
        return ok(uploads.putChunk(uploadID, index, data));
      } catch (e) {
        return fail(e);
      }
    }),
  );

  register(
    "finish_attachment_upload",
    {
      title: "Finish Attachment Upload",
      description:
        "Join and verify (size, SHA-256) all chunks of an upload, then attach the file to the quote/job in the background. " +
        "Returns status 'working' (poll attachment_upload_status), or 'failed' with nothing posted if verification fails. Refused while chunks are missing (names them). Safe to call again — never attaches twice.",
      inputSchema: {
        uploadID: z.string().min(1).optional().describe("uploadID from start_attachment_upload (required)."),
        uploadId: aliasArg(z.string().min(1), "uploadID"),
      },
      annotations: { title: "Finish Attachment Upload", readOnlyHint: false, destructiveHint: false },
    },
    withAliases({ uploadId: "uploadID" }, ["uploadID"], async ({ uploadID }) => {
      try {
        return ok(uploads.finish(uploadID, client));
      } catch (e) {
        return fail(e);
      }
    }),
  );

  register(
    "attachment_upload_status",
    {
      title: "Attachment Upload Status",
      description:
        "Status of a chunked attachment upload: collecting (with chunks received), working, done (with Simpro's string attachmentId), or failed (with the reason).",
      inputSchema: {
        uploadID: z.string().min(1).optional().describe("uploadID from start_attachment_upload (required)."),
        uploadId: aliasArg(z.string().min(1), "uploadID"),
      },
      annotations: { title: "Attachment Upload Status", readOnlyHint: true },
    },
    withAliases({ uploadId: "uploadID" }, ["uploadID"], async ({ uploadID }) => {
      try {
        return ok(uploads.status(uploadID));
      } catch (e) {
        return fail(e);
      }
    }),
  );

  const formSeg = (entity: FormEntity) => (entity === "job" ? "jobs" : entity === "quote" ? "quotes" : "invoices");
  // A record's PDF templates, deduplicated (Simpro lists a template once per format it offers).
  const pdfTemplates = async (entity: FormEntity, id: number) => {
    const list = (await client.getAllPages(`${formSeg(entity)}/${id}/formTemplates/`)) as Array<{ ID: number; Name: string; Type: string }>;
    const seen = new Set<number>();
    return list.filter((t) => t.Type === "pdf" && !seen.has(t.ID) && seen.add(t.ID)).map((t) => ({ ID: t.ID, Name: t.Name }));
  };

  // A customer's display name for a statement filename; undefined if it can't be read.
  const customerLabel = async (id: number): Promise<string | undefined> => {
    try {
      const c = (await client.get(`customers/companies/${id}`, { columns: "ID,CompanyName" })) as { CompanyName?: string };
      return c?.CompanyName;
    } catch {
      try {
        const c = (await client.get(`customers/individuals/${id}`, { columns: "ID,GivenName,FamilyName" })) as { GivenName?: string; FamilyName?: string };
        return [c?.GivenName, c?.FamilyName].filter(Boolean).join(" ") || undefined;
      } catch {
        return undefined;
      }
    }
  };

  register(
    "list_form_templates",
    {
      title: "List Form Templates",
      description:
        "List the PDF form templates (ID, Name) a job, quote or invoice can be rendered with, and which one get_form uses by default. " +
        "Only needed for a form other than the standard customer PDF: pass the chosen ID to get_form as templateId.",
      inputSchema: {
        entity: z.enum(["job", "quote", "invoice"]).describe("Record type."),
        id: z.number().int().positive().describe("Job, quote or invoice ID."),
      },
      annotations: { title: "List Form Templates", readOnlyHint: true, openWorldHint: true },
    },
    async ({ entity, id }: { entity: FormEntity; id: number }) => {
      try {
        const templates = await pdfTemplates(entity, id);
        const want = cfg.formDefaults?.[entity] ?? DEFAULT_FORM_TEMPLATES[entity];
        const def = pickTemplate(templates, want);
        return ok({ entity, id, defaultTemplate: def ?? null, templates, next: "Call get_form with entity, id and templateId to render one." });
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "get_form",
    {
      title: "Get Form (PDF)",
      description:
        "Download a job, quote or invoice as a PDF from one of its Simpro form templates, or a customer's statement. " +
        "Call with entity + id: that returns the standard customer PDF (the record type's default template) in one call. " +
        "For a different form, get the record's template IDs with list_form_templates and pass templateId. " +
        "Statements: entity 'statement' with the customer's ID as id, plus optional startDate/endDate (YYYY-MM-DD; default is everything up to today). Statements have one layout, so no templateId. " +
        "Where the server is set up for it, the reply has a short-lived `url`: download it and save it as `filename`. " +
        "Base64 is only a fallback for when fetching that URL has failed (or the server has no URL, as on a local stdio server): " +
        "it costs one tool call per ~70 KB part, so tell the user before starting it. " +
        "To fall back, call again with the reply's downloadId and part 0, 1, …, decode each part, join them in order and check the sha256. " +
        "Only PDF is available; Word templates also render as PDF.",
      inputSchema: {
        entity: z.enum(["job", "quote", "invoice", "statement"]).optional().describe("Record type (required unless downloadId is given). 'statement' is a customer statement."),
        id: z.number().int().positive().optional().describe("Job, quote or invoice ID, or the customer ID for a statement (required unless downloadId is given)."),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Statements only: first date of the period (YYYY-MM-DD)."),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Statements only: last date of the period (YYYY-MM-DD). Default today."),
        templateId: z.number().int().positive().optional().describe("Form template ID from list_form_templates. Omit for the record type's default (standard customer PDF)."),
        delivery: z.enum(["url", "base64"]).optional().describe("'url' (default). 'base64' only after a URL download has failed."),
        downloadId: z.string().min(1).optional().describe("From an earlier get_form reply, to fetch a base64 part after the URL failed."),
        part: z.number().int().min(0).optional().describe("0-based base64 part to fetch with downloadId."),
      },
      annotations: { title: "Get Form (PDF)", readOnlyHint: true, openWorldHint: true },
    },
    async ({ entity, id, templateId, startDate, endDate, delivery, downloadId, part }: {
      entity?: FormEntity | "statement";
      id?: number;
      templateId?: number;
      startDate?: string;
      endDate?: string;
      delivery?: "url" | "base64";
      downloadId?: string;
      part?: number;
    }) => {
      const raw = (data: unknown) => withUpdateNotice({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });
      const basePart = (did: string, f: { filename: string; sha256: string; bytes: Buffer }, n: number) => {
        const parts = partCount(f.bytes.length, downloadPartBytes);
        if (n >= parts) throw new Error(`part ${n} doesn't exist; this file has ${parts} part(s), numbered 0 to ${parts - 1}.`);
        return {
          downloadId: did,
          filename: f.filename,
          bytes: f.bytes.length,
          sha256: f.sha256,
          part: n,
          parts,
          ...(n + 1 < parts ? { next: `Call get_form with downloadId and part ${n + 1}.` } : { next: "Last part. Decode each part's base64, join in order, and check the sha256." }),
          base64: partOf(f.bytes, n, downloadPartBytes),
        };
      };
      try {
        if (downloadId) {
          const f = downloads.get(downloadId);
          if (!f) return fail(new Error("That download has expired or was already fetched by URL. Call get_form again for a fresh one."));
          return raw(basePart(downloadId, f, part ?? 0));
        }
        if (!entity || !id) return fail(new Error("entity and id are required (or downloadId to continue a base64 download)."));
        if (entity !== "statement" && (startDate || endDate)) return fail(new Error("startDate/endDate apply only to entity 'statement'."));
        if (entity === "statement" && templateId !== undefined) return fail(new Error("Statements have one layout; drop templateId."));
        if (startDate && endDate && startDate > endDate) return fail(new Error("startDate is after endDate."));

        let template: { ID: number; Name: string } | undefined;
        let bytes: Buffer, headers: Headers, filename: string;
        if (entity === "statement") {
          // No trailing slash: viewForm/ is an "Invalid route" 404, like the job/quote/invoice viewForm routes.
          const query = { ...(startDate ? { StartDate: startDate } : {}), ...(endDate ? { EndDate: endDate } : {}) };
          const [pdf, customerName] = await Promise.all([client.getBinary(`customers/${id}/statements/viewForm`, query), customerLabel(id)]);
          ({ bytes, headers } = pdf);
          filename = formFilename("statement", id, customerName, statementPeriod(startDate, endDate));
        } else {
          const seg = formSeg(entity);
          if (templateId === undefined) {
            const templates = await pdfTemplates(entity, id);
            const want = cfg.formDefaults?.[entity] ?? DEFAULT_FORM_TEMPLATES[entity];
            template = pickTemplate(templates, want);
            if (!template) {
              return ok({ entity, id, templates, note: `This record has no "${want}" template, so there's no default to use. Pick one of these and call get_form again with templateId.` });
            }
            templateId = template.ID;
          }
          // The record's name (jobs and quotes) only labels the filename; a failed lookup doesn't stop the download.
          const nameP = entity === "invoice"
            ? Promise.resolve(undefined)
            : client.get(`${seg}/${id}`, { columns: "ID,Name" }).then((r) => (r as { Name?: string } | undefined)?.Name, () => undefined);
          const [pdf, recordName] = await Promise.all([client.getBinary(`${seg}/${id}/viewForm/${templateId}`), nameP]);
          ({ bytes, headers } = pdf);
          filename = formFilename(entity, id, recordName);
        }
        if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
          const what = entity === "statement" ? `customer ${id}'s statement` : `template ${templateId}`;
          return fail(new Error(`Simpro didn't return a PDF for ${what} (got ${headers.get("content-type") ?? "no content type"}, ${bytes.length} bytes).${entity === "statement" ? "" : " Check the templateId with list_form_templates."}`));
        }
        const { id: did, file } = downloads.put(filename, "application/pdf", bytes);
        const expiresInSeconds = Math.round(downloads.ttlMs / 1000);
        const which = entity === "statement" ? { period: { startDate: startDate ?? null, endDate: endDate ?? null } } : template ? { template } : { templateId };
        const head = { filename, ...which, bytes: bytes.length, sha256: file.sha256 };
        const fallback = "Only if downloading the url fails: tell the user, then call get_form with this downloadId and part 0, 1, … for base64.";

        if ((delivery ?? "url") === "url" && cfg.r2) {
          // Presigned R2 link: the client downloads from Cloudflare, not from this server.
          const r2 = sharedR2Store(cfg.r2);
          const key = R2Store.newKey(filename);
          await r2.put(key, bytes, "application/pdf", filename);
          const url = await r2.presignGet(key, expiresInSeconds);
          setTimeout(() => r2.delete(key).catch((e) => console.error(`R2 cleanup of a form failed: ${e}`)), downloads.ttlMs + 60_000).unref();
          return raw({ ...head, url, expiresInSeconds, oneTime: false, downloadId: did, fallback });
        }
        if ((delivery ?? "url") === "url" && cfg.downloadBaseUrl) {
          const url = `${cfg.downloadBaseUrl}${DOWNLOAD_PATH_PREFIX}${did}`;
          return raw({ ...head, url, expiresInSeconds, oneTime: true, downloadId: did, fallback });
        }
        return raw({
          ...(delivery === "url" ? { note: "This server has no download URL set up (no R2 store or public URL), so the file comes as base64." } : {}),
          ...which,
          expiresInSeconds,
          ...basePart(did, file, 0),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "find_customers",
    {
      title: "Find Customers",
      description:
        "Search or browse customers (both company and individual). `keywords` matches the customer name; " +
        "`filters` supports operators like gt()/between()/in() and nested columns. " +
        "Returns ID, CompanyName, GivenName, FamilyName and _href; the _href path (customers/companies/… or customers/individuals/…) tells you which kind each is.",
      inputSchema: {
        keywords: z.string().optional().describe("Free-text to match on customer name. Mapped to a wildcard name filter internally (CompanyName, or GivenName/FamilyName for individuals)."),
        type: z.enum(["company", "individual", "all"]).optional().describe("Restrict to one customer kind (default all)."),
        filters: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("Column filters { Column: value }."),
        matchScheme: matchSchemeArg,
        columns: z.array(z.string()).optional(),
        page: z.number().int().positive().optional(),
        pageSize: z.number().int().positive().max(250).optional().describe(`Rows per page (max 250; defaults to ${defaultPageSize}). Larger pages risk exceeding the response budget.`),
      },
      annotations: { title: "Find Customers", readOnlyHint: true },
    },
    async ({ keywords, type, filters, matchScheme, columns, page, pageSize }) => {
      try {
        const seg = type === "company" ? "customers/companies/" : type === "individual" ? "customers/individuals/" : "customers/";
        // The individuals list has no CompanyName column; it matches on given/family name.
        const nameCols = type === "individual" ? ["GivenName", "FamilyName"] : ["CompanyName"];
        return okLean(
          await client.getList(seg, {
            columns: columns ?? ["ID", "CompanyName", "GivenName", "FamilyName", "_href"],
            page,
            pageSize: pageSize ?? defaultPageSize,
            ...buildSearchQuery(keywords, nameCols, filters, matchScheme),
          }),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "get_customer",
    {
      title: "Get Customer",
      description:
        "Get one customer's full details by ID, whether it is a company or an individual.",
      inputSchema: {
        id: z.number().int().positive().describe("Customer ID."),
        columns: z.array(z.string()).optional(),
      },
      annotations: { title: "Get Customer", readOnlyHint: true },
    },
    async ({ id, columns }) => {
      try {
        try {
          return okLean(await client.get(`customers/companies/${id}`, { columns }));
        } catch (e1) {
          if (e1 instanceof SimproError && e1.status === 404) {
            return okLean(await client.get(`customers/individuals/${id}`, { columns }));
          }
          throw e1;
        }
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "find_materials",
    {
      title: "Find Materials (catalog + prebuilds)",
      description:
        "Resolve a product name or part number to an ID, searching both the catalog (materials/parts) and prebuilds " +
        "(assemblies) in one call. Each match is tagged `type` 'catalog' or 'prebuild'; add it with manage_line_items " +
        "using that itemType and its ID as fields.Catalog or fields.Prebuild. " +
        "Returns id, name, partNo, type and group per match; catalog matches add tradePrice, sellPrice and uom, prebuild " +
        "matches add totalEx (standard build price ex-tax). The result's note flags matches in both collections or " +
        "same-name matches that differ only by group; surface those to the user rather than picking one.",
      inputSchema: {
        searchText: z
          .string()
          .describe("Wildcard search term — matched against name and part number on both collections (Simpro's `searchText` param)."),
        includeArchived: z.boolean().optional().describe("Include archived records (default false)."),
        pageSize: z
          .number()
          .int()
          .positive()
          .max(250)
          .optional()
          .describe(`Max rows per collection (max 250; defaults to ${defaultPageSize}).`),
      },
      annotations: { title: "Find Materials", readOnlyHint: true },
    },
    async ({ searchText, includeArchived, pageSize }) => {
      try {
        // `searchText` is Simpro's wildcard search across name/part number — token-aware, so it beats
        // our buildSearchQuery %...% substring (which needs the words contiguous). Not in the Swagger
        // spec (so not in our index), but live-verified 2026-06-23: filters on both catalogs/ and
        // prebuilds/, junk term -> [], composes with Archived=false.
        // TradePrice/SellPrice/UOM (catalog) and TotalEx (prebuild) aren't advertised on the list
        // endpoints' default columns, but — like Group — are accepted when selected explicitly
        // (live-verified 2026-06-23). UOM is an object {ID,Name} or null; TotalEx is the prebuild's
        // standard build price ex-tax. So no per-id follow-up GET is needed for price.
        const common = ["ID", "Name", "PartNo", "Group"];
        const base = { searchText, pageSize: pageSize ?? defaultPageSize };
        const archived = includeArchived ? {} : { Archived: false };

        const [catalogs, prebuilds] = await Promise.all([
          client.getList("catalogs/", { ...base, ...archived, columns: [...common, "TradePrice", "SellPrice", "UOM"] }),
          client.getList("prebuilds/", { ...base, ...archived, columns: [...common, "TotalEx"] }),
        ]);

        const tag = (rows: unknown[], type: "catalog" | "prebuild") =>
          (rows as Array<Record<string, unknown>>).map((r) => {
            const m: Record<string, unknown> = { id: r.ID, name: r.Name, partNo: r.PartNo, type };
            if (r.Group !== undefined && r.Group !== null) m.group = r.Group;
            if (type === "catalog") {
              m.tradePrice = r.TradePrice;
              m.sellPrice = r.SellPrice;
              m.uom = r.UOM ?? null;
            } else {
              m.totalEx = r.TotalEx;
            }
            return m;
          });

        const matches = [...tag(catalogs.rows, "catalog"), ...tag(prebuilds.rows, "prebuild")];

        const nullUomIds = matches
          .filter((m) => m.type === "catalog" && (m.uom === null || m.uom === undefined))
          .map((m) => m.id);

        // Flag when several matches share a name within a type — the group is what tells them apart.
        const byName = new Map<string, number>();
        for (const m of matches) {
          const key = `${m.type}|${String(m.name).trim().toLowerCase()}`;
          byName.set(key, (byName.get(key) ?? 0) + 1);
        }
        const hasCollision = [...byName.values()].some((n) => n > 1);

        const notes: string[] = [];
        if (catalogs.rows.length && prebuilds.rows.length)
          notes.push("Matched in BOTH collections (catalog material and prebuild assembly) — confirm which the user means before adding.");
        else if (matches.length === 0)
          notes.push("No matches in either collection. Loosen the search term (a single distinctive word often beats a full phrase).");
        if (hasCollision)
          notes.push("Several matches share a name — they differ by `group`. Surface the options and let the user pick the right one rather than assuming the first.");
        if (nullUomIds.length)
          notes.push(`UOM (unit of measure) is null in Simpro's catalog for ${nullUomIds.length} match(es) (IDs: ${nullUomIds.join(", ")}). The unit is unspecified upstream — don't assume one.`);

        return okLean({ matches, note: notes.length ? notes.join(" ") : undefined });
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "customer_aged_receivables",
    {
      title: "Customer Aged Receivables",
      description:
        "Aged receivables: unpaid invoices bucketed into current / 1-30 / 31-60 / 61-90 / 90+ days overdue, with the outstanding " +
        "balance per bucket and total, from each invoice's due date and balance. With customerID: that customer, invoice by invoice. " +
        "Without: every customer with an unpaid balance (the whole ledger in one call), most overdue first, with company totals; " +
        "narrow it with minDaysOverdue / minOverdue, and add each customer's invoices with includeInvoices. " +
        "Nothing is rendered: for a customer's statement PDF use get_form with entity 'statement'.",
      inputSchema: {
        customerID: z.number().int().positive().optional().describe("One customer. Omit for every customer with an unpaid balance."),
        asOf: z.string().optional().describe("Reference date YYYY-MM-DD (defaults to today)."),
        minDaysOverdue: z.number().int().min(0).optional().describe("All customers only: keep customers whose oldest unpaid invoice is at least this many days past due (1 = anything overdue). Default 0: everyone with a balance."),
        minOverdue: z.number().min(0).optional().describe("All customers only: keep customers owing at least this much overdue (past due) in total."),
        includeInvoices: z.boolean().optional().describe("All customers only: add each customer's unpaid invoices (ID, dueDate, daysOverdue, balance, bucket)."),
      },
      annotations: { title: "Customer Aged Receivables", readOnlyHint: true },
    },
    async ({ customerID, asOf, minDaysOverdue, minOverdue, includeInvoices }: {
      customerID?: number;
      asOf?: string;
      minDaysOverdue?: number;
      minOverdue?: number;
      includeInvoices?: boolean;
    }) => {
      try {
        if (asOf && !isIsoDate(asOf)) return fail(new Error(`asOf must be YYYY-MM-DD (got "${asOf}").`));
        const fields = ["ID", "DateIssued", "PaymentTerms.DueDate", "PaymentTerms.Days", "Total.BalanceDue"];
        if (customerID) {
          if (minDaysOverdue !== undefined || minOverdue !== undefined || includeInvoices !== undefined) {
            return fail(new Error("minDaysOverdue, minOverdue and includeInvoices apply only without customerID."));
          }
          const { rows } = await fetchProjected(client, "invoices/", fields, { filters: { "Customer.ID": customerID, IsPaid: false }, allPages: true });
          return ok(ageReceivables(rows, asOf, customerID));
        }
        const { rows } = await fetchProjected(
          client,
          "invoices/",
          [...fields, "Customer.ID", "Customer.CompanyName", "Customer.GivenName", "Customer.FamilyName"],
          { filters: { IsPaid: false }, allPages: true, pageSize: 250 },
        );
        return ok(ageLedger(rows, asOf, { minDaysOverdue: minDaysOverdue ?? 0, minOverdue: minOverdue ?? 0, includeInvoices: includeInvoices ?? false }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "find_unsent_invoices",
    {
      title: "Find Unsent Invoices",
      description:
        "Unpaid customer invoices that have NO invoice-log entry containing `messageContains` (default 'Emailed'), i.e. " +
        "invoices that were never emailed to the customer. Simpro writes a log line like 'Emailed <recipient> Invoice no. 1234' " +
        "each time an invoice is sent; this checks for the presence of any such line, not the latest one. A status of " +
        "'Sent to Client' does not mean it was sent: Simpro sets it automatically when the invoice is viewed. Credits are excluded " +
        "unless includeCredits is true. Matching is case-insensitive substring on the log Message.",
      inputSchema: {
        messageContains: z
          .string()
          .trim()
          .min(1)
          .default("Emailed")
          .describe("Substring to look for in the invoice log Message (case-insensitive). Default 'Emailed'. Pass e.g. a domain to check sends to a specific recipient."),
        customerID: z.number().int().positive().optional().describe("Only this customer's invoices."),
        issuedFrom: z.string().optional().describe("Only invoices issued on/after this date (YYYY-MM-DD)."),
        issuedTo: z.string().optional().describe("Only invoices issued on/before this date (YYYY-MM-DD)."),
        includeCredits: z.boolean().default(false).describe("Include credit notes (default false)."),
        asOf: z.string().optional().describe("Reference date for daysSinceIssued (YYYY-MM-DD, default today)."),
      },
      annotations: { title: "Find Unsent Invoices", readOnlyHint: true },
    },
    async ({ messageContains, customerID, issuedFrom, issuedTo, includeCredits, asOf }) => {
      try {
        for (const [k, v] of Object.entries({ issuedFrom, issuedTo, asOf })) {
          if (v && !isIsoDate(v)) return fail(new Error(`${k} must be YYYY-MM-DD (got "${v}").`));
        }
        const filters: Record<string, unknown> = { IsPaid: false };
        if (!includeCredits) filters.IsCredit = false;
        if (customerID) filters["Customer.ID"] = customerID;
        if (issuedFrom && issuedTo) filters.DateIssued = `between(${issuedFrom},${issuedTo})`;
        else if (issuedFrom) filters.DateIssued = `ge(${issuedFrom})`;
        else if (issuedTo) filters.DateIssued = `le(${issuedTo})`;

        const { rows: invoices } = await fetchProjected(
          client,
          "customerInvoices/",
          ["ID", "Customer", "Jobs", "Stage", "Status", "DateIssued", "DueDate", "Total", "IsCredit"],
          { filters, allPages: true },
        );

        // One log query per batch of invoice IDs, filtered server-side to matching messages only.
        const ids = invoices.map((r) => Number(r.ID)).filter(Number.isFinite);
        const matched = new Set<number>();
        await mapLimit(chunk(ids, 100), 3, async (batch) => {
          const logs = await client.getAllPages("logs/customerInvoices/", {
            CustomerInvoiceID: `in(${batch.join(",")})`,
            Message: wildcard(messageContains),
            columns: "ID,CustomerInvoiceID",
          });
          for (const l of logs as Array<Record<string, unknown>>) matched.add(Number(l.CustomerInvoiceID));
        });

        const today = asOf ?? localToday();
        return ok({ messageContains, ...shapeUnsentInvoices(invoices as Array<Record<string, any>>, matched, today) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "find_uninvoiced_work",
    {
      title: "Find Uninvoiced Work",
      description:
        "Cost centres on jobs in Progress or Complete that still have unclaimed value and match a check. `checks` picks which run (default both): " +
        "'scheduled' — booked on or before a cutoff date; 'markedComplete' — someone set the cost centre's stage to Complete " +
        "(read from the job log; a later change back un-marks it). Each cost centre lists the `flags` it matched. " +
        "This flags a gap, not its cause: scheduled work may be done but not invoiced, waiting on a job card or sign-off, or booked but never carried out, " +
        "so treat each result as something to check. A markedComplete cost centre left unclaimed is the stronger signal. " +
        "Set the cutoff (scheduled check only) with scheduledTo, or offsetDays back from today (e.g. offsetDays 11 on 10 Nov -> work up to 30 Oct). " +
        "Each cost centre carries claimed %, unclaimed value, the last invoice that included it, and per flag: last scheduled date and " +
        "invoicedSinceLastSchedule, or markedCompleteOn/markedCompleteBy and invoicedSinceMarkedComplete (true means a partial claim was " +
        "issued after that date). excludeStaffIDs drops schedules booked to those staff/crew. Covers at most 200 jobs; narrow with customerID or jobIDs on large books.",
      inputSchema: {
        checks: z
          .array(z.enum(UNINVOICED_CHECKS as [UninvoicedCheck, ...UninvoicedCheck[]]))
          .min(1)
          .optional()
          .describe("Which checks to run: 'scheduled', 'markedComplete'. Default both."),
        scheduledTo: z.string().optional().describe("Scheduled check: only count work booked on/before this date (YYYY-MM-DD). Overrides offsetDays."),
        offsetDays: z.number().int().min(0).optional().describe("Scheduled check: scheduledTo = asOf (default today) minus this many days. Default 0."),
        asOf: z.string().optional().describe("Reference 'today' for offsetDays and daysSinceLastScheduled (YYYY-MM-DD)."),
        scheduledFrom: z.string().optional().describe("Ignore schedules before this date (YYYY-MM-DD). Default: no lower bound."),
        excludeStaffIDs: z.array(z.number().int().positive()).optional().describe("Staff/crew IDs whose schedules are ignored (Staff.ID on schedules)."),
        customerID: z.number().int().positive().optional().describe("Only this customer's jobs."),
        jobIDs: z.array(z.number().int().positive()).optional().describe("Only these jobs."),
        minUnclaimed: z.number().min(0).optional().describe("Minimum unclaimed ex-tax value for a cost centre to be listed. Default 0.01."),
      },
      annotations: { title: "Find Uninvoiced Work", readOnlyHint: true },
    },
    async ({ checks, scheduledTo, offsetDays, asOf, scheduledFrom, excludeStaffIDs, customerID, jobIDs, minUnclaimed }) => {
      try {
        for (const [k, v] of Object.entries({ scheduledTo, asOf, scheduledFrom })) {
          if (v && !isIsoDate(v)) return fail(new Error(`${k} must be YYYY-MM-DD (got "${v}").`));
        }
        const today = asOf ?? localToday();
        const cutoff = resolveCutoff({ cutoffDate: scheduledTo, offsetDays, asOf: today });
        if (scheduledFrom && scheduledFrom > cutoff) {
          return fail(new Error(`scheduledFrom (${scheduledFrom}) is after scheduledTo (${cutoff}).`));
        }

        // 1. In-scope jobs, fanned out to one row per cost centre with its sell total and claim state.
        const jobFilters: Record<string, unknown> = { Stage: "in(Progress,Complete)" };
        if (customerID) jobFilters["Customer.ID"] = customerID;
        if (jobIDs?.length) jobFilters.ID = `in(${jobIDs.join(",")})`;
        const { pagination: jobCount } = await client.getList("jobs/", { ...jobFilters, columns: "ID", pageSize: 1 });
        if (jobCount.totalRows > MAX_UNINVOICED_JOBS) {
          return fail(
            new Error(
              `${jobCount.totalRows} jobs are in Progress/Complete; this tool caps at ` +
                `${MAX_UNINVOICED_JOBS}. Narrow with customerID or jobIDs.`,
            ),
          );
        }
        const { rows: jobRows } = await fetchProjected(
          client,
          "jobs/",
          [
            "ID",
            "Name",
            "Stage",
            "Customer",
            "Sections.ID",
            "Sections.CostCenters.ID",
            "Sections.CostCenters.Name",
            "Sections.CostCenters.Total.ExTax",
            "Sections.CostCenters.Claimed",
            // Per-item jobs have no cost-centre Claimed block; their claims are on each item. Taken whole:
            // selecting into the item arrays would make one of them the fan-out spine.
            "Sections.CostCenters.Items",
          ],
          { filters: jobFilters, allPages: true },
        );
        const ids = [...new Set(jobRows.map((r) => Number(r.ID)).filter(Number.isFinite))];
        const run = new Set(checks ?? UNINVOICED_CHECKS);
        const truncated: Array<{ source: string; jobIDs: number[]; fetchedPages: number; totalPages: number }> = [];

        // 2. Schedules for all in-scope jobs. JobID takes in() but isn't in the API index; Reference
        // silently returns nothing for in(), so don't switch to it.
        const dateFilter = scheduledFrom ? `between(${scheduledFrom},${cutoff})` : `le(${cutoff})`;
        const schedulesByJob = new Map<number, ScheduleRow[]>();
        if (run.has("scheduled")) {
          await mapLimit(chunk(ids, 100), 2, async (batch) => {
            const rows = (await client.getAllPages(
              "schedules/",
              { Type: "job", JobID: `in(${batch.join(",")})`, Date: dateFilter, columns: "ID,Date,Reference,Staff,TotalHours" },
              { onTruncated: (info) => truncated.push({ source: "schedules", jobIDs: batch, ...info }) },
            )) as ScheduleRow[];
            for (const row of rows) {
              const jobID = parseReference(row.Reference)?.jobID;
              if (jobID === undefined) continue;
              const list = schedulesByJob.get(jobID);
              if (list) list.push(row);
              else schedulesByJob.set(jobID, [row]);
            }
          });
        }

        // 3. Cost-centre stage changes from the job log. Stage isn't readable in bulk anywhere else
        // (jobCostCenters/ and the jobs/ embed omit it); the log also says who marked it and when.
        let markedComplete = new Map<number, MarkedComplete>();
        if (run.has("markedComplete")) {
          const logs: Array<Record<string, unknown>> = [];
          await mapLimit(chunk(ids, 100), 2, async (batch) => {
            const rows = await client.getAllPages(
              "logs/jobs/",
              { JobID: `in(${batch.join(",")})`, Message: STAGE_LOG_FILTER, columns: "ID,JobID,Message,Staff,DateLogged" },
              { onTruncated: (info) => truncated.push({ source: "jobLogs", jobIDs: batch, ...info }) },
            );
            logs.push(...(rows as Array<Record<string, unknown>>));
          });
          markedComplete = markedCompleteFromLogs(logs);
        }

        // 4. Invoices touching any job with a hit, one row per invoiced cost centre.
        const scheduledJobIDs = [...schedulesByJob.keys()];
        const completeJobIDs = new Set(
          (jobRows as JobCostCenterRow[]).filter((r) => markedComplete.has(Number(r.Sections?.CostCenters?.ID))).map((r) => r.ID),
        );
        const invoiceJobIDs = [...new Set([...scheduledJobIDs, ...completeJobIDs])];
        const invoices: Array<Record<string, unknown>> = [];
        await mapLimit(chunk(invoiceJobIDs, 100), 2, async (batch) => {
          const { rows } = await fetchProjected(
            client,
            "invoices/",
            ["ID", "DateIssued", "CostCenters.ID", "CostCenters.Claim.ExTax", "RetainageRebate.ExTax"],
            { filters: { "Jobs.ID": `in(${batch.join(",")})` }, allPages: true },
          );
          invoices.push(...rows);
        });

        const report = buildUninvoicedReport(jobRows as JobCostCenterRow[], schedulesByJob, invoices, {
          cutoff,
          from: scheduledFrom,
          excludeStaffIDs,
          asOf: today,
          minUnclaimed,
          checks: [...run],
          markedComplete,
        });
        return ok({
          checks: [...run],
          ...(run.has("scheduled") ? { scheduledTo: cutoff } : {}),
          ...(scheduledFrom ? { scheduledFrom } : {}),
          ...(excludeStaffIDs?.length ? { excludeStaffIDs } : {}),
          jobsChecked: ids.length,
          ...(run.has("scheduled") ? { jobsWithSchedules: scheduledJobIDs.length } : {}),
          ...(truncated.length
            ? {
                warning:
                  "Some reads hit the page limit, so some cost centres may be missing or show stale dates. " +
                  "Re-run with fewer jobIDs (and a scheduledFrom for schedules) to narrow them.",
                truncated,
              }
            : {}),
          ...report,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "staff_schedule",
    {
      title: "Staff Schedule",
      description:
        "One staff member's schedule over a date range: every booking (date, hours, blocks, reference) plus total " +
        "scheduled hours. Find a staffID with simpro_api_get path 'employees/' and query { columns: 'ID,Name' }.",
      inputSchema: {
        staffID: z.number().int().positive().describe("Employee/staff ID (Staff.ID on schedules)."),
        dateFrom: z.string().describe("Start date YYYY-MM-DD (inclusive)."),
        dateTo: z.string().describe("End date YYYY-MM-DD (inclusive)."),
      },
      annotations: { title: "Staff Schedule", readOnlyHint: true },
    },
    async ({ staffID, dateFrom, dateTo }) => {
      try {
        const { rows } = await fetchProjected(
          client,
          "schedules/",
          ["ID", "Date", "TotalHours", "Reference", "Blocks"],
          { filters: { "Staff.ID": staffID, Date: `between(${dateFrom},${dateTo})` }, allPages: true },
        );
        const totalHours = rows.reduce((s, r) => s + (Number(r.TotalHours) || 0), 0);
        return ok({ staffID, dateFrom, dateTo, count: rows.length, totalHours, schedules: rows });
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "customer_overview",
    {
      title: "Customer Overview",
      description:
        "A one-call profile of a customer: their details, open quotes, open jobs, and receivables. " +
        "Collapses several reads into a single response. " +
        "receivables.accountBalance is Simpro's AmountOwing for the customer; receivables.unpaidInvoicesTotal sums the balance due on their unpaid invoices. " +
        "The two can differ: accountBalance includes credits and overpayments sitting on paid invoices, and excludes invoices that aren't approved yet.",
      inputSchema: {
        customerID: z.number().int().positive().describe("Customer ID."),
      },
      annotations: { title: "Customer Overview", readOnlyHint: true },
    },
    async ({ customerID }) => {
      try {
        // Sequential to respect the shared rate limit; each is one cheap call.
        const customer = await getCustomerAny(client, customerID);
        const workFields = ["ID", "Name", "Stage", "Status", "Total.ExTax", "DateIssued"];
        const openQuotes = await fetchProjected(client, "quotes/", workFields, {
          filters: { "Customer.ID": customerID, Stage: "in(InProgress,Complete)", IsClosed: false },
          pageSize: 50,
        });
        const openJobs = await fetchProjected(client, "jobs/", workFields, {
          filters: { "Customer.ID": customerID, Stage: "in(Pending,Progress)" },
          pageSize: 50,
        });
        const { rows: unpaid } = await fetchProjected(client, "invoices/", ["ID", "Total.BalanceDue"], {
          filters: { "Customer.ID": customerID, IsPaid: false },
          allPages: true,
        });
        const outstanding = unpaid.reduce((s, i) => s + (Number((i.Total as any)?.BalanceDue) || 0), 0);
        // AmountOwing moves into receivables under a label so it isn't read bare next to the unpaid total.
        const { AmountOwing, ...customerRest } = (customer ?? {}) as Record<string, unknown>;
        return ok({
          customer: customerRest,
          openQuotes,
          openJobs,
          receivables: {
            ...(AmountOwing !== undefined ? { accountBalance: AmountOwing } : {}),
            unpaidInvoices: unpaid.length,
            unpaidInvoicesTotal: round2(outstanding),
          },
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "find_operation",
    {
      title: "Find Simpro Operation",
      description:
        "Search the full Simpro REST API (~1,500 endpoints) by intent to find the right operation when no dedicated tool fits — e.g. customers, invoices, catalogues, inventory, contacts, notes, attachments, updating/deleting a job/quote (for line items use manage_line_items). Returns matching endpoints with method, path, and parameters; the top results also carry a schema preview (writes: required body fields; GET: available columns). For the full body schema or full column list of any endpoint, call describe_operation. simpro_api_get runs GET endpoints; simpro_api_post / simpro_api_put / simpro_api_delete run the matching write methods. " +
        "Pre-builds come in two kinds with separate routes, set price (prebuilds/setPrice/{id}) and standard price (prebuilds/standardPrice/{id}); each ID answers on only one. The generic prebuilds/ list shows which via its `_href` column (request columns 'ID,Name,_href').",
      inputSchema: {
        intent: z.string().optional().describe("What you want to do, in keywords, e.g. 'list customer contacts' or 'update a quote' (required)."),
        method: z
          .enum(["GET", "POST", "PATCH", "PUT", "DELETE"])
          .optional()
          .describe("Optional: restrict to one HTTP method."),
        limit: z.number().int().positive().max(40).optional().describe("Max results (default 10)."),
        query: aliasArg(z.string(), "intent"),
      },
      annotations: { title: "Find Simpro Operation", readOnlyHint: true, openWorldHint: true },
    },
    withAliases({ query: "intent" }, ["intent"], async ({ intent, method, limit }) => {
      try {
        const found = searchEndpoints(intent, { method, limit: limit ?? 10 });
        // Schema preview rides only the top few hits — the agent acts on these, and
        // attaching it to every result would bloat a search the agent mostly scrolls past.
        // For a lower-ranked pick, describe_operation fetches the same detail on demand.
        const PREVIEW_COUNT = 3;
        const results = found.map((e, i) => {
          const base = { method: e.method, path: e.path, summary: e.summary, params: e.params };
          if (i >= PREVIEW_COUNT) return base;
          if (e.bodyRequired) return { ...base, requiredFields: e.bodyRequired };
          if (e.columns) return { ...base, columns: Object.keys(e.columns) };
          return base;
        });
        if (results.length === 0) return ok({ results: [], note: "No matches. Try different keywords." });
        return ok({
          results,
          note: "Call simpro_api_get (GET) or simpro_api_post / simpro_api_put / simpro_api_delete (writes) with the chosen path. {companyID} is filled automatically. Top results show requiredFields (writes) or columns (GET); for the full schema of any endpoint — including all optional body fields — call describe_operation with its method + path.",
        });
      } catch (e) {
        return fail(e);
      }
    }),
  );

  register(
    "describe_operation",
    {
      title: "Describe Simpro Operation",
      description:
        "Get the full schema for one Simpro endpoint (method + path from find_operation). For a write (POST/PUT/PATCH) returns the complete request-body schema — every field with type, required flag, enum values, and ID-hints — so you can build the body without guessing. For a GET returns the full column list of the resource. Use this when find_operation's top-result preview wasn't enough, or you picked a lower-ranked endpoint that had no inline schema.",
      inputSchema: {
        method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]).describe("HTTP method of the endpoint."),
        path: z.string().describe("Endpoint path from find_operation (templated like .../quotes/{quoteID} or a concrete path — {companyID} and ids are matched leniently)."),
      },
      annotations: { title: "Describe Simpro Operation", readOnlyHint: true, openWorldHint: true },
    },
    async ({ method, path }) => {
      try {
        const ep = getEndpoint(method, path);
        if (!ep) {
          const near = closestRoutes(method, path);
          return fail(
            new Error(
              `No endpoint found for ${method} ${path}.` +
                (near.length ? ` Closest ${method} routes: ${near.join(", ")}.` : "") +
                " Use find_operation to get the exact method + path.",
            ),
          );
        }
        const out: Record<string, unknown> = { method: ep.method, path: ep.path, summary: ep.summary };
        if (ep.body !== undefined) out.body = ep.body;
        if (ep.columns) out.columns = ep.columns;
        if (ep.body === undefined && !ep.columns) {
          out.note = "This endpoint has no body schema or column list in the index (e.g. DELETE, or a path-only operation). Its params: " + (ep.params?.join(", ") ?? "none");
        }
        return ok(out);
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "simpro_api_get",
    {
      title: "Simpro API GET",
      description:
        "Read from any Simpro REST API GET endpoint (paths from find_operation). {companyID} is auto-filled; other {placeholders} take real IDs. Covers reads in areas without a dedicated tool. " +
        "Free-text filtering on a Simpro list is NOT done via the `search` param — that param only takes 'all'/'any' (a match scheme); passing words 422s. To match free text, use a wildcard column filter: query: { Name: '%court%' }. " +
        "For convenience pass `keywords` + `keywordColumns` and this wraps each column in %…% for you (e.g. keywords:'court', keywordColumns:['Name'] → Name='%court%'). You must name the column(s) — the right one varies by resource (Name, CompanyName, GivenName/FamilyName, PartNo, Description, …); inspect a row or find_operation params if unsure. Not every column is filterable. " +
        "Use simpro_api_post / simpro_api_put / simpro_api_delete for writes.",
      inputSchema: {
        path: z
          .string()
          .trim()
          .min(1, "path is empty. Use find_operation to get the endpoint path.")
          .describe("Endpoint path. Catalog form with {companyID} (auto-filled) or a concrete /api/v1.0/... path."),
        query: z.record(z.string(), z.unknown()).optional().describe("Query params (columns, pageSize, page, orderby, and exact/operator column filters like { Stage: 'in(Progress,Complete)' }). `search` here is the match scheme 'all'/'any' only, not free text."),
        keywords: z.string().optional().describe("Free text to match. Requires keywordColumns. Wrapped as %keywords% on each named column; multiple columns default to OR (search=any)."),
        keywordColumns: z.array(z.string()).optional().describe("Column(s) the keywords match against — e.g. ['Name'] or ['GivenName','FamilyName']. You pick these; the passthrough can't know a resource's 'name' column."),
      },
      annotations: { title: "Simpro API GET", readOnlyHint: true, openWorldHint: true },
    },
    async ({ path, query, keywords, keywordColumns }) => {
      try {
        if (keywords?.trim() && !(keywordColumns && keywordColumns.length)) {
          return fail(new Error("keywords requires keywordColumns — name the column(s) to match (e.g. ['Name']). The passthrough can't guess a resource's name column."));
        }
        const q = buildSearchQuery(keywords, keywordColumns ?? [], query as Record<string, unknown> | undefined, undefined);
        return okLean(await client.request("GET", normalizePath(path), { query: q }));
      } catch (e) {
        return fail(e, { method: "GET", path });
      }
    },
  );

  register(
    "query_collection",
    {
      title: "Query Collection (multi-record field select)",
      description:
        "Fetch many records from any Simpro list endpoint and return only the dot-path fields you ask for, across nested levels — for cross-record rollups (e.g. cost-centre totals over many jobs). " +
        "Fields are full paths from the record root, e.g. 'Total.ExTax' or 'Sections.CostCenters.Total.ExTax'. " +
        "A path into an array fans the record out to one row per leaf-most element; rows come back nested, with record-level fields repeated and each array level carrying its own ID. " +
        "Naming an array itself (e.g. 'Blocks') returns the whole array as one value without fanning out. " +
        "Only the path through the most arrays fans out. Fields under a sibling array (e.g. 'Jobs.ID' next to 'CostCenters.ID' on invoices) come back on every row as an array of the selected sub-fields. When two arrays are equally deep, the one named first in fields fans out. " +
        "Returns one page as { collection, rows, pagination }. " +
        "The cost/margin `Totals` object exists only at the record top level, not inside Sections/CostCenters; for per-cost-centre cost or margin, read each cost centre directly.",
      inputSchema: {
        path: z
          .string()
          .describe("A collection (GET-multiple) path, e.g. 'jobs/', 'quotes/', 'customers/companies/', 'catalogs/'. {companyID} is auto-filled."),
        fields: z
          .array(z.string())
          .min(1)
          .describe("Full dot-paths to return, from the record root. Nested + array-crossing allowed, e.g. ['ID','Name','Sections.CostCenters.Name','Sections.CostCenters.Total.ExTax']. The deepest array crossed defines the row granularity."),
        filters: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Server-side column filters { Column: value }; supports operators (gt(), between(), in()) and nested columns (Customer.ID). Property names are case-sensitive (ID, not id)."),
        keywords: z.string().optional().describe("Free text to match. Requires keywordColumns. Wrapped as %keywords% on each named column."),
        keywordColumns: z.array(z.string()).optional().describe("Column(s) the keywords match against (e.g. ['Name']). You pick these; the right one varies by resource."),
        matchScheme: matchSchemeArg,
        page: z.number().int().positive().optional(),
        pageSize: z.number().int().positive().max(250).optional().describe(`Records (not rows) per page (max 250; defaults to ${defaultPageSize}). One record can fan out to many rows.`),
        orderby: z.array(z.string()).optional().describe("e.g. ['-ID'] for newest first."),
      },
      annotations: { title: "Query Collection", readOnlyHint: true, openWorldHint: true },
    },
    async ({ path, fields, filters, keywords, keywordColumns, matchScheme, page, pageSize, orderby }) => {
      try {
        if (keywords?.trim() && !(keywordColumns && keywordColumns.length)) {
          return fail(new Error("keywords requires keywordColumns — name the column(s) to match (e.g. ['Name'])."));
        }
        const q: Record<string, unknown> = {
          columns: columnsForFields(fields),
          display: "all",
          page,
          pageSize: pageSize ?? defaultPageSize,
          orderby,
          ...buildSearchQuery(keywords, keywordColumns ?? [], filters as Record<string, unknown> | undefined, matchScheme),
        };
        const { rows, pagination } = await client.getList(normalizePath(path), q);
        const collection = path.replace(/^\/+|\/+$/g, "");
        return okLean({ collection, rows: selectRecords(rows, fields), pagination });
      } catch (e) {
        return fail(e);
      }
    },
  );

  register(
    "describe_collection",
    {
      title: "Describe Collection Fields",
      description:
        "List the dot-path fields query_collection can select on a collection, read from one live sample record: each path, its type, and `array: true` where the path passes through an array (selecting below it fans out). " +
        "The jobs/ model is large (~260 paths); scope it with `only` (e.g. ['Sections','Totals']). " +
        "Fields empty in the sample record won't appear; use `filters` to sample a fuller record.",
      inputSchema: {
        path: z
          .string()
          .describe("A collection (GET-multiple) path, e.g. 'jobs/', 'quotes/', 'customers/companies/', 'catalogs/'. {companyID} is auto-filled."),
        only: z
          .array(z.string())
          .optional()
          .describe("Restrict discovery to these TOP-LEVEL columns (e.g. ['Sections','Totals']). Omit to return every column — useful to trim the large jobs/ model to just the subtrees you'll query."),
        values: z
          .boolean()
          .optional()
          .describe("Include a sample value per leaf field. Default false (examples roughly double the response). Turn on when you need to see real data shapes."),
        filters: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional column filters to pick WHICH record is sampled (e.g. { Stage: 'Progress' } to sample a record likely to have populated nested data). Property names are case-sensitive."),
      },
      annotations: { title: "Describe Collection Fields", readOnlyHint: true, openWorldHint: true },
    },
    async ({ path, only, values, filters }) => {
      try {
        // A collection GET with display=all only returns the default list columns — the full nested
        // tree (Sections, Totals, …) is NOT expanded there. So sample one ID from the collection, then
        // GET that record BY ID, where display=all returns the complete shape.
        const coll = normalizePath(path);
        const { rows } = await client.getList(coll, { columns: ["ID"], pageSize: 1, ...(filters ?? {}) });
        const sample = rows[0] as { ID?: number } | undefined;
        if (!sample?.ID) {
          return ok({ path, fields: [], note: "No records matched — cannot infer fields. Loosen filters or pick a collection with data." });
        }
        const record = await client.get(normalizePath(`${coll.replace(/\/$/, "")}/${sample.ID}`), { display: "all" });
        return okLean({
          path,
          sampledId: sample.ID,
          fields: describeRecord(record, { only, values }),
          note: "Field paths from a live sample record. Paths flagged array:true fan out to one row per element in query_collection. Example values omitted (pass values:true to include them). Fields absent from this sample (empty arrays/null objects) won't appear.",
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  const writeBody = z
    .union([z.record(z.string(), z.unknown()), z.array(z.record(z.string(), z.unknown()))])
    .optional()
    .describe(
      "JSON body. An object for a single record, or an ARRAY for Simpro's bulk routes " +
        "(append '/multiple/' to a collection path, e.g. .../costCenters/multiple/ — POST array to create many, " +
        "PATCH array with an `ID` per item to update many). Bulk responses return per-item {status, headers} " +
        "with the new Resource-ID in headers (bodies are not echoed); add a `BatchID` per item to correlate.",
    );

  const writePath = z
    .string()
    .trim()
    .min(1, "path is empty. Use find_operation to get the endpoint path.")
    .describe("Endpoint path. Catalog form with {companyID} (auto-filled) or a concrete /api/v1.0/... path.");

  register(
    "simpro_api_post",
    {
      title: "Simpro API POST / PATCH (write)",
      description:
        "Create or partially update via the Simpro REST API (POST and PATCH; paths from find_operation). {companyID} is auto-filled; other {placeholders} take real IDs. Mutates real data in the connected Simpro account. The result carries `resourceId` — the id Simpro assigned/updated — so a retry that lost the response can confirm-by-id instead of re-creating. Use simpro_api_put to replace, simpro_api_delete to remove, simpro_api_get to read.",
      inputSchema: {
        method: z.enum(["POST", "PATCH"]).optional().describe("POST (create) or PATCH (partial update). Defaults to POST."),
        path: writePath,
        query: z.record(z.string(), z.unknown()).optional().describe("Query-string params."),
        body: writeBody,
      },
      annotations: { title: "Simpro API POST / PATCH", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ method, path, query, body }) => {
      try {
        return await okWrite(method ?? "POST", normalizePath(path), { query, body });
      } catch (e) {
        return fail(e, { method: method ?? "POST", path });
      }
    },
  );

  register(
    "simpro_api_put",
    {
      title: "Simpro API PUT (write)",
      description:
        "Replace a record via the Simpro REST API (PUT; paths from find_operation). {companyID} is auto-filled; other {placeholders} take real IDs. Mutates real data in the connected Simpro account. Use simpro_api_post for create / partial update, simpro_api_delete to remove, simpro_api_get to read.",
      inputSchema: {
        path: writePath,
        query: z.record(z.string(), z.unknown()).optional().describe("Query-string params."),
        body: writeBody,
      },
      annotations: { title: "Simpro API PUT", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ path, query, body }) => {
      try {
        return await okWrite("PUT", normalizePath(path), { query, body });
      } catch (e) {
        return fail(e, { method: "PUT", path });
      }
    },
  );

  register(
    "simpro_api_delete",
    {
      title: "Simpro API DELETE (write)",
      description:
        "Delete a record via the Simpro REST API (DELETE; paths from find_operation). {companyID} is auto-filled; other {placeholders} take real IDs. Permanently removes real data from the connected Simpro account. Use simpro_api_get to read, simpro_api_post / simpro_api_put to write.",
      inputSchema: {
        path: writePath,
        query: z.record(z.string(), z.unknown()).optional().describe("Query-string params."),
      },
      annotations: { title: "Simpro API DELETE", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ path, query }) => {
      try {
        return ok(await client.request("DELETE", normalizePath(path), { query }));
      } catch (e) {
        return fail(e, { method: "DELETE", path });
      }
    },
  );
}

export function normalizePath(path: string): string {
  const p = path.trim();
  const m = p.match(/\/api\/v1\.0\/companies\/[^/]+\/(.*)$/);
  let rel = (m ? m[1] : p).replace(/^\/+/, "");

  const qIdx = rel.indexOf("?");
  const query = qIdx >= 0 ? rel.slice(qIdx) : "";
  let route = qIdx >= 0 ? rel.slice(0, qIdx) : rel;

  // Top-level routes (currentUser, info, the companies listing) sit outside the
  // company scope; canonicalize bare and full spellings to the api/v1.0/ form the
  // client routes past its company pin. No company-scoped route shares these segments.
  const bare = route.replace(/^api\/v1\.0\//, "");
  if (topLevelRoute(bare)) route = `api/v1.0/${bare}`;

  const trimmed = route.replace(/\/+$/, "");
  const lastSegment = trimmed.split("/").pop() ?? "";
  // Attachment file IDs are opaque strings, not numbers, but are still item routes.
  if (/^\d+$/.test(lastSegment) || /(^|\/)attachments\/files\/[^/]+$/.test(trimmed)) {
    route = route.replace(/\/+$/, "");
  } else if (route && !route.endsWith("/")) {
    route = `${route}/`;
  }
  return route + query;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// The data path that backs query_collection, reused by the aggregation tools: select the requested
// dot-paths via display=all (the only way to reliably pull a nested value like Total.BalanceDue —
// top-level `columns` alone doesn't guarantee the nested field comes back), then narrow with
// selectRecords. `allPages` walks the whole collection (for sums/aging); otherwise one page is returned.
async function fetchProjected(
  client: SimproClient,
  path: string,
  fields: string[],
  opts: { filters?: Record<string, unknown>; allPages?: boolean; pageSize?: number } = {},
): Promise<{ rows: Array<Record<string, unknown>>; pagination?: { page: number; pageSize?: number; totalPages: number; totalRows: number } }> {
  const query = { columns: columnsForFields(fields), display: "all", ...(opts.filters ?? {}) };
  if (opts.allPages) {
    const raw = await client.getAllPages(path, query, { pageSize: opts.pageSize });
    return { rows: selectRecords(raw, fields) };
  }
  const { rows, pagination } = await client.getList(path, { ...query, pageSize: opts.pageSize });
  return { rows: selectRecords(rows, fields), pagination };
}

// Stock/Assets array names are unconfirmed (absent from probed data); a wrong guess undercounts, never miscounts.
const ITEM_ARRAY_KEY: Record<ItemType, string> = {
  catalog: "Catalogs",
  labor: "Labors",
  oneOff: "OneOffs",
  prebuild: "Prebuilds",
  serviceFee: "ServiceFees",
  stock: "Stock",
  asset: "Assets",
};

function countItems(items: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!items || typeof items !== "object") return out;
  const blk = items as Record<string, unknown>;
  for (const t of ITEM_TYPE_KEYS) {
    const arr = blk[ITEM_ARRAY_KEY[t]];
    if (Array.isArray(arr) && arr.length > 0) out[t] = arr.length;
  }
  return out;
}

async function getCustomerAny(client: SimproClient, id: number): Promise<unknown> {
  try {
    return await client.get(`customers/companies/${id}`);
  } catch (e) {
    if (e instanceof SimproError && e.status === 404) {
      return client.get(`customers/individuals/${id}`);
    }
    throw e;
  }
}

function buildDuplicateBody(
  entity: "job" | "quote",
  src: Record<string, any>,
  opts: { intoCustomer?: number; name?: string },
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    Customer: opts.intoCustomer ?? src.Customer?.ID ?? src.Customer,
    Name: opts.name ?? `${src.Name ?? "Untitled"} (copy)`,
  };
  const srcSite = src.Site?.ID ?? src.Site;
  if (srcSite !== undefined && srcSite !== null) body.Site = srcSite;
  if (src.Type) body.Type = src.Type;
  if (src.Description) body.Description = src.Description;

  const sections = Array.isArray(src.Sections) ? src.Sections : [];
  body.Sections = sections.map((s: any) => ({
    Name: s.Name,
    DisplayOrder: s.DisplayOrder,
    CostCenters: (Array.isArray(s.CostCenters) ? s.CostCenters : []).map((cc: any) => ({
      CostCenter: cc.CostCenter?.ID ?? cc.CostCenter,
      Name: cc.Name,
      Items: mapItems(cc.Items),
    })),
  }));
  return body;
}

function mapItems(items: any): Record<string, unknown> {
  if (!items || typeof items !== "object") return {};
  const out: Record<string, unknown> = {};
  const passQty = (it: any) => ({ Total: it.Total?.Qty !== undefined ? { Qty: it.Total.Qty } : it.Total });
  if (Array.isArray(items.Catalogs))
    out.Catalogs = items.Catalogs.map((it: any) => ({ Catalog: it.Catalog?.ID ?? it.Catalog, ...passQty(it) }));
  if (Array.isArray(items.Labors))
    out.Labors = items.Labors.map((it: any) => ({ LaborType: it.LaborType?.ID ?? it.LaborType, ...passQty(it) }));
  if (Array.isArray(items.Prebuilds))
    out.Prebuilds = items.Prebuilds.map((it: any) => ({ Prebuild: it.Prebuild?.ID ?? it.Prebuild, ...passQty(it) }));
  if (Array.isArray(items.OneOffs))
    out.OneOffs = items.OneOffs.map((it: any) => ({ Type: it.Type, Description: it.Description, Total: it.Total }));
  if (Array.isArray(items.ServiceFees))
    out.ServiceFees = items.ServiceFees.map((it: any) => ({ ServiceFee: it.ServiceFee?.ID ?? it.ServiceFee, ...passQty(it) }));
  return out;
}

const AGE_BUCKETS = ["current", "1-30", "31-60", "61-90", "90+"] as const;

function daysBetween(a: string, b: string): number {
  const ad = Date.parse(`${a}T00:00:00Z`);
  const bd = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(ad) || !Number.isFinite(bd)) return 0;
  return Math.round((ad - bd) / 86_400_000);
}

// Due date from a projected invoice row: prefer Simpro's PaymentTerms.DueDate, else derive it from
// DateIssued + PaymentTerms.Days, else fall back to the issue date.
function invoiceDueDate(inv: Record<string, any>): string | undefined {
  const explicit = inv.PaymentTerms?.DueDate;
  if (explicit) return String(explicit);
  const issued = inv.DateIssued;
  const days = inv.PaymentTerms?.Days;
  if (issued && days != null) {
    const ms = Date.parse(`${issued}T00:00:00Z`);
    if (Number.isFinite(ms)) {
      return new Date(ms + Number(days) * 86_400_000).toISOString().slice(0, 10);
    }
  }
  return issued ? String(issued) : undefined;
}

/**
 * Company-wide aged receivables: ageReceivables per customer, filtered, most overdue first, with
 * company totals. Customer names come from the invoice rows, so this needs no per-customer reads.
 */
export function ageLedger(
  rows: Array<Record<string, any>>,
  asOf: string | undefined,
  opts: { minDaysOverdue: number; minOverdue: number; includeInvoices: boolean },
) {
  const byCustomer = new Map<number, Array<Record<string, any>>>();
  for (const r of rows) {
    const id = Number(r.Customer?.ID);
    if (!id) continue;
    (byCustomer.get(id) ?? byCustomer.set(id, []).get(id)!).push(r);
  }
  const customers: Array<Record<string, unknown> & { overdue: number; oldestDaysOverdue: number; totalOutstanding: number }> = [];
  let today = asOf ?? new Date().toISOString().slice(0, 10);
  for (const [customerID, invs] of byCustomer) {
    const aged = ageReceivables(invs, asOf, customerID);
    today = aged.asOf;
    if (aged.invoices.length === 0) continue; // every invoice had a zero balance
    const overdue = round2(AGE_BUCKETS.filter((b) => b !== "current").reduce((t, b) => t + aged.buckets[b].balance, 0));
    const oldestDaysOverdue = Math.max(0, ...aged.invoices.map((i) => Number(i.daysOverdue) || 0));
    if (oldestDaysOverdue < opts.minDaysOverdue || overdue < opts.minOverdue) continue;
    const c = invs[0].Customer ?? {};
    const name = (c.CompanyName || [c.GivenName, c.FamilyName].filter(Boolean).join(" ")).trim() || null;
    const buckets: Record<string, number> = {};
    for (const b of AGE_BUCKETS) if (aged.buckets[b].balance !== 0) buckets[b] = aged.buckets[b].balance;
    customers.push({
      customerID,
      name,
      totalOutstanding: aged.totalOutstanding,
      overdue,
      oldestDaysOverdue,
      invoicesOverdue: aged.invoices.filter((i) => (Number(i.daysOverdue) || 0) > 0).length,
      buckets,
      ...(opts.includeInvoices ? { invoices: aged.invoices } : {}),
    });
  }
  customers.sort((a, b) => b.overdue - a.overdue || b.oldestDaysOverdue - a.oldestDaysOverdue || b.totalOutstanding - a.totalOutstanding);
  const totals: Record<string, number> = {};
  for (const b of AGE_BUCKETS) totals[b] = round2(customers.reduce((t, c) => t + ((c.buckets as Record<string, number>)[b] ?? 0), 0));
  return {
    asOf: today,
    filter: { minDaysOverdue: opts.minDaysOverdue, minOverdue: opts.minOverdue },
    summary: {
      customers: customers.length,
      customersOverdue: customers.filter((c) => c.overdue > 0).length,
      totalOutstanding: round2(customers.reduce((t, c) => t + c.totalOutstanding, 0)),
      totalOverdue: round2(customers.reduce((t, c) => t + c.overdue, 0)),
      buckets: totals,
    },
    customers,
  };
}

function ageReceivables(rows: Array<Record<string, any>>, asOf: string | undefined, customerID: number) {
  const today = asOf ?? new Date().toISOString().slice(0, 10);
  const buckets: Record<string, { count: number; balance: number }> = {};
  for (const b of AGE_BUCKETS) buckets[b] = { count: 0, balance: 0 };
  let total = 0;
  const detail: Array<Record<string, unknown>> = [];

  for (const inv of rows) {
    const balance = Number(inv.Total?.BalanceDue) || 0;
    if (balance === 0) continue;
    const due = invoiceDueDate(inv);
    const overdue = due ? daysBetween(today, due) : 0; // positive = past due
    let bucket: (typeof AGE_BUCKETS)[number];
    if (overdue <= 0) bucket = "current";
    else if (overdue <= 30) bucket = "1-30";
    else if (overdue <= 60) bucket = "31-60";
    else if (overdue <= 90) bucket = "61-90";
    else bucket = "90+";
    buckets[bucket].count += 1;
    buckets[bucket].balance = round2(buckets[bucket].balance + balance);
    total = round2(total + balance);
    detail.push({ ID: inv.ID, dueDate: due, daysOverdue: overdue, balance: round2(balance), bucket });
  }
  return { customerID, asOf: today, totalOutstanding: total, buckets, invoices: detail };
}

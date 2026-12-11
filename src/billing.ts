// Pure logic behind the billing-check tools (find_unsent_invoices, find_uninvoiced_work). The tools
// in tools.ts do the fetching; everything here is deterministic so it can be unit-tested.

type AnyRec = Record<string, any>;

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Run `fn` over items with at most `limit` in flight. Calls still pass through the shared rate
// limiter; this only bounds how many requests queue at once.
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(s: string): boolean {
  return ISO_DATE.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00Z`));
}

// Today's date in the server's local timezone (not UTC, which can be a different calendar day).
export function localToday(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDays(date: string, days: number): string {
  const ms = Date.parse(`${date}T00:00:00Z`);
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}

export function daysBetween(later: string, earlier: string): number {
  const a = Date.parse(`${later}T00:00:00Z`);
  const b = Date.parse(`${earlier}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((a - b) / 86_400_000);
}

// Resolve the "work up to" date: an explicit cutoffDate wins; otherwise asOf (default today) minus offsetDays.
export function resolveCutoff(opts: { cutoffDate?: string; offsetDays?: number; asOf?: string }): string {
  if (opts.cutoffDate) {
    if (!isIsoDate(opts.cutoffDate)) throw new Error(`cutoffDate must be YYYY-MM-DD (got "${opts.cutoffDate}").`);
    return opts.cutoffDate;
  }
  const asOf = opts.asOf ?? localToday();
  if (!isIsoDate(asOf)) throw new Error(`asOf must be YYYY-MM-DD (got "${asOf}").`);
  return addDays(asOf, -(opts.offsetDays ?? 0));
}

export function customerName(c: AnyRec | undefined): string | undefined {
  if (!c) return undefined;
  if (c.CompanyName) return String(c.CompanyName);
  const n = [c.GivenName, c.FamilyName].filter(Boolean).join(" ");
  return n || c.Name || undefined;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Escape Simpro's wildcard so a literal % in the search text can't widen the match. Simpro's
// filter grammar has no documented escape, so a % is simply dropped.
export function wildcard(text: string): string {
  return `%${text.replace(/%/g, "")}%`;
}

// ---------- find_unsent_invoices ----------

export function shapeUnsentInvoices(
  invoices: AnyRec[],
  matchedInvoiceIDs: Set<number>,
  asOf: string,
): { summary: Record<string, unknown>; invoices: AnyRec[] } {
  const unsent: AnyRec[] = [];
  let unsentIncTax = 0;
  for (const inv of invoices) {
    if (matchedInvoiceIDs.has(Number(inv.ID))) continue;
    const incTax = Number(inv.Total?.IncTax) || 0;
    const paid = Number(inv.Total?.Paid) || 0;
    unsentIncTax += incTax - paid;
    unsent.push({
      ID: inv.ID,
      customer: customerName(inv.Customer),
      customerID: inv.Customer?.ID,
      jobIDs: Array.isArray(inv.Jobs) ? inv.Jobs.map((j: AnyRec) => j?.ID).filter((x: unknown) => x != null) : [],
      stage: inv.Stage,
      status: inv.Status?.Name,
      dateIssued: inv.DateIssued,
      dueDate: inv.DueDate,
      daysSinceIssued: inv.DateIssued ? daysBetween(asOf, String(inv.DateIssued)) : undefined,
      totalIncTax: round2(incTax),
      paid: round2(paid),
      ...(inv.IsCredit ? { isCredit: true } : {}),
    });
  }
  unsent.sort((a, b) => String(a.dateIssued ?? "").localeCompare(String(b.dateIssued ?? "")));
  return {
    summary: {
      unpaidChecked: invoices.length,
      withMatchingLog: invoices.length - unsent.length,
      withoutMatchingLog: unsent.length,
      outstandingIncTax: round2(unsentIncTax),
    },
    invoices: unsent,
  };
}

// ---------- find_uninvoiced_work ----------

export type ScheduleRow = { ID?: number; Date?: string; Reference?: string; TotalHours?: number; Staff?: { ID?: number } };

// A job schedule's Reference is "<jobID>-<costCenterID>".
export function parseReference(ref: string | undefined): { jobID: number; costCenterID: number } | undefined {
  const m = /^(\d+)-(\d+)$/.exec(String(ref ?? "").trim());
  return m ? { jobID: Number(m[1]), costCenterID: Number(m[2]) } : undefined;
}

type CcSched = { lastScheduled: string; firstScheduled: string; bookings: number; hours: number };

// Per cost centre: the latest / earliest scheduled date at or before the cutoff, booking count and hours.
export function summarizeSchedules(
  schedules: ScheduleRow[],
  opts: { cutoff: string; from?: string; excludeStaffIDs?: number[] },
): Map<number, CcSched> {
  const exclude = new Set(opts.excludeStaffIDs ?? []);
  const out = new Map<number, CcSched>();
  for (const s of schedules) {
    const date = s.Date;
    if (!date || date > opts.cutoff || (opts.from && date < opts.from)) continue;
    if (s.Staff?.ID != null && exclude.has(Number(s.Staff.ID))) continue;
    const ref = parseReference(s.Reference);
    if (!ref) continue;
    const cur = out.get(ref.costCenterID);
    const hrs = Number(s.TotalHours) || 0;
    if (!cur) {
      out.set(ref.costCenterID, { lastScheduled: date, firstScheduled: date, bookings: 1, hours: hrs });
    } else {
      if (date > cur.lastScheduled) cur.lastScheduled = date;
      if (date < cur.firstScheduled) cur.firstScheduled = date;
      cur.bookings += 1;
      cur.hours += hrs;
    }
  }
  for (const v of out.values()) v.hours = round2(v.hours);
  return out;
}

// A retention release invoice. Live: in the invoices/ list its CostCenters[].Claim carries the full
// cost-centre totals although it only releases retention, so it can't be read as a claim.
export function isRetentionRelease(inv: AnyRec): boolean {
  const rr = Array.isArray(inv.RetainageRebate) ? inv.RetainageRebate : inv.RetainageRebate ? [inv.RetainageRebate] : [];
  return rr.some((r: AnyRec) => (Number(r?.ExTax) || 0) > 0);
}

// Latest invoice DateIssued per cost centre, from invoice rows carrying CostCenters[].ID and
// CostCenters[].Claim.ExTax. Live: an invoice lists every cost centre on its job, with Claim 0 on the
// ones it didn't claim, so only a positive claim counts. Retention releases are skipped.
export function lastInvoicePerCostCenter(invoices: AnyRec[]): Map<number, { date: string; invoiceID: number }> {
  const out = new Map<number, { date: string; invoiceID: number }>();
  for (const inv of invoices) {
    const date = inv.DateIssued ? String(inv.DateIssued) : undefined;
    // Accept the raw array or a fanned-out row (one cost centre object per row).
    const ccs = Array.isArray(inv.CostCenters) ? inv.CostCenters : inv.CostCenters ? [inv.CostCenters] : [];
    if (!date || isRetentionRelease(inv)) continue;
    for (const cc of ccs) {
      const id = Number(cc?.ID);
      if (!Number.isFinite(id)) continue;
      if (!((Number(cc?.Claim?.ExTax) || 0) > 0)) continue;
      const cur = out.get(id);
      if (!cur || date > cur.date) out.set(id, { date, invoiceID: Number(inv.ID) });
    }
  }
  return out;
}

// Item arrays under a cost centre's Items that carry a per-item Claimed block (jobs invoiced per item).
export const ITEM_CLAIM_TYPES = ["Prebuilds", "OneOffs", "Labors", "Catalogs", "ServiceFees"] as const;

// Claimed-to-date ex tax summed over a cost centre's items, or undefined when no item carries Claimed.
// Live: matches the sum of invoice claims to the cent; Pending invoices count, credit notes don't.
export function itemClaimedToDate(cc: AnyRec): number | undefined {
  let sum = 0;
  let seen = false;
  for (const t of ITEM_CLAIM_TYPES) {
    const items = cc?.Items?.[t];
    if (!Array.isArray(items)) continue;
    for (const it of items) {
      const amt = it?.Claimed?.ToDate?.Amount?.ExTax;
      if (amt == null) continue;
      seen = true;
      sum += Number(amt) || 0;
    }
  }
  return seen ? sum : undefined;
}

// Unclaimed ex-tax value of a cost centre. Progress and tax-invoice jobs carry a cost-centre Claimed
// block; per-item jobs don't, and their claims are read from the items instead. With neither, the
// cost centre has never been claimed and the whole total is unclaimed.
export function unclaimed(cc: AnyRec): { total: number; claimedPercent: number; remaining: number } {
  const total = Number(cc?.Total?.ExTax) || 0;
  const itemClaimed = cc?.Claimed ? undefined : itemClaimedToDate(cc);
  const claimed = cc?.Claimed ?? (itemClaimed !== undefined ? { ToDate: { Amount: { ExTax: itemClaimed } } } : undefined);
  const remainingAmt = claimed?.Remaining?.Amount?.ExTax;
  const toDateAmt = Number(claimed?.ToDate?.Amount?.ExTax) || 0;
  const remaining = remainingAmt != null ? Number(remainingAmt) || 0 : total - toDateAmt;
  const claimedPercent =
    claimed?.ToDate?.Percent != null ? Number(claimed.ToDate.Percent) || 0 : total ? (toDateAmt / total) * 100 : 0;
  return { total: round2(total), claimedPercent: round2(claimedPercent), remaining: round2(remaining) };
}

export type JobCostCenterRow = {
  ID: number;
  Name?: string;
  Stage?: string;
  Customer?: AnyRec;
  Sections?: { ID?: number; CostCenters?: AnyRec };
};

export type UninvoicedCheck = "scheduled" | "markedComplete";
export const UNINVOICED_CHECKS: UninvoicedCheck[] = ["scheduled", "markedComplete"];

// Job-log text Simpro writes when someone changes a cost centre's stage.
export const STAGE_LOG_FILTER = "%Updated Stage from%for Cost Centre%";
const STAGE_LOG = /^Updated Stage from "([^"]*)" to "([^"]*)" for Cost Centre .* \(#(\d+)-(\d+)\)$/s;

export type StageChange = { jobID: number; costCenterID: number; from: string; to: string };

export function parseStageLog(message: string | undefined): StageChange | undefined {
  const m = STAGE_LOG.exec(String(message ?? ""));
  return m ? { jobID: Number(m[3]), costCenterID: Number(m[4]), from: m[1], to: m[2] } : undefined;
}

export type MarkedComplete = { on: string; by?: string };

// Cost centres whose latest logged stage change is to Complete. Stages can be moved back, so an
// older "to Complete" is ignored once a later change exists.
export function markedCompleteFromLogs(logs: AnyRec[]): Map<number, MarkedComplete> {
  const latest = new Map<number, { to: string; at: number; id: number; on: string; by?: string }>();
  for (const l of logs) {
    const change = parseStageLog(l.Message);
    if (!change) continue;
    const at = Date.parse(String(l.DateLogged ?? ""));
    if (!Number.isFinite(at)) continue;
    const id = Number(l.ID) || 0;
    const cur = latest.get(change.costCenterID);
    if (cur && (at < cur.at || (at === cur.at && id < cur.id))) continue;
    latest.set(change.costCenterID, { to: change.to, at, id, on: String(l.DateLogged).slice(0, 10), by: l.Staff?.Name });
  }
  const out = new Map<number, MarkedComplete>();
  for (const [ccID, v] of latest) if (v.to.toLowerCase() === "complete") out.set(ccID, { on: v.on, ...(v.by ? { by: v.by } : {}) });
  return out;
}

// Combine the reads into the report: one entry per job with at least one cost centre that has
// unclaimed value and matches a check (scheduled on/before the cutoff, or marked complete).
export function buildUninvoicedReport(
  jobRows: JobCostCenterRow[],
  schedulesByJob: Map<number, ScheduleRow[]>,
  invoices: AnyRec[],
  opts: {
    cutoff: string;
    from?: string;
    excludeStaffIDs?: number[];
    asOf: string;
    minUnclaimed?: number;
    checks?: UninvoicedCheck[];
    markedComplete?: Map<number, MarkedComplete>;
  },
): { summary: Record<string, unknown>; jobs: AnyRec[] } {
  const minUnclaimed = opts.minUnclaimed ?? 0.01;
  const checks = new Set(opts.checks ?? UNINVOICED_CHECKS);
  const lastInv = lastInvoicePerCostCenter(invoices);
  const perJobSched = new Map<number, Map<number, CcSched>>();
  if (checks.has("scheduled")) for (const [jobID, rows] of schedulesByJob) perJobSched.set(jobID, summarizeSchedules(rows, opts));

  const jobs = new Map<number, AnyRec>();
  const byFlag: Record<UninvoicedCheck, number> = { scheduled: 0, markedComplete: 0 };
  for (const row of jobRows) {
    const cc = row.Sections?.CostCenters;
    const ccID = Number(cc?.ID);
    if (!cc || !Number.isFinite(ccID)) continue;
    const sched = perJobSched.get(row.ID)?.get(ccID);
    const done = checks.has("markedComplete") ? opts.markedComplete?.get(ccID) : undefined;
    if (!sched && !done) continue;
    const u = unclaimed(cc);
    if (u.remaining < minUnclaimed) continue;
    const flags: UninvoicedCheck[] = [];
    if (sched) flags.push("scheduled");
    if (done) flags.push("markedComplete");
    for (const f of flags) byFlag[f] += 1;
    const inv = lastInv.get(ccID);
    let job = jobs.get(row.ID);
    if (!job) {
      job = {
        jobID: row.ID,
        name: row.Name,
        stage: row.Stage,
        customer: customerName(row.Customer),
        customerID: row.Customer?.ID,
        unclaimedExTax: 0,
        costCenters: [] as AnyRec[],
      };
      jobs.set(row.ID, job);
    }
    job.unclaimedExTax = round2(job.unclaimedExTax + u.remaining);
    if (sched && !(job.lastScheduled >= sched.lastScheduled)) job.lastScheduled = sched.lastScheduled;
    job.costCenters.push({
      costCenterID: ccID,
      sectionID: row.Sections?.ID,
      name: cc.Name,
      flags,
      totalExTax: u.total,
      claimedPercent: u.claimedPercent,
      unclaimedExTax: u.remaining,
      ...(done ? { markedCompleteOn: done.on, ...(done.by ? { markedCompleteBy: done.by } : {}) } : {}),
      ...(sched
        ? {
            firstScheduled: sched.firstScheduled,
            lastScheduled: sched.lastScheduled,
            bookings: sched.bookings,
            scheduledHours: sched.hours,
          }
        : {}),
      lastInvoiced: inv?.date,
      lastInvoiceID: inv?.invoiceID,
      ...(sched ? { invoicedSinceLastSchedule: inv ? inv.date >= sched.lastScheduled : false } : {}),
      ...(done ? { invoicedSinceMarkedComplete: inv ? inv.date >= done.on : false } : {}),
    });
  }

  // Oldest evidence first: last scheduled date, else the earliest marked-complete date.
  const sortKey = (j: AnyRec): string =>
    j.lastScheduled ?? j.costCenters.map((c: AnyRec) => c.markedCompleteOn).filter(Boolean).sort()[0] ?? "";
  const list: AnyRec[] = [...jobs.values()].map((j) =>
    j.lastScheduled ? { ...j, daysSinceLastScheduled: daysBetween(opts.asOf, j.lastScheduled) } : j,
  );
  list.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  const totalUnclaimed = round2(list.reduce((s, j) => s + j.unclaimedExTax, 0));
  return {
    summary: {
      jobs: list.length,
      costCenters: list.reduce((s, j) => s + j.costCenters.length, 0),
      unclaimedExTax: totalUnclaimed,
      byFlag: Object.fromEntries([...checks].map((c) => [c, byFlag[c]])),
    },
    jobs: list,
  };
}

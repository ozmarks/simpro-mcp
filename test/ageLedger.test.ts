import { test } from "node:test";
import assert from "node:assert/strict";
import { ageLedger } from "../src/tools.js";

const inv = (id: number, customer: Record<string, unknown>, due: string, balance: number) => ({
  ID: id,
  DateIssued: "2026-01-01",
  PaymentTerms: { DueDate: due, Days: 30 },
  Total: { BalanceDue: balance },
  Customer: customer,
});
const acme = { ID: 1, CompanyName: "Example Co" };
const jo = { ID: 2, CompanyName: "", GivenName: "Jo", FamilyName: "Citizen" };
const cur = { ID: 3, CompanyName: "Current Only Ltd" };
const rows = [
  inv(10, acme, "2026-09-01", 1000), // 105 days overdue on 2026-12-15
  inv(11, acme, "2026-12-20", 500), // current
  inv(12, jo, "2026-11-30", 200), // 15 days
  inv(13, cur, "2027-01-10", 300), // current
  inv(14, cur, "2026-10-01", 0), // paid off: ignored
];

test("ageLedger groups by customer, most overdue first, with company totals", () => {
  const r = ageLedger(rows, "2026-12-15", { minDaysOverdue: 0, minOverdue: 0, includeInvoices: false });
  assert.deepEqual(r.customers.map((c) => c.customerID), [1, 2, 3]);
  const [a, j, c] = r.customers;
  assert.equal(a.name, "Example Co");
  assert.equal(j.name, "Jo Citizen");
  assert.deepEqual(a.buckets, { current: 500, "90+": 1000 });
  assert.equal(a.overdue, 1000);
  assert.equal(a.oldestDaysOverdue, 105);
  assert.equal(a.invoicesOverdue, 1);
  assert.equal(c.overdue, 0);
  assert.equal(c.oldestDaysOverdue, 0);
  assert.equal("invoices" in a, false);
  assert.deepEqual(r.summary, {
    customers: 3,
    customersOverdue: 2,
    totalOutstanding: 2000,
    totalOverdue: 1200,
    buckets: { current: 800, "1-30": 200, "31-60": 0, "61-90": 0, "90+": 1000 },
  });
});

test("ageLedger filters by days and amount overdue, and can include invoices", () => {
  const overdue = ageLedger(rows, "2026-12-15", { minDaysOverdue: 1, minOverdue: 0, includeInvoices: false });
  assert.deepEqual(overdue.customers.map((c) => c.customerID), [1, 2]);
  const big = ageLedger(rows, "2026-12-15", { minDaysOverdue: 30, minOverdue: 500, includeInvoices: true });
  assert.deepEqual(big.customers.map((c) => c.customerID), [1]);
  assert.equal((big.customers[0].invoices as unknown[]).length, 2);
  assert.equal(big.summary.totalOutstanding, 1500);
});

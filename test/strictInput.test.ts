import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { strictInput, aliasArg } from "../src/tools.js";

const shape = {
  path: z.string(),
  query: z.record(z.string(), z.unknown()).optional(),
  customer: aliasArg(z.number(), "customerID"),
  customerID: z.number().optional(),
};

test("strictInput rejects an unknown argument and names the accepted ones", () => {
  const r = strictInput(shape).safeParse({ path: "sites/", params: { "Customers.ID": 1 } });
  assert.equal(r.success, false);
  const msg = r.success ? "" : r.error.issues[0].message;
  assert.match(msg, /^Unknown argument: params\./);
  assert.match(msg, /accepts: path, query, customer, customerID\./);
});

test("strictInput lists every unknown argument", () => {
  const r = strictInput(shape).safeParse({ path: "x", foo: 1, bar: 2 });
  assert.equal(r.success, false);
  assert.match(r.success ? "" : r.error.issues[0].message, /^Unknown arguments: foo, bar\./);
});

test("strictInput accepts declared arguments and deprecated aliases", () => {
  const r = strictInput(shape).safeParse({ path: "x", query: { "Customers.ID": 1 }, customer: 5 });
  assert.equal(r.success, true);
});

test("strictInput leaves free-form nested objects open", () => {
  const r = strictInput(shape).safeParse({ path: "x", query: { anyColumn: "in(1,2)", other: 3 } });
  assert.ok(r.success);
  assert.deepEqual(r.success && r.data.query, { anyColumn: "in(1,2)", other: 3 });
});

test("strictInput keeps ordinary validation messages", () => {
  const r = strictInput(shape).safeParse({ path: 5 });
  assert.equal(r.success, false);
  assert.match(r.success ? "" : r.error.issues[0].message, /expected string/i);
});

test("strictInput on an empty shape says the tool takes no arguments", () => {
  const r = strictInput({}).safeParse({ x: 1 });
  assert.match(r.success ? "" : r.error.issues[0].message, /takes no arguments/);
});

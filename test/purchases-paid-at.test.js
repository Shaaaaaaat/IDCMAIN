const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { createClient } = require("@supabase/supabase-js");
const server = require("../lib/supabase/server");

// Exercise the real PostgREST query builder, but never connect to Supabase.
function setup(t, overrides = {}, { onDate, failStatus } = {}) {
  const row = {
    id: "purchase-1",
    status: "Created",
    source_channel: "telegram_bot",
    payment_provider: "robokassa",
    paid_at: null,
    ...overrides,
  };
  const calls = [];
  const client = createClient("https://example.invalid", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (url, init) => {
        const { pathname, searchParams } = new URL(url);
        const filters = Object.fromEntries(searchParams);
        const body = init.body && JSON.parse(init.body);
        if (init.method === "GET" && pathname === "/rest/v1/purchases") {
          calls.push({ step: "lookup", filters });
          return Response.json([Object.fromEntries(
            filters.select.split(",").map(key => [key, row[key]])
          )]);
        }
        if (init.method === "PATCH" && pathname === "/rest/v1/purchases") {
          if ("paid_at" in body) {
            calls.push({ step: "date", filters, body });
            const response = await onDate?.(row, init.signal);
            if (response) return response;
            if (filters.status === `eq.${row.status}` && row.paid_at === null) {
              row.paid_at = body.paid_at;
            }
          } else {
            calls.push({ step: "status", filters, body });
            if (failStatus) return Response.json({ message: "failed" }, { status: 400 });
            row.status = body.status;
          }
          return new Response(null, { status: 204 });
        }
        calls.push({ step: "rpc", pathname, body, paidAt: row.paid_at });
        return Response.json({ ok: true });
      },
    },
  });

  t.mock.method(server, "getSupabaseServerClient", () => client);
  t.mock.method(server, "isSupabasePurchasesWriteEnabled", () => true);
  t.mock.method(server, "getSupabasePurchasesEnvDiag", () => ({}));
  t.mock.method(console, "log", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  // purchases.js captures the server functions on import.
  delete require.cache[require.resolve("../lib/supabase/purchases")];
  const { markPurchasePaidAndProcess } = require("../lib/supabase/purchases");
  return {
    confirm: () => markPurchasePaidAndProcess("test-payment"),
    row, calls, warn,
    steps: () => calls.map(call => call.step),
  };
}

test("first confirmation writes server time conditionally before Paid and RPC", async t => {
  const { confirm, row, calls, steps } = setup(t);
  const before = Date.now();
  assert.deepEqual(await confirm(), { ok: true, purchaseId: row.id });
  assert.deepEqual(steps(), ["lookup", "date", "status", "rpc"]);
  assert.equal(calls[0].filters.id_payment, "eq.test-payment");
  assert.deepEqual(calls[1].filters, {
    id: `eq.${row.id}`, status: "eq.Created", paid_at: "is.null",
  });
  assert.deepEqual(calls[1].body, { paid_at: row.paid_at });
  assert.equal(new Date(row.paid_at).toISOString(), row.paid_at);
  assert.ok(Date.parse(row.paid_at) >= before && Date.parse(row.paid_at) <= Date.now());
  assert.deepEqual(calls[2].body, { status: "Paid" });
  assert.deepEqual(calls[3], {
    step: "rpc", pathname: "/rest/v1/rpc/process_paid_purchase",
    body: { p_purchase_id: row.id }, paidAt: row.paid_at,
  });

  const firstDate = row.paid_at;
  calls.length = 0;
  await confirm();
  assert.deepEqual(steps(), ["lookup", "rpc"]);
  assert.equal(row.paid_at, firstDate);
});

test("existing timestamp survives confirmation", async t => {
  const paid_at = "2026-10-01T00:00:00.000Z";
  const { confirm, row } = setup(t, { paid_at });
  assert.equal((await confirm()).ok, true);
  assert.equal(row.paid_at, paid_at);
});

test("concurrent status change prevents late timestamp on a stale Created lookup", async t => {
  const { confirm, row } = setup(t, {}, { onDate: purchase => { purchase.status = "Paid"; } });
  assert.equal((await confirm()).ok, true);
  assert.equal(row.paid_at, null);
});

for (const overrides of [
  { status: "Paid" }, { status: "matched" }, { status: "Canceled" },
  { payment_provider: "yookassa" }, { payment_provider: null }, { source_channel: "website" },
]) {
  test(`no timestamp for ${JSON.stringify(overrides)}`, async t => {
    const { confirm, steps, row } = setup(t, overrides);
    assert.equal((await confirm()).ok, true);
    assert.equal(steps().includes("date"), false);
    assert.equal(steps().at(-1), "rpc");
    assert.equal(row.paid_at, null);
  });
}

for (const failure of ["PostgREST error", "exception", "timeout"]) {
  test(`${failure} writing paid_at does not block payment`, async t => {
    let aborted = false;
    const { confirm, steps, row, warn } = setup(t, {}, {
      onDate: async (_, signal) => {
        if (failure === "timeout") {
          try {
            await delay(5000, null, { signal });
          } finally {
            aborted = signal?.aborted;
          }
        }
        return Response.json({ message: "date failed" }, { status: 400 });
      },
    });
    if (failure === "exception") {
      t.mock.method(AbortSignal, "timeout", () => { throw new Error("setup failed"); });
    }
    assert.equal((await confirm()).ok, true);
    if (failure === "timeout") assert.equal(aborted, true);
    assert.equal(row.paid_at, null);
    assert.equal(row.status, "Paid");
    assert.deepEqual(steps().slice(-2), ["status", "rpc"]);
    assert.match(warn.mock.calls[0].arguments[0], /mark_paid_paid_at_error/);
  });
}

test("failure to save Paid still prevents processing", async t => {
  const { confirm, steps } = setup(t, {}, { failStatus: true });
  assert.deepEqual(await confirm(), { ok: false, reason: "update_error" });
  assert.deepEqual(steps(), ["lookup", "date", "status"]);
});

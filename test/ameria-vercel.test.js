const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createClient } = require("@supabase/supabase-js");
const server = require("../lib/supabase/server");

const pilot = 53928252;
const secret = crypto.randomBytes(32).toString("hex");
const paymentId = "MOCK-PAYMENT";
const link = `https://bank.invalid/Payments/Pay?id=${paymentId}&lang=ru`;

function load(t, rows = []) {
  const env = process.env;
  process.env = {
    AMERIA_TEST_TG_ID: String(pilot), SIRVARD_PAYMENTS_BASE_URL: "https://site.invalid",
    AMERIA_BOT_SIGNING_SECRET: secret,
  };
  t.after(() => { process.env = env; });
  const state = { requests: [], queries: [], reply: { paymentId, paymentLink: link } };
  const client = createClient("https://db.invalid", "mock", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (url, { method }) => {
      assert.equal(method, "GET");
      state.queries.push(Object.fromEntries(new URL(url).searchParams));
      return Response.json(rows);
    } },
  });
  t.mock.method(server, "getSupabaseServerClient", () => client);
  t.mock.method(server, "isSupabasePurchasesWriteEnabled", () => true);
  t.mock.method(global, "fetch", async (url, options) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, "https://site.invalid");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    const h = options.headers;
    const expected = crypto.createHmac("sha256", secret)
      .update(`POST\n${pathname}\n${h["x-ameria-time"]}\n${h["x-ameria-nonce"]}\n${options.body}`).digest("hex");
    assert.ok(h["x-ameria-signature"] === expected);
    state.requests.push({ pathname, body: JSON.parse(options.body) });
    if (state.timeout) throw new Error("timeout");
    return Response.json(state.reply);
  });
  for (const m of ["../lib/payments/ameria-vercel", "../lib/payments/ameria", "../lib/supabase/purchases"]) {
    delete require.cache[require.resolve(m)];
  }
  const api = require("../lib/payments/ameria-vercel");
  const order = {
    checkoutId: api.newCheckoutId(), tgId: pilot, email: "buyer@example.invalid", fullName: "Test",
    tariff: { paymentSystem: "ameria", studio: "pullups_for_ladies", currency: "EUR",
      tag: "ds_eur_pullups_start", sum: 108, lessons: 12 }, tag: "short12",
  };
  return { api, order, state };
}

test("pilot is pinned even when configuration is changed; no fallback to direct VPOS", async t => {
  const { api, order, state } = load(t);
  assert.ok(api.canStartAmeriaPayment(pilot));
  for (const value of ["", "123", "123,456"]) {
    process.env.AMERIA_TEST_TG_ID = value;
    assert.equal(api.canStartAmeriaPayment(123), false);
    await assert.rejects(api.initAmeriaPayment(order));
  }
  assert.equal(state.requests.length, 0);
  process.env.AMERIA_TEST_TG_ID = String(pilot);
  state.timeout = true;
  await assert.rejects(api.initAmeriaPayment(order));
  assert.equal(state.requests.length, 1);
});

test("signed checkout does not send a price, bank credentials or mutable purchase fields", async t => {
  const { api, order, state } = load(t);
  const result = await api.initAmeriaPayment(order);
  assert.deepEqual(result, { paymentId, paymentLink: link, isAmeria: true });
  assert.deepEqual(state.requests, [{
    pathname: "/api/internal/ameria/create",
    body: { checkoutId: order.checkoutId, course: "pullups", currency: "EUR", tgId: pilot,
      tariffId: "short12", email: order.email, fullName: order.fullName },
  }]);
  state.reply = { paymentId, paymentLink: "https://bank.invalid/Payments/Pay?id=wrong" };
  await assert.rejects(api.initAmeriaPayment(order));
});

test("restart: recover only bound Vercel orders and check without reinitializing", async t => {
  const rows = [];
  const { api, order, state } = load(t, rows);
  rows.push({ id: crypto.randomUUID(), id_payment: "OLD-RAILWAY" },
    { id: api.newCheckoutId(), id_payment: null }, { id: order.checkoutId, id_payment: paymentId },
    { id: api.newCheckoutId(), id_payment: "NEEDS-RPC" });
  delete process.env.AMERIA_TEST_TG_ID;
  const work = [];
  state.reply = { status: "paid" };
  await api.recoverVercelPayments(id => work.push(api.checkVercelPayment(id)));
  assert.deepEqual(await Promise.all(work), ["paid", "paid"]);
  assert.deepEqual(state.queries, [{
    select: "id,id_payment", source_channel: "eq.telegram_bot", payment_provider: "eq.ameria",
    tgid: `eq.${pilot}`, processed_at: "is.null", id_payment: "not.is.null", status: "in.(Created,Paid)",
  }]);
  assert.deepEqual(state.requests.map(r => r.body.paymentId), [paymentId, "NEEDS-RPC"]);
  assert.ok(state.requests.every(r => r.pathname === "/api/internal/ameria/check"));
});

test("manual retry validates the pilot and checkout and sends only signed checks, even after issuance is off", async t => {
  const rows = [];
  const { api, order, state } = load(t, rows);
  delete process.env.AMERIA_TEST_TG_ID;
  const retry = () => api.recheckVercelPayment(pilot, order.checkoutId);
  assert.equal(await api.recheckVercelPayment(1, order.checkoutId), "invalid");
  assert.equal(await api.recheckVercelPayment(pilot, crypto.randomUUID()), "invalid");
  assert.equal(await api.recheckVercelPayment(pilot, paymentId), "invalid");
  assert.equal(state.queries.length, 0);
  assert.equal(await retry(), "not_found");
  rows.push({ id_payment: null });
  assert.equal(await retry(), "not_found");
  assert.equal(state.requests.length, 0);
  rows[0].id_payment = paymentId;
  for (const status of ["pending", "unverified", "paid", "paid"]) {
    state.reply = { status };
    assert.equal(await retry(), status);
  }
  for (const q of state.queries) {
    assert.deepEqual(q, { select: "id_payment", id: `eq.${order.checkoutId}`, tgid: `eq.${pilot}`,
      source_channel: "eq.telegram_bot", payment_provider: "eq.ameria" });
  }
  assert.equal(state.requests.length, 4);
  for (const req of state.requests) {
    assert.deepEqual(req, { pathname: "/api/internal/ameria/check", body: { paymentId, tgId: pilot } });
  }
});

test("Railway check and generic payment helper refuse Vercel orders", async t => {
  const rows = [];
  const { order, state } = load(t, rows);
  rows.push({ id: order.checkoutId, id_payment: paymentId, status: "Created",
    source_channel: "telegram_bot", payment_provider: "ameria" });
  t.mock.method(console, "log", () => {});
  const railway = require("../lib/payments/ameria");
  const purchases = require("../lib/supabase/purchases");
  assert.equal(await railway.checkAmeriaPayment(paymentId), "not_found");
  assert.equal((await purchases.markPurchasePaidAndProcess(paymentId)).reason, "ameria_requires_bank_verification");
  assert.equal(state.requests.length, 0);
});

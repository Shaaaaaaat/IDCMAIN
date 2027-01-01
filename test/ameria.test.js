const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const { createClient } = require("@supabase/supabase-js");
const server = require("../lib/supabase/server");

const paymentId = "aaaa1111-bbbb-2222-cccc-333333333333";
const order = {
  tariff: {
    paymentSystem: "ameria", currency: "EUR", sum: 108, lessons: 12,
    studio: "calisthenics_light", tag: "ds_eur_light_start",
  },
  tag: "short12", tgId: 123, email: "buyer@example.invalid", fullName: "Buyer",
};

function loadPayments() {
  delete require.cache[require.resolve("../lib/supabase/purchases")];
  delete require.cache[require.resolve("../lib/payments/ameria")];
  return require("../lib/payments/ameria");
}

// Real PostgREST query builder. Only the HTTP transports and the database are simulated.
function setup(t) {
  const env = process.env;
  process.env = {
    AMERIA_TEST_TG_ID: String(order.tgId),
    AMERIA_VPOS_BASE: "https://vpos.invalid/VPOS///", APP_BASE_URL: "https://return.invalid/",
    AMERIA_CLIENT_ID: "mock", AMERIA_USERNAME: "mock", AMERIA_PASSWORD: "mock",
  };
  t.after(() => { process.env = env; });
  const db = { calls: [], credits: 0, notifications: 0, writes: true };
  const fail = () => Response.json({ message: "mock error" }, { status: 400 });
  const client = createClient("https://db.invalid", "mock", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (url, init) => {
        const { pathname, searchParams } = new URL(url);
        const { select, ...filters } = Object.fromEntries(searchParams);
        const body = init.body && JSON.parse(init.body);
        const matches = () => db.row && Object.entries(filters).every(([key, filter]) =>
          filter === "is.null" ? db.row[key] == null : filter === `eq.${db.row[key]}`
        );
        const projection = () => Object.fromEntries(select.split(",").map(k => [k, db.row[k]]));
        if (pathname === "/rest/v1/rpc/process_paid_purchase") {
          db.calls.push("rpc");
          assert.equal(body.p_purchase_id, db.row.id);
          assert.equal(db.row.status, "Paid");
          if (db.rpcFailure === "transport") return fail();
          if (db.rpcFailure === "business") return Response.json({ ok: false });
          if (db.rpcFailure === "unprocessed") return Response.json({ ok: true });
          if (db.row.processed_at) return Response.json({ ok: true, already_processed: true });
          db.credits++;
          db.notifications++;
          db.row.processed_at = new Date().toISOString();
          return Response.json({ ok: true });
        }
        assert.equal(pathname, "/rest/v1/purchases");
        if (init.method === "POST") {
          db.calls.push("insert");
          assert.equal(searchParams.has("on_conflict"), false);
          if (db.insertReply) return db.insertReply(body);
          if (db.row || db.failInsert) return fail();
          db.row = { ...body, processed_at: null, paid_at: null };
          return Response.json(db.insertResponse ?? projection(), { status: 201 });
        }
        if (init.method === "GET") return Response.json(matches() ? [projection()] : []);
        assert.equal(init.method, "PATCH");
        const date = "paid_at" in body;
        db.calls.push(date ? "date" : "status");
        if (date) {
          db.dateFilters = filters;
          if (db.dateFailure === "timeout") throw new DOMException("timeout", "TimeoutError");
          if (db.dateFailure === "error") return fail();
        } else if (db.failStatus) return fail();
        db.beforePatch?.(db.row);
        const updated = matches();
        if (updated) Object.assign(db.row, body);
        return select ? Response.json(updated ? [projection()] : []) : new Response(null, { status: 204 });
      },
    },
  });
  t.mock.method(server, "getSupabaseServerClient", options => {
    if (!db.clientUnavailable) return client;
    assert.equal(options.logInitError, false);
    return null;
  });
  t.mock.method(server, "isSupabasePurchasesWriteEnabled", () => db.writes);
  db.logs = [];
  t.mock.method(console, "warn", (...args) => db.logs.push(args));
  t.mock.method(console, "error", (...args) => db.logs.push(args));
  t.mock.method(axios, "post", async (url, body) => {
    if (db.networkError) throw Object.assign(new Error(order.email), { config: { data: body } }, db.networkError);
    if (url === "https://vpos.invalid/VPOS/api/VPOS/InitPayment") {
      db.calls.push("init");
      db.init = body;
      return { status: db.http ?? 200, data: db.initReply ?? { ResponseCode: 1, PaymentID: paymentId } };
    }
    assert.equal(url, "https://vpos.invalid/VPOS/api/VPOS/GetPaymentDetails");
    assert.deepEqual(Object.keys(body).sort(), ["Password", "PaymentID", "Username"]);
    assert.equal(body.PaymentID, db.row.id_payment);
    db.calls.push("details");
    return {
      status: db.http ?? 200,
      data: {
        ResponseCode: "00", OrderStatus: 2, PaymentState: "payment_deposited",
        OrderID: db.init.OrderID, Currency: db.init.Currency,
        Amount: db.init.Amount, DepositedAmount: db.init.Amount, RefundedAmount: 0,
        ...db.details,
      },
    };
  });
  return { db, ...loadPayments() };
}

test("InitPayment requires one exact allowed Telegram sender before any external call", async t => {
  const { db, initAmeriaPayment } = setup(t);
  for (const tgId of [456, "123", null, undefined, 0, -123]) {
    await assert.rejects(initAmeriaPayment({ ...order, tgId }), /ameria_disabled/);
  }
  for (const setting of ["", " ", "0123", "123 ", "123.0", "123,456", "123abc", "1.23e2", "456"]) {
    process.env.AMERIA_TEST_TG_ID = setting;
    await assert.rejects(initAmeriaPayment(order), /ameria_disabled/);
  }
  delete process.env.AMERIA_TEST_TG_ID;
  await assert.rejects(initAmeriaPayment(order), /ameria_disabled/);
  assert.deepEqual(db.calls, []);
  assert.deepEqual(db.logs, []);
});

test("checkout identifies invalid order fields before any request without logging values", async t => {
  const { db, initAmeriaPayment } = setup(t);
  for (const [changes, reason] of [
    [{ email: " " }, "missing_email"], [{ email: order.fullName }, "invalid_email"],
    [{ tariff: null }, "invalid_tariff"], [{ tag: "long36" }, "tariff_lessons_mismatch"],
    [{ tariff: { ...order.tariff, studio: order.email } }, "invalid_course"],
    [{ tariff: { ...order.tariff, currency: undefined } }, "invalid_currency"],
    [{ tariff: { ...order.tariff, tag: order.email } }, "course_tag_mismatch"],
    [{ tariff: { ...order.tariff, sum: 0 } }, "invalid_amount"],
  ]) {
    await assert.rejects(initAmeriaPayment({ ...order, ...changes }), /ameria_invalid_order/);
    assert.deepEqual(db.logs.splice(0), [["ameria_payment", { stage: "order", reason }]]);
  }
  assert.deepEqual(db.calls, []);
});

test("configuration failures have distinct safe reasons and never call the bank", async t => {
  const { db, initAmeriaPayment } = setup(t);
  const valid = { ...process.env };
  for (const [changes, reason] of [
    [{ APP_BASE_URL: order.email }, "invalid_app_base_url"],
    [{ AMERIA_VPOS_BASE: "http://vpos.invalid" }, "invalid_vpos_base"],
    [{ AMERIA_CLIENT_ID: "" }, "missing_client_id"],
    [{ AMERIA_USERNAME: "" }, "missing_bank_credentials"],
    [{ AMERIA_PASSWORD: "" }, "missing_bank_credentials"],
    [{}, "supabase_write_disabled"], [{}, "supabase_client_unavailable"],
  ]) {
    process.env = { ...valid, ...changes };
    db.writes = reason !== "supabase_write_disabled";
    db.clientUnavailable = reason === "supabase_client_unavailable";
    await assert.rejects(initAmeriaPayment(order));
    assert.deepEqual(db.logs.splice(0), [["ameria_payment", { stage: "config", reason }]]);
  }
  assert.deepEqual(db.calls, []);
});

test("bank transport logs only validated HTTP status or a fixed category", async t => {
  const { db, initAmeriaPayment } = setup(t);
  for (const [error, reason] of [
    [{ code: "ETIMEDOUT" }, "timeout"],
    [{ response: { status: 401, data: order } }, "http_401"],
    [{ code: order.email, response: { status: order.email } }, "request_failed"],
  ]) {
    db.networkError = error;
    await assert.rejects(initAmeriaPayment(order), /ameria_request_failed/);
    const id = db.logs[0][1].purchase_id;
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(db.logs.splice(0), [["ameria_payment", { stage: "InitPayment", reason, purchase_id: id }]]);
  }
  assert.equal(db.row, undefined);
});

test("insert failures distinguish transport, PostgREST and returned fields without logging rows", async t => {
  const { db, initAmeriaPayment } = setup(t);
  for (const [reply, reason] of [
    [() => { throw new Error(order.email); }, "transport_failed"],
    [() => Response.json({ code: "23505", details: order }, { status: 409 }), "postgrest_23505"],
    [() => Response.json({ code: order.email, message: order.fullName }, { status: 403 }), "postgrest_http_403"],
    [() => new Response(null, { status: 201 }), "missing_row"],
    [body => Response.json({ ...body, id: order.email }), "mismatch_id"],
    [body => Response.json({ ...body, currency: order.email }), "mismatch_currency"],
  ]) {
    db.insertReply = reply;
    await assert.rejects(initAmeriaPayment(order), /ameria_order_not_saved/);
    assert.deepEqual(db.calls.splice(0), ["init", "insert"]);
    assert.deepEqual(db.logs.splice(0), [["ameria_payment", { stage: "supabase_insert", reason }]]);
  }
});

test("the pilot switch blocks new links but existing payments still settle after restart", async t => {
  const { db, initAmeriaPayment, checkAmeriaPayment } = setup(t);
  const result = await initAmeriaPayment(order);
  delete process.env.AMERIA_TEST_TG_ID;
  await assert.rejects(initAmeriaPayment(order), /ameria_disabled/);
  db.details = { PaymentState: "payment_started", OrderStatus: 0 };
  assert.equal(await checkAmeriaPayment(result.paymentId), "pending");
  db.details = {};
  const restarted = loadPayments();
  assert.equal(await restarted.checkAmeriaPayment(result.paymentId), "paid");
  assert.equal(await checkAmeriaPayment(result.paymentId), "paid");
  assert.deepEqual(db.calls, ["init", "insert", "details", "details", "date", "status", "rpc"]);
  assert.equal(db.credits, 1);
  assert.equal(db.notifications, 1);
});

test("init saves the complete order before releasing the bank URL", async t => {
  const { db, initAmeriaPayment } = setup(t);
  const result = await initAmeriaPayment(order);
  assert.deepEqual(db.calls, ["init", "insert"]);
  assert.equal(db.init.Amount, 108);
  assert.equal(db.init.Currency, "978");
  assert.equal(db.init.Timeout, 1200);
  assert.equal(db.init.BackURL, "https://return.invalid/pay/ameria/return?locale=ru");
  assert.ok(Number.isInteger(db.init.OrderID) && db.init.OrderID > 0 && db.init.OrderID <= 2000000000);
  assert.equal(JSON.parse(db.init.Opaque).tariffId, "short12");
  assert.equal(db.row.source_channel, "telegram_bot");
  assert.equal(db.row.payment_provider, "ameria");
  assert.equal(db.row.status, "Created");
  assert.equal(db.row.id_payment, paymentId.toUpperCase());
  assert.equal(db.row.tgid, order.tgId);
  assert.equal(db.row.price_per_lesson, 9);
  assert.equal(result.paymentLink, `https://vpos.invalid/VPOS/Payments/Pay?id=${paymentId}&lang=ru`);
  await assert.rejects(initAmeriaPayment(order), /not_saved/);
  assert.equal(db.calls.includes("rpc"), false);
});

test("no link for failed/invalid init, disabled DB or missing saved order", async t => {
  const { db, initAmeriaPayment } = setup(t);
  db.writes = false;
  await assert.rejects(initAmeriaPayment(order));
  db.writes = true;
  await assert.rejects(initAmeriaPayment({ ...order, tariff: { ...order.tariff, tag: "ds_eur" } }));
  assert.equal(db.calls.length, 0);
  for (const initReply of [{ ResponseCode: 1 }, { ResponseCode: 1, PaymentID: " " },
    { ResponseCode: "1", PaymentID: paymentId }, { ResponseCode: "00", PaymentID: paymentId }]) {
    db.initReply = initReply;
    await assert.rejects(initAmeriaPayment(order));
  }
  db.initReply = undefined;
  db.http = 500;
  await assert.rejects(initAmeriaPayment(order));
  assert.equal(db.row, undefined);
  db.http = 200;
  db.failInsert = true;
  await assert.rejects(initAmeriaPayment(order));
  db.failInsert = false;
  db.insertResponse = { id_payment: paymentId };
  await assert.rejects(initAmeriaPayment(order));
});

test("invalid BackURL and network failures fail closed; non-UUID bank IDs preserve case", async t => {
  const { db, initAmeriaPayment, checkAmeriaPayment } = setup(t);
  for (const url of ["", "invalid", "http://return.invalid", "https://return.invalid/path"]) {
    process.env.APP_BASE_URL = url;
    await assert.rejects(initAmeriaPayment(order), /ameria_invalid_base/);
  }
  assert.deepEqual(db.calls, []);
  process.env.APP_BASE_URL = "https://other.invalid";
  db.networkError = true;
  await assert.rejects(initAmeriaPayment(order), /ameria_request_failed/);
  db.networkError = false;
  db.initReply = { ResponseCode: 1, PaymentID: "  Mixed.Id-123 " };
  const { paymentLink } = await initAmeriaPayment(order);
  assert.equal(db.init.BackURL, "https://other.invalid/pay/ameria/return?locale=ru");
  assert.equal(new URL(paymentLink).searchParams.get("id"), "Mixed.Id-123");
  assert.equal(db.row.id_payment, "Mixed.Id-123");
  db.networkError = true;
  await assert.rejects(checkAmeriaPayment("Mixed.Id-123"), /ameria_request_failed/);
  db.networkError = false;
  db.http = 503;
  await assert.rejects(checkAmeriaPayment("Mixed.Id-123"), /ameria_bank_error/);
  assert.equal(db.credits, 0);
  db.http = 200;
  assert.equal(await checkAmeriaPayment("Mixed.Id-123"), "paid");
});

for (const [studio, key] of Object.entries({
  calisthenics_light: "light", calisthenics_classic: "classic", pullups_for_ladies: "pullups",
  handstand: "handstand", calisthenics_for_crossfit: "crossfit",
})) {
  test(`classification and full deposit after restart: ${key}`, async t => {
    const { db, initAmeriaPayment } = setup(t);
    for (const currency of ["EUR", "USD"]) {
      db.row = null;
      const name = `ds_${currency.toLowerCase()}_${key}`;
      const sum = currency === "EUR" ? 108 : 132;
      await initAmeriaPayment({ ...order, tariff: { ...order.tariff, studio, currency, sum, tag: `${name}_start` } });
      assert.equal(db.row.course_name, name);
      assert.equal(db.row.format, "ds");
      assert.equal(db.row.tag, "short12");
      assert.equal(db.init.Currency, currency === "EUR" ? "978" : "840");
      db.details = currency === "EUR" ? {} : {
        OrderID: String(db.init.OrderID), OrderStatus: "2", PaymentID: paymentId,
        Amount: "132.00", DepositedAmount: "132.0000", RefundedAmount: "0.00",
      };
      const { checkAmeriaPayment } = loadPayments();
      assert.equal(await checkAmeriaPayment(` ${paymentId} `), "paid");
      assert.deepEqual(db.calls.slice(-4), ["details", "date", "status", "rpc"]);
      assert.equal(db.dateFilters.status, "eq.Created");
      assert.equal(db.dateFilters.paid_at, "is.null");
      assert.ok(Date.parse(db.row.paid_at) <= Date.now());
      assert.equal(db.row.status, "Paid");
      assert.ok(db.row.processed_at);
    }
  });
}

test("absent, contradictory or incomplete details never credit a purchase", async t => {
  const { db, initAmeriaPayment, checkAmeriaPayment } = setup(t);
  await initAmeriaPayment(order);
  for (const field of ["Amount", "DepositedAmount", "RefundedAmount", "Currency", "OrderID",
    "OrderStatus", "ResponseCode", "PaymentState"]) {
    for (const missing of [null, undefined, "", false, []]) {
      db.details = { [field]: missing };
      assert.notEqual(await checkAmeriaPayment(paymentId), "paid", field);
    }
  }
  for (const details of [
    { ResponseCode: "0999" }, { ResponseCode: "05", RespCode: "00" }, { RespCode: "05" },
    { PaymentState: "not_deposited" }, { PaymentState: "payment_autoauthorized" },
    { PaymentState: "payment_approved", ApprovedAmount: 108 }, { PaymentState: "payment_refunded" },
    { PaymentState: "payment_void" }, { OrderStatus: 1 }, { OrderStatus: 6 }, { OrderStatus: 5 },
    { Currency: "840" }, { Amount: "108.01" }, { DepositedAmount: 107 }, { DepositedAmount: "108.001" },
    { RefundedAmount: "0.01" }, { OrderID: db.init.OrderID + 1 }, { PaymentID: "another" },
  ]) {
    db.details = details;
    assert.notEqual(await checkAmeriaPayment(paymentId), "paid");
  }
  for (const details of [{ OrderStatus: 0 }, { ResponseCode: "0-100" }, { PaymentState: "payment_started" }]) {
    db.details = details;
    assert.equal(await checkAmeriaPayment(paymentId), "pending");
  }
  assert.equal(db.row.status, "Created");
  assert.equal(db.row.paid_at, null);
  assert.equal(db.credits, 0);
});

test("waiting, preauthorization and successful confirmation produce no warnings", async t => {
  const { db, initAmeriaPayment, checkAmeriaPayment } = setup(t);
  await initAmeriaPayment(order);
  for (const details of [{ OrderStatus: 0 }, { OrderStatus: "0" }, { ResponseCode: "0-100" },
    { PaymentState: "payment_started" }, { PaymentState: "payment_approved" },
    { PaymentState: "payment_autoauthorized" }]) {
    db.details = details;
    for (let i = 0; i < 3; i++) assert.equal(await checkAmeriaPayment(paymentId), "pending");
  }
  assert.equal(db.notifications, 0);
  db.details = {};
  assert.equal(await checkAmeriaPayment(paymentId), "paid");
  assert.equal(db.notifications, 1);
  assert.deepEqual(db.logs, []);
});

test("InitPayment logs only the stage, purchase UUID, fixed reason and validated code", async t => {
  const { db, initAmeriaPayment } = setup(t);
  for (const [response, reason, code] of [
    [{ ResponseCode: "0999" }, "init_rejected", "0999"],
    [{ ResponseCode: 1 }, "invalid_payment_id", "1"],
    [{ ResponseCode: order.email }, "init_rejected"],
    [{}, "missing_response_code"],
  ]) {
    db.initReply = { ...response, Opaque: order.email, Description: order.fullName };
    await assert.rejects(initAmeriaPayment(order), /ameria_init_failed/);
    assert.equal(db.logs.length, 1);
    const [event, fields] = db.logs.pop();
    assert.equal(event, "ameria_payment");
    assert.match(fields.purchase_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(fields, {
      stage: "InitPayment", reason, purchase_id: fields.purchase_id, ...(code && { response_code: code }),
    });
  }
});

test("details diagnostics omit raw data and deduplicate repeated failures per purchase", async t => {
  const { db, initAmeriaPayment, checkAmeriaPayment } = setup(t);
  await initAmeriaPayment(order);
  const base = { stage: "GetPaymentDetails", purchase_id: db.row.id };
  for (const [details, reason, code = "00"] of [
    [{ ResponseCode: "0999" }, "declined", "0999"],
    [{ ResponseCode: "05" }, "response_code", "05"],
    [{ RespCode: "05" }, "conflicting_codes"],
    [{ PaymentState: "payment_refunded" }, "refunded"],
    [{ PaymentState: "payment_void" }, "canceled"],
    [{ PaymentState: order.email }, "payment_state"],
    [{ OrderStatus: 1 }, "order_status"],
    [{ OrderID: db.init.OrderID + 1 }, "order_id_mismatch"],
    [{ PaymentID: "OTHER-ID" }, "payment_id_mismatch"],
    [{ Currency: "840" }, "currency_mismatch"],
    [{ Amount: 100 }, "amount_mismatch"],
    [{ DepositedAmount: 100 }, "deposit_mismatch"],
    [{ RefundedAmount: 1 }, "refund_mismatch"],
    [{ DepositedAmount: null }, "missing_DepositedAmount"],
    [{ ResponseCode: order.email }, "response_code", null],
    [{ ResponseCode: { value: "0999" } }, "response_code", null],
    [{ ResponseCode: "123456789" }, "response_code", null],
  ]) {
    db.details = { ...details, Opaque: order, Description: order.email };
    const before = db.logs.length;
    await Promise.all([checkAmeriaPayment(paymentId), checkAmeriaPayment(paymentId)]);
    const expected = { ...base, reason, ...(code && { response_code: code }) };
    const repeated = before > 0 && db.logs[before - 1][1].reason === reason &&
      db.logs[before - 1][1].response_code === expected.response_code;
    assert.equal(db.logs.length, before + (repeated ? 0 : 1));
    assert.deepEqual(db.logs.at(-1), ["ameria_payment", expected]);
  }
  db.networkError = true;
  for (let i = 0; i < 3; i++) await assert.rejects(checkAmeriaPayment(paymentId), /ameria_request_failed/);
  assert.equal(db.logs.filter(([, e]) => e.reason === "request_failed").length, 1);
  assert.deepEqual(db.logs.at(-1), ["ameria_payment", { ...base, reason: "request_failed" }]);
  assert.equal(db.credits + db.notifications, 0);
});

test("only new Ameria bot orders are eligible; concurrent cancellation wins", async t => {
  const { db, initAmeriaPayment, checkAmeriaPayment } = setup(t);
  await initAmeriaPayment(order);
  const original = db.row;
  for (const change of [{ source_channel: "website" }, { payment_provider: null },
    { payment_provider: "robokassa" }, { payment_provider: "yookassa" }, { status: "Matched" },
    { status: "Canceled" }]) {
    db.row = { ...original, ...change };
    assert.equal(await checkAmeriaPayment(paymentId), "not_found");
  }
  assert.deepEqual(db.calls, ["init", "insert"]);
  db.row = original;
  db.beforePatch = row => { row.status = "Canceled"; };
  assert.equal(await checkAmeriaPayment(paymentId), "unverified");
  assert.equal(db.row.paid_at, null);
  assert.equal(db.credits, 0);
});

test("parallel polling, check and return produce one credit and one notification event", async t => {
  const { db, initAmeriaPayment, checkAmeriaPayment } = setup(t);
  await initAmeriaPayment(order);
  const checks = await Promise.all([checkAmeriaPayment(paymentId), checkAmeriaPayment(paymentId),
    loadPayments().checkAmeriaPayment(paymentId)]);
  assert.deepEqual(checks, ["paid", "paid", "paid"]);
  const firstDate = db.row.paid_at;
  const calls = db.calls.length;
  assert.equal(await checkAmeriaPayment(paymentId), "paid");
  assert.equal(db.row.paid_at, firstDate);
  assert.equal(db.calls.length, calls);
  assert.equal(db.credits, 1);
  assert.equal(db.notifications, 1);
});

for (const failure of ["timeout", "error", "existing"]) {
  test(`paid_at ${failure} does not prevent payment processing`, async t => {
    const { db, initAmeriaPayment, checkAmeriaPayment } = setup(t);
    await initAmeriaPayment(order);
    if (failure === "existing") db.row.paid_at = "2026-12-28T00:00:00Z";
    const before = db.row.paid_at;
    db.dateFailure = failure;
    assert.equal(await checkAmeriaPayment(paymentId), "paid");
    assert.equal(db.row.paid_at, before);
    assert.equal(db.credits, 1);
  });
}

test("status and RPC failures cannot report success; Paid can be completed later", async t => {
  const { db, initAmeriaPayment, checkAmeriaPayment } = setup(t);
  await initAmeriaPayment(order);
  db.failStatus = true;
  await assert.rejects(checkAmeriaPayment(paymentId));
  assert.ok(!db.calls.includes("rpc"));
  db.failStatus = false;
  const date = db.row.paid_at;
  for (const reason of ["business", "transport"]) {
    db.rpcFailure = reason;
    await assert.rejects(checkAmeriaPayment(paymentId));
  }
  db.rpcFailure = "unprocessed";
  assert.equal(await checkAmeriaPayment(paymentId), "unverified");
  assert.equal(db.credits, 0);
  db.rpcFailure = null;
  assert.equal(await loadPayments().checkAmeriaPayment(paymentId), "paid");
  assert.equal(db.row.paid_at, date);
  assert.equal(db.credits, 1);
});

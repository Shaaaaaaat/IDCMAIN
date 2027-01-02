const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const crypto = require("node:crypto");
const axios = require("axios");
const { InlineKeyboard, Keyboard } = require("grammy");
const { ameriaCourse, canStartAmeriaPayment, reportIssue } = require("../lib/payments/ameria");

const source = fs.readFileSync(require.resolve("../index.js"), "utf8");
const noop = () => {};

// Register the actual handlers in isolation: no dotenv, bot, database, timers or listener.
function app(t, useYoo = false) {
  const original = process.env;
  process.env = {
    PURCHASE_LINK_ADMIN_CHAT_ID: "1", USE_YOOKASSA: useYoo ? "1" : "0",
    ROBO_ID: "mock", ROBO_SECRET1: "mock", ROBO_SECRET2: "mock",
    YOOKASSA_SHOP_ID: "mock", YOOKASSA_SECRET_KEY: "mock",
    YOOKASSA_RETURN_URL: "https://yoo.invalid/return",
    APP_BASE_URL: "https://bot.invalid", AIRTABLE_PURCHASES: "mock", AMERIA_TEST_TG_ID: "123",
  };
  t.after(() => { process.env = original; });
  const routes = {};
  const events = [];
  const session = { email: "buyer@example.invalid", step: "completed", save: noop, userState: {} };
  const state = { session, events, orders: [], checks: [], messages: [], logs: [], result: "paid" };
  t.mock.method(console, "warn", (...args) => state.logs.push(args));
  const payment = {
    id: "yoo-payment", status: "succeeded", recipient: { account_id: "mock" },
    confirmation: { confirmation_url: "https://yoo.invalid/pay" },
  };
  t.mock.method(axios, "post", async (_, body) => {
    events.push("yoo-init");
    state.yooBody = body;
    return { data: { ...payment, ...body, confirmation: payment.confirmation } };
  });
  t.mock.method(axios, "get", async () => {
    events.push("yoo-details");
    return { data: { ...state.yooBody, ...payment } };
  });
  const modules = {
    dotenv: { config: noop }, stripe: noop, fs: { readFileSync: () => "{}" },
    grammy: {
      InlineKeyboard, Keyboard,
      Bot: class {
        api = { sendMessage: async () => { events.push("notify"); } };
        on(name, fn) { routes[name] = fn; }
        command() {}
        catch() {}
        start() {}
      },
    },
    express: () => ({
      get(path, fn) { routes[`GET ${path}`] = fn; },
      post(path, fn) { routes[`POST ${path}`] = fn; },
      listen(_port, fn) { state.started = fn; }, use: noop,
    }),
    "body-parser": { json: noop, urlencoded: noop },
    crypto: { ...crypto, randomInt: () => 12345 },
    axios: {
      async post(_, { fields }) { state.record = fields; events.push("airtable"); },
      async get() { return { data: { records: [{ id: "record", fields: state.record || { tgId: 123 } }] } }; },
      async patch(_, { fields }) {
        events.push("patch");
        if (state.record) Object.assign(state.record, fields);
      },
    },
    "./database": noop, "./sessionModel": { findOne: async () => session },
    "./lib/purchase-token-flow": {}, "./lib/supabase/clients": {},
    "./lib/payments/provider": require("../lib/payments/provider"),
    "./lib/payments/yookassa": require("../lib/payments/yookassa"),
    "./lib/payments/ameria": {
      ameriaCourse, reportIssue,
      async checkAmeriaPayment(id) {
        state.checks.push(id);
        if (state.result === "error") throw new Error("mock");
        return state.result;
      },
    },
    "./lib/payments/ameria-vercel": {
      canStartAmeriaPayment,
      newCheckoutId: require("../lib/payments/ameria-vercel").newCheckoutId,
      async recoverVercelPayments(resume) {
        for (const id of state.pending || []) resume(id);
      },
      async recheckVercelPayment(tgId, id) {
        if (tgId !== 123 || state.orders[0]?.checkoutId !== id) return "invalid";
        state.manual = (state.manual || 0) + 1;
        if (state.result === "error") throw new Error(session.email);
        return state.result;
      },
      async initAmeriaPayment(input) {
        if (state.initError) throw state.initError;
        state.orders.push(input);
        return { paymentId: "ameria-id", paymentLink: state.ameriaLink || "https://bank.invalid/pay", isAmeria: true };
      },
      async checkVercelPayment(id) {
        state.checks.push(id);
        if (state.result === "error") throw new Error("mock");
        return state.result;
      },
    },
    "./lib/supabase/purchases": {
      normalizePersonName: name => name || null,
      async upsertPurchaseCreated(input) { state.upsert = input; events.push("upsert"); },
      async createYooKassaPurchaseCreated() {
        events.push("create");
        return { ok: true, purchaseId: "order" };
      },
      async attachYooKassaPaymentId(ids) {
        events.push("attach");
        state.attached = ids;
        return { ok: true };
      },
      async confirmYooKassaPurchase(input) {
        events.push("confirm");
        state.confirmed = input;
        return { ok: true };
      },
      async markPurchasePaidAndProcess(id) { events.push(`paid-${id}`); },
    },
  };
  const sandbox = {
    require: name => {
      if (!Object.hasOwn(modules, name)) throw new Error("Unexpected dependency");
      return modules[name];
    },
    console: {
      log: noop, error: (...args) => state.logs.push(args), warn: (...args) => state.logs.push(args),
    },
    process: { env: process.env },
    URL, URLSearchParams, setTimeout,
  };
  vm.runInNewContext(source, sandbox, { filename: "bot-under-test.js" });
  state.fastForwardPoll = () => {
    let now = Date.now();
    sandbox.Date = class extends Date { static now() { return now; } };
    sandbox.wait = async ms => { now += ms; };
  };
  sandbox.getUserInfo = async () => state.user;
  sandbox.updateAirtableRecord = noop;
  const ctx = {
    from: { id: 123, first_name: "Buyer" }, answerCallbackQuery: noop,
    reply: async (text, options) => {
      if (state.sendError && text.startsWith("Для оплаты")) throw state.sendError;
      state.messages.push(text);
      state.options = options;
      state.buttons = options?.reply_markup?.inline_keyboard?.flat().map(btn => btn.callback_data).filter(Boolean);
    },
  };
  state.click = (data, id = 123) => routes["callback_query:data"]({
    ...ctx, from: { ...ctx.from, id }, callbackQuery: { data },
  });
  state.text = (text, id = 123) => routes["message:text"]({ ...ctx, from: { ...ctx.from, id }, message: { text } });
  state.request = async (route, req) => {
    const res = {
      code: 200, set() { return this; }, type() { return this; }, end: noop,
      status(code) { this.code = code; return this; },
      sendStatus(code) { this.code = code; },
      send(body) { this.body = body; }, json(body) { this.body = body; },
    };
    await routes[route](req, res);
    return res;
  };
  state.rub = () => sandbox.generateSecondPaymentLink("buy_1100_light_ru", session.email, 123, "Buyer");
  return state;
}

const site = "https://www.idocalisthenics.com/ru#pricing-top";
test("startup resumes checks only; duplicate work is coalesced and never initializes an order", async t => {
  const bot = app(t);
  bot.pending = ["first-payment", "first-payment", "second-payment"];
  bot.started();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(bot.checks, ["first-payment", "second-payment"]);
  assert.equal(bot.messages.length + bot.orders.length + bot.logs.length, 0);
});

test("a failed reply keeps the same checkout ID for the next attempt", async t => {
  const bot = app(t);
  Object.assign(bot.session, { studio: "handstand", step: "awaiting_card_type" });
  await bot.click("foreign_card");
  await bot.click("curr_usd");
  bot.sendError = new Error("mock");
  await bot.click("buy_132_handstand_usd");
  bot.sendError = null;
  await bot.click("buy_132_handstand_usd");
  assert.equal(bot.orders.length, 2);
  assert.equal(bot.orders[0].checkoutId, bot.orders[1].checkoutId);
  assert.equal(bot.checks.length, 1);
});

test("Ameria sends the unchanged URL only in the payment button, disables previews and keeps the check button", async t => {
  const bot = app(t);
  bot.ameriaLink = "https://bank.invalid/VPOS/Payments/Pay?id=aAaAaaaa-bbbb-cccc-dddd-eeeeeeeeeeee&lang=ru";
  Object.assign(bot.session, { studio: "calisthenics_classic", step: "awaiting_card_type" });
  await bot.click("foreign_card");
  await bot.click("curr_eur");
  await bot.click("buy_11_classic_eur");
  assert.doesNotMatch(bot.messages.at(-1), /https?:|bank\.invalid/);
  assert.equal(bot.options.link_preview_options.is_disabled, true);
  assert.deepEqual(structuredClone(bot.options.reply_markup.inline_keyboard), [
    [{ text: "Оплатить", url: bot.ameriaLink }],
    [{ text: "Проверить оплату", callback_data: `ameria_check:${bot.orders[0].checkoutId}` }],
  ]);
});

test("after 20 minutes the original button rechecks the exact purchase without re-init or session changes", async t => {
  const bot = app(t);
  bot.fastForwardPoll();
  bot.result = "pending";
  Object.assign(bot.session, { studio: "handstand", step: "awaiting_card_type" });
  await bot.click("foreign_card");
  await bot.click("curr_usd");
  await bot.click("buy_132_handstand_usd");
  const button = bot.buttons[0];
  assert.equal(button, `ameria_check:${bot.orders[0].checkoutId}`);
  assert.ok(Buffer.byteLength(button) <= 64);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bot.checks.length, 100);
  assert.match(bot.messages.at(-1), /Проверить оплату/);
  bot.session.step = "other";
  bot.session.userState = { unrelated: true };
  await bot.click(button, 456);
  assert.match(bot.messages.at(-1), /не найден/);
  bot.result = "error";
  await bot.click(button);
  assert.match(bot.messages.at(-1), /не платите повторно/);
  bot.result = "paid";
  await bot.click(button);
  assert.match(bot.messages.at(-1), /Покупка зачислена/);
  assert.equal(bot.manual, 2);
  assert.equal(bot.checks.length, 100);
  assert.equal(bot.orders.length, 1);
  assert.equal(bot.session.step, "other");
  assert.equal(bot.session.userState.unrelated, true);
  assert.deepEqual(bot.logs, []);
});

for (const mode of ["other sender", "not configured", "invalid configuration"]) {
  test(`Ameria pilot: site only for ${mode}, including old buttons and renewals`, async t => {
    const bot = app(t);
    if (mode === "not configured") delete process.env.AMERIA_TEST_TG_ID;
    if (mode === "invalid configuration") process.env.AMERIA_TEST_TG_ID = "123,456";
    const sender = mode === "other sender" ? 456 : 123;
    Object.assign(bot.session, { userId: "123", step: "awaiting_card_type", studio: "calisthenics_light" });
    bot.user = { tgid: 123, tag: "ds_eur_light", email: bot.session.email };
    const expectSite = async request => {
      const before = bot.messages.length;
      await request();
      assert.equal(bot.messages.length, before + 1);
      assert.ok(bot.messages.at(-1).endsWith(site));
      assert.equal(bot.buttons, undefined);
      assert.equal(bot.session.step, "completed");
    };
    for (const action of ["foreign_card", "curr_eur", "curr_usd", "buy_11_light_eur",
      "buy_360_handstand_usd", "buy_105_ds_eur", "a_da"]) {
      await expectSite(() => bot.click(action, sender));
    }
    bot.user.tag = "ds_usd_classic";
    await expectSite(() => bot.text("Купить онлайн тренировки", sender));
    assert.equal(bot.orders.length + bot.checks.length + bot.events.length, 0);
    assert.deepEqual(bot.logs, []);
  });
}

test("disabling issuance invalidates already displayed choices without blocking RUB", async t => {
  const bot = app(t);
  for (const step of ["currency", "tariff"]) {
    process.env.AMERIA_TEST_TG_ID = "123";
    Object.assign(bot.session, { step: "awaiting_card_type", studio: "calisthenics_light" });
    await bot.click("foreign_card");
    if (step === "tariff") await bot.click("curr_eur");
    const previousButton = bot.buttons[0];
    delete process.env.AMERIA_TEST_TG_ID;
    await bot.click(previousButton);
    assert.ok(bot.messages.at(-1).endsWith(site));
    assert.equal(bot.session.step, "completed");
    assert.equal(bot.session.userState.currency, undefined);
  }
  assert.equal(bot.orders.length + bot.checks.length, 0);
  bot.user = { tag: "ds_rub_light", email: bot.session.email };
  await bot.click("buy_1100_ds_rub");
  assert.equal(bot.record.payment_provider, "robokassa");
});

test("existing four-course menu and all 32 EUR/USD choices retain prices, durations and provider", async t => {
  const bot = app(t, true);
  await bot.click("online");
  const courses = ["calisthenics_light", "calisthenics_classic", "pullups_for_ladies", "handstand"];
  assert.deepEqual(bot.buttons, courses);
  for (const studio of courses) {
    for (const [currency, prices] of Object.entries({ eur: [11, 108, 120, 288], usd: [13, 132, 144, 360] })) {
      for (const [i, price] of prices.entries()) {
        Object.assign(bot.session, { studio, step: "awaiting_card_type" });
        await bot.click("foreign_card");
        assert.deepEqual(bot.buttons, ["curr_eur", "curr_usd"]);
        await bot.click(`curr_${currency}`);
        assert.equal(bot.buttons.length, 4);
        await bot.click(bot.buttons[i]);
        const { tariff, tag } = bot.orders.at(-1);
        assert.match(bot.orders.at(-1).checkoutId, /-8b01-/);
        assert.equal(bot.orders.at(-1).tgId, 123);
        assert.equal(tariff.studio, studio);
        assert.equal(tariff.sum, price);
        assert.equal(tariff.currency, currency.toUpperCase());
        assert.equal(tariff.tag, `ds_${currency}_${ameriaCourse(studio)}_start`);
        assert.equal(tag, ["short1", "short12", "long12", "long36"][i]);
        assert.equal(bot.session.step, "completed");
      }
    }
  }
  assert.equal(bot.orders.length, 32);
  assert.equal(bot.checks.length, 32);
  assert.equal(bot.messages.length, 1 + 3 * 32);
  assert.deepEqual(bot.events, []);
});

test("renewals, legacy buttons and stale course/currency never create an ambiguous order", async t => {
  const bot = app(t);
  bot.user = { tag: "ds_eur", email: bot.session.email };
  await bot.click("buy_105_ds_eur");
  assert.deepEqual(bot.buttons, ["online"]);
  bot.user.tag = "ds_usd_light";
  await bot.click("a_da");
  assert.deepEqual(bot.buttons, ["curr_eur", "curr_usd"]);
  await bot.click("curr_eur");
  await bot.click("buy_13_light_usd");
  assert.deepEqual(bot.buttons, ["curr_eur", "curr_usd"]);
  await bot.click("curr_eur");
  await bot.click("buy_11_classic_eur");
  assert.deepEqual(bot.buttons, ["curr_eur", "curr_usd"]);
  assert.equal(bot.orders.length, 0);
});

for (const provider of ["robokassa", "yookassa"]) {
  for (const via of ["a_da", "menu"]) {
    for (const step of ["normal", "foreign_card", "curr_eur", "curr_usd"]) {
      test(`RUB renewal: ${provider} via ${via} after ${step}`, async t => {
        const bot = app(t, provider === "yookassa");
        if (step === "normal") delete process.env.AMERIA_TEST_TG_ID;
        process.env.APP_BASE_URL = "invalid";
        bot.user = { tag: "ds_rub_classic", email: bot.session.email, fio: "Buyer" };
        for (const [i, amount] of [1100, 9600, 11400, 25200].entries()) {
          if (step !== "normal") {
            Object.assign(bot.session, { step: "awaiting_card_type", studio: "calisthenics_classic" });
            await bot.click("foreign_card");
            if (step !== "foreign_card") await bot.click(step);
          }
          if (via === "menu") await bot.text("Купить онлайн тренировки");
          else await bot.click("a_da");
          assert.equal(bot.session.step, "completed");
          assert.equal(bot.session.userState.currency, undefined);
          assert.equal(bot.session.userState.studio, undefined);
          const button = bot.buttons[i];
          assert.match(button, /^buy_\d+_ds_rub$/);
          bot.events.length = 0;
          await bot.click(button);
          assert.match(bot.messages.at(-1), /по ссылке:/);
          assert.equal(bot.record.Sum, amount);
          assert.equal(bot.record.payment_provider, provider);
          assert.equal(bot.orders.length + bot.checks.length, 0);
          if (provider === "yookassa") {
            assert.equal(Number(bot.yooBody.amount.value), amount);
            assert.equal(bot.yooBody.confirmation.return_url, "https://yoo.invalid/return");
            assert.equal(bot.record.id_uuid, bot.attached.paymentId);
            assert.equal(bot.upsert, undefined);
            const result = await bot.request("POST /webhook/yookassa", {
              body: { event: "payment.succeeded", object: { id: bot.record.id_uuid } },
            });
            assert.equal(result.body.ok, true);
            assert.equal(bot.confirmed.status, "succeeded");
            assert.deepEqual(bot.events, ["notify", "create", "yoo-init", "attach", "airtable",
              "yoo-details", "confirm", "patch"]);
          } else {
            assert.equal(bot.upsert.purchaseSum, amount);
            const InvId = String(bot.record.inv_id);
            const OutSum = String(amount);
            const SignatureValue = crypto.createHash("md5").update(`${OutSum}:${InvId}:mock`).digest("hex");
            const result = await bot.request("POST /webhook/robokassa", {
              body: { InvId, OutSum, SignatureValue },
            });
            assert.equal(result.body, `OK${InvId}`);
            assert.deepEqual(bot.events, ["notify", "airtable", "upsert", "patch",
              "notify", "notify", `paid-${InvId}`]);
          }
          assert.equal(bot.record.Status, "paid");
        }
      });
    }
  }
}

test("direct RUB buttons release only Ameria state, including after a currency switch", async t => {
  const bot = app(t);
  bot.user = { tag: "ds_rub_light", email: bot.session.email };
  Object.assign(bot.session, { step: "awaiting_card_type", studio: "calisthenics_light" });
  await bot.click("foreign_card");
  await bot.click("curr_eur");
  await bot.click("curr_usd");
  assert.equal(bot.buttons[0], "buy_13_light_usd");
  bot.session.userState.unrelated = true;
  await bot.click("buy_1100_ds_rub");
  assert.equal(bot.session.userState.unrelated, true);
  assert.equal(bot.upsert.purchaseSum, 1100);
  bot.session.step = "awaiting_card_type";
  await bot.click("foreign_card");
  await bot.click("russian_card");
  assert.equal(bot.buttons[0], "buy_1100_light_ru");
  assert.equal(bot.orders.length, 0);
});

test("Ameria checkout never forwards exceptions to the general logger or repeats a bank event", async t => {
  const bot = app(t);
  Object.assign(bot.session, { step: "awaiting_card_type", studio: "calisthenics_light" });
  await bot.click("foreign_card");
  await bot.click("curr_eur");
  bot.initError = Object.assign(new Error(bot.session.email), { ameriaReported: true });
  await bot.click("buy_11_light_eur");
  assert.equal(bot.logs.length, 0);
  bot.initError = new Error(bot.session.email);
  await bot.click("buy_11_light_eur");
  assert.deepEqual(structuredClone(bot.logs), [
    ["ameria_payment", { stage: "checkout", reason: "unexpected" }],
  ]);
});

for (const stage of ["telegram_send", "session_save"]) {
  test(`Ameria reports ${stage} once without the exception or buyer details`, async t => {
    const bot = app(t);
    Object.assign(bot.session, { step: "awaiting_card_type", studio: "calisthenics_light" });
    await bot.click("foreign_card");
    await bot.click("curr_eur");
    const error = Object.assign(new Error(bot.session.email), { code: bot.session.email });
    if (stage === "telegram_send") bot.sendError = error;
    else bot.session.save = async () => { throw error; };
    await bot.click("buy_11_light_eur");
    assert.equal(bot.orders.length, 1);
    assert.equal(bot.checks.length, stage === "telegram_send" ? 0 : 1);
    assert.deepEqual(bot.logs, [["ameria_payment", { stage, reason: "unexpected" }]]);
  });
}

test("legacy Railway BackURL and check still use server verification, not browser data", async t => {
  const bot = app(t);
  delete process.env.AMERIA_TEST_TG_ID;
  const path = "GET /pay/ameria/return";
  assert.equal((await bot.request("POST /payments/ameria/init", {})).code, 410);
  await bot.request(path, { method: "HEAD" });
  assert.equal(bot.checks.length, 0);
  for (const key of ["paymentID", "PaymentID", "paymentId", "paymentid", "id"]) {
    bot.result = "pending";
    const query = { [key]: "order-id", responseCode: "00", resposneCode: "00", opaque: "paid" };
    assert.match((await bot.request(path, { query })).body, /пока не подтверждена/);
    assert.equal(bot.checks.at(-1), "order-id");
  }
  const query = { paymentID: "order-id", responseCode: "0999" };
  bot.result = "paid";
  assert.match((await bot.request(path, { query })).body, /^Оплата подтверждена/);
  const check = () => bot.request("POST /payments/ameria/check", { body: { paymentId: "order-id" } });
  assert.equal((await check()).body.paid, true);
  bot.result = "error";
  assert.equal((await check()).code, 503);
  assert.match((await bot.request(path, { query })).body, /пока не подтверждена/);
  assert.deepEqual(bot.events, []);
});

test("Robokassa: RUB menu, signed URL and webhook are independent of APP_BASE_URL", async t => {
  const bot = app(t);
  Object.assign(bot.session, { studio: "calisthenics_light", step: "awaiting_card_type" });
  await bot.click("russian_card");
  assert.deepEqual(bot.buttons, [1100, 9600, 11400, 25200].map(n => `buy_${n}_light_ru`));
  const before = await bot.rub();
  assert.equal(before.provider, "robokassa");
  process.env.APP_BASE_URL = "invalid";
  assert.ok((await bot.rub()).paymentLink === before.paymentLink);
  const { searchParams } = new URL(before.paymentLink);
  const OutSum = searchParams.get("OutSum");
  const InvId = searchParams.get("InvId");
  assert.equal(Number(OutSum), 1100);
  const body = { InvId, OutSum, SignatureValue: "invalid" };
  const callback = () => bot.request("POST /webhook/robokassa", { body });
  assert.equal((await callback()).code, 400);
  body.SignatureValue = crypto.createHash("md5").update(`${OutSum}:${InvId}:mock`).digest("hex");
  assert.equal((await callback()).body, `OK${InvId}`);
  assert.deepEqual(bot.events, ["patch", "notify", "notify", "paid-12345"]);
  assert.equal(bot.orders.length + bot.checks.length, 0);
});

test("YooKassa: RUB redirect, purchase binding and webhook are independent of APP_BASE_URL", async t => {
  const bot = app(t, true);
  const before = await bot.rub();
  const body = bot.yooBody;
  assert.equal(before.provider, "yookassa");
  assert.equal(body.confirmation.return_url, "https://yoo.invalid/return");
  assert.equal(body.amount.currency, "RUB");
  assert.equal(body.amount.value, "1100.00");
  process.env.APP_BASE_URL = "invalid";
  assert.equal((await bot.rub()).paymentLink, before.paymentLink);
  assert.deepEqual(bot.yooBody, body);
  assert.equal(bot.attached.purchaseId, "order");
  assert.equal(bot.attached.paymentId, "yoo-payment");
  const result = await bot.request("POST /webhook/yookassa", {
    body: { event: "payment.succeeded", object: { id: "yoo-payment" } },
  });
  assert.equal(result.body.ok, true);
  assert.equal(bot.confirmed.purchaseId, "order");
  assert.equal(bot.confirmed.status, "succeeded");
  assert.deepEqual(bot.events, ["create", "yoo-init", "attach", "create", "yoo-init", "attach",
    "yoo-details", "confirm", "patch"]);
  assert.equal(bot.orders.length + bot.checks.length, 0);
});

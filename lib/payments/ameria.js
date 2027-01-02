const crypto = require("node:crypto");
const axios = require("axios");
const { isSupabasePurchasesWriteEnabled, getSupabaseServerClient } = require("../supabase/server");
const {
  insertAmeriaPurchase,
  findAmeriaPurchase,
  processAmeriaPurchase,
} = require("../supabase/purchases");

const CURRENCY = { EUR: "978", USD: "840" };
const COURSES = new Map([
  ["calisthenics_light", "light"],
  ["calisthenics_classic", "classic"],
  ["pullups_for_ladies", "pullups"],
  ["handstand", "handstand"],
  ["calisthenics_for_crossfit", "crossfit"],
]);

function ameriaCourse(studio) {
  return COURSES.get(studio);
}

// Temporary pilot: an unset or malformed ID disables only new payments.
function canStartAmeriaPayment(tgId) {
  return Number.isSafeInteger(tgId) && tgId > 0 && process.env.AMERIA_TEST_TG_ID === String(tgId);
}

function normalizePaymentId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  if (!/^[A-Za-z0-9_.-]{6,80}$/.test(id)) return null;
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? id.toUpperCase() : id;
}

// Reconstruct the exact bank order number after a restart, without a second ID column.
function orderIdFor(id) {
  const bytes = Buffer.from(id.replaceAll("-", ""), "hex");
  return crypto.createHash("sha256").update(bytes).digest().readUInt32BE(0) % 2000000000 + 1;
}

function httpsBase(raw, originOnly = false, id) {
  const invalid = () => reportedError("ameria_invalid_base", "config",
    originOnly ? "invalid_app_base_url" : "invalid_vpos_base", id);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (originOnly && url.pathname !== "/")) throw invalid();
  return url.href.replace(/\/+$/, "");
}

// One bounded, process-local record per purchase, shared by poll, check and BackURL.
// Only internal labels, a purchase UUID and a short numeric bank code may leave here.
const lastIssue = new Map();
function reportIssue(stage, reason, id, code) {
  const event = { stage, reason };
  if ((typeof code === "string" || Number.isInteger(code)) && /^\d{1,4}$/.test(String(code))) {
    event.response_code = String(code);
  }
  if (typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
    event.purchase_id = id;
    const signature = `${stage}:${reason}:${event.response_code || ""}`;
    if (lastIssue.get(id) === signature) return;
    lastIssue.set(id, signature);
    if (lastIssue.size > 512) lastIssue.delete(lastIssue.keys().next().value);
  }
  console.warn("ameria_payment", event);
}

function reportedError(message, stage, reason, id, code) {
  reportIssue(stage, reason, id, code);
  return Object.assign(new Error(message), { ameriaReported: true });
}

async function vpos(method, fields, id) {
  const { AMERIA_USERNAME: Username, AMERIA_PASSWORD: Password } = process.env;
  const pollingId = method === "GetPaymentDetails" ? id : undefined;
  if (!Username || !Password) {
    throw reportedError("ameria_credentials_missing", "config", "missing_bank_credentials", pollingId);
  }
  const base = httpsBase(process.env.AMERIA_VPOS_BASE, false, pollingId);
  let response;
  try {
    response = await axios.post(`${base}/api/VPOS/${method}`, {
      Username, Password, ...fields,
    }, {
      headers: { "Content-Type": "application/json" },
      timeout: 20000,
      maxRedirects: 0,
    });
  } catch (error) {
    // Axios errors can carry the full request including merchant credentials.
    const status = error?.response?.status;
    const reason = Number.isInteger(status) && status >= 400 && status <= 599 ? `http_${status}` :
      ["ECONNABORTED", "ETIMEDOUT"].includes(error?.code) ? "timeout" : "request_failed";
    throw reportedError("ameria_request_failed", method, reason, id);
  }
  const { data, status } = response || {};
  if (!Number.isInteger(status) || status < 200 || status >= 300 ||
      !data || typeof data !== "object" || Array.isArray(data)) {
    throw reportedError("ameria_bank_error", method, "invalid_response", id);
  }
  return { base, data };
}

async function initAmeriaPayment({ tariff, tag, tgId, email, fullName }) {
  if (!canStartAmeriaPayment(tgId)) throw new Error("ameria_disabled");
  const invalidOrder = reason => reportedError("ameria_invalid_order", "order", reason);
  if (tariff?.paymentSystem !== "ameria") throw invalidOrder("invalid_tariff");
  const { currency, sum, lessons, studio } = tariff;
  const course = ameriaCourse(studio);
  if (!course) throw invalidOrder("invalid_course");
  if (typeof currency !== "string" || !Object.hasOwn(CURRENCY, currency)) throw invalidOrder("invalid_currency");
  const courseName = `ds_${currency.toLowerCase()}_${course}`;
  if (tariff.tag !== `${courseName}_start`) throw invalidOrder("course_tag_mismatch");
  if (!Number.isFinite(sum) || sum <= 0) throw invalidOrder("invalid_amount");
  if (!Number.isInteger(lessons) || { short1: 1, short12: 12, long12: 12, long36: 36 }[tag] !== lessons) {
    throw invalidOrder("tariff_lessons_mismatch");
  }
  const buyerEmail = String(email || "").trim();
  if (!buyerEmail) throw invalidOrder("missing_email");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyerEmail)) throw invalidOrder("invalid_email");
  const ClientID = process.env.AMERIA_CLIENT_ID;
  if (!ClientID) throw reportedError("ameria_client_missing", "config", "missing_client_id");
  if (!isSupabasePurchasesWriteEnabled()) {
    throw reportedError("ameria_purchases_unavailable", "config", "supabase_write_disabled");
  }
  if (!getSupabaseServerClient({ logInitError: false })) {
    throw reportedError("ameria_purchases_unavailable", "config", "supabase_client_unavailable");
  }
  const id = crypto.randomUUID();
  const { base, data } = await vpos("InitPayment", {
    ClientID,
    Amount: sum,
    OrderID: orderIdFor(id),
    Description: `I Do Calisthenics - ${course} - ${lessons} lessons`,
    Currency: CURRENCY[currency],
    BackURL: `${httpsBase(process.env.APP_BASE_URL, true)}/pay/ameria/return?locale=ru`,
    Opaque: JSON.stringify({ tariffId: tag, courseName, currency, locale: "ru" }),
    Timeout: 1200,
  }, id);
  const paymentId = normalizePaymentId(data.PaymentID);
  if (data.ResponseCode !== 1 || !paymentId) {
    const reason = data.ResponseCode == null ? "missing_response_code" :
      data.ResponseCode !== 1 ? "init_rejected" : "invalid_payment_id";
    throw reportedError("ameria_init_failed", "InitPayment", reason, id, data.ResponseCode);
  }
  await insertAmeriaPurchase({
    id, idPayment: paymentId, tgid: tgId, email: buyerEmail, fi: fullName,
    createdTime: new Date().toISOString(), purchaseSum: sum, currency, lessons,
    pricePerLesson: sum / lessons, courseName, tag, format: "ds", studioSlug: studio,
    tariffLabel: `${lessons} lessons — ${sum} ${currency}`,
  }, reason => reportedError("ameria_order_not_saved", "supabase_insert", reason));
  const query = new URLSearchParams({ id: data.PaymentID.trim(), lang: "ru" });
  return { paymentId, paymentLink: `${base}/Payments/Pay?${query}`, isAmeria: true };
}

function cents(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const match = /^(\d+)(?:\.(\d{1,2})0*)?$/.exec(String(value).trim());
  if (!match) return null;
  const result = Number(match[1] + (match[2] || "").padEnd(2, "0"));
  return Number.isSafeInteger(result) ? result : null;
}

function paymentState(details, purchase) {
  const state = typeof details.PaymentState === "string" ? details.PaymentState.trim().toLowerCase() : "";
  const code = details.ResponseCode;
  const status = details.OrderStatus;
  const reject = (reason, result = "unverified") => {
    reportIssue("GetPaymentDetails", reason, purchase.id, code);
    return result;
  };
  if (state === "payment_declined" || status === 6 || status === "6" || code === "0999") {
    return reject("declined", "declined");
  }
  if (state === "payment_refunded" || status === 4 || status === "4") return reject("refunded", "refunded");
  if (state === "payment_void" || status === 3 || status === "3") return reject("canceled", "canceled");
  if (state === "payment_started" || status === 0 || status === "0" || code === "0-100") return "pending";
  if (state === "payment_approved" || state === "payment_autoauthorized") return "pending";

  // vPOS 3.1: ApprovedAmount is a hold. Only accept a full, non-refunded deposit.
  for (const field of ["ResponseCode", "PaymentState", "OrderStatus", "OrderID", "Currency",
    "Amount", "DepositedAmount", "RefundedAmount"]) {
    const value = details[field];
    if (value == null || (typeof value === "string" && !value.trim())) return reject(`missing_${field}`);
  }
  if (code !== "00") return reject("response_code");
  if ("RespCode" in details && details.RespCode !== code) return reject("conflicting_codes");
  if (state !== "payment_deposited") return reject("payment_state");
  if (status !== 2 && status !== "2") return reject("order_status");
  const orderId = orderIdFor(purchase.id);
  if (details.OrderID !== orderId && details.OrderID !== String(orderId)) return reject("order_id_mismatch");
  if ("PaymentID" in details && normalizePaymentId(details.PaymentID) !== purchase.id_payment) {
    return reject("payment_id_mismatch");
  }
  const currency = CURRENCY[purchase.currency];
  if (!currency || details.Currency !== currency) return reject("currency_mismatch");
  const amount = cents(purchase.sum);
  if (!amount || cents(details.Amount) !== amount) return reject("amount_mismatch");
  if (cents(details.DepositedAmount) !== amount) return reject("deposit_mismatch");
  if (cents(details.RefundedAmount) !== 0) return reject("refund_mismatch");
  return "paid";
}

async function checkAmeriaPayment(rawId) {
  const paymentId = normalizePaymentId(rawId);
  if (!paymentId) return "invalid";
  const purchase = await findAmeriaPurchase(paymentId);
  // Legacy Railway returns are only for orders issued by randomUUID() (v4).
  if (!purchase || purchase.id?.[14] !== "4" || !["Created", "Paid"].includes(purchase.status)) return "not_found";
  if (purchase.processed_at) return purchase.status === "Paid" ? "paid" : "unverified";

  const { data } = await vpos("GetPaymentDetails", { PaymentID: paymentId }, purchase.id);
  const state = paymentState(data, purchase);
  if (state !== "paid") return state;
  return await processAmeriaPurchase(purchase) ? "paid" : "unverified";
}

module.exports = { ameriaCourse, canStartAmeriaPayment, initAmeriaPayment, checkAmeriaPayment, reportIssue };

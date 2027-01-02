const crypto = require("node:crypto");
const { ameriaCourse } = require("./ameria");
const { getSupabaseServerClient, isSupabasePurchasesWriteEnabled } = require("../supabase/server");

const pilot = 53928252;
const checkoutPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-8b01-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const paymentPattern = /^[a-zA-Z0-9_.-]{6,80}$/;

function canStartAmeriaPayment(tgId) {
  return tgId === pilot && process.env.AMERIA_TEST_TG_ID === String(pilot);
}

// One id for the lifetime of a tariff menu, persisted before any checkout.
// UUIDv8 application namespace 8b01 is disjoint from Railway's UUIDv4.
function newCheckoutId() {
  const id = crypto.randomUUID();
  return `${id.slice(0, 14)}8b01${id.slice(18)}`;
}

async function post(operation, input) {
  const key = process.env.AMERIA_BOT_SIGNING_SECRET;
  const origin = new URL(process.env.SIRVARD_PAYMENTS_BASE_URL);
  if (!key || Buffer.byteLength(key) < 32 || origin.protocol !== "https:" ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("ameria_api_config");
  }
  const path = `/api/internal/ameria/${operation}`;
  const body = JSON.stringify(input);
  const time = String(Date.now());
  const nonce = crypto.randomBytes(16).toString("hex");
  const signature = crypto.createHmac("sha256", key)
    .update(`POST\n${path}\n${time}\n${nonce}\n`).update(body).digest("hex");
  const result = await fetch(`${origin.origin}${path}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(35_000),
    headers: {
      "content-type": "application/json", "x-ameria-time": time,
      "x-ameria-nonce": nonce, "x-ameria-signature": signature,
    },
    body,
  });
  if (!result.ok) throw new Error("ameria_api_failed");
  return result.json();
}

async function initAmeriaPayment({ checkoutId, tariff, tag, tgId, email, fullName }) {
  const course = ameriaCourse(tariff.studio);
  if (!canStartAmeriaPayment(tgId) || !checkoutPattern.test(checkoutId) ||
      !["light", "classic", "pullups", "handstand"].includes(course) ||
      !["EUR", "USD"].includes(tariff.currency) || tariff.paymentSystem !== "ameria" ||
      tariff.tag !== `ds_${tariff.currency.toLowerCase()}_${course}_start`) {
    throw new Error("ameria_invalid_order");
  }
  if (!isSupabasePurchasesWriteEnabled() || !getSupabaseServerClient({ logInitError: false })) {
    throw new Error("ameria_recovery_unavailable");
  }
  const { paymentId, paymentLink } = await post("create", {
    checkoutId, course, tariffId: tag, currency: tariff.currency,
    tgId, email: String(email || "").trim().toLowerCase(), fullName,
  });
  const url = new URL(paymentLink);
  if (typeof paymentId !== "string" || !paymentPattern.test(paymentId) ||
      url.protocol !== "https:" || url.username || url.password ||
      !url.pathname.endsWith("/Payments/Pay") || url.searchParams.get("id") !== paymentId) {
    throw new Error("ameria_invalid_link");
  }
  return { paymentId, paymentLink, isAmeria: true };
}

async function checkVercelPayment(paymentId) {
  if (typeof paymentId !== "string" || !paymentPattern.test(paymentId)) return "invalid";
  const { status } = await post("check", { paymentId, tgId: pilot });
  return ["paid", "pending", "declined", "refunded", "canceled", "not_found", "invalid"].includes(status)
    ? status : "unverified";
}

// A Telegram button references one checkout, never a price or a new payment.
// Disabling issuance must not strand payments that were already issued.
async function recheckVercelPayment(tgId, checkoutId) {
  if (tgId !== pilot || !checkoutPattern.test(checkoutId)) return "invalid";
  if (!isSupabasePurchasesWriteEnabled()) return "unverified";
  const client = getSupabaseServerClient({ logInitError: false });
  if (!client) return "unverified";
  const { data, error } = await client.from("purchases").select("id_payment")
    .eq("id", checkoutId).eq("tgid", tgId)
    .eq("source_channel", "telegram_bot").eq("payment_provider", "ameria")
    .abortSignal(AbortSignal.timeout(10000)).maybeSingle();
  if (error) return "unverified";
  if (!data?.id_payment) return "not_found";
  return checkVercelPayment(data.id_payment);
}

// Only resume already bound orders. A restart must never call create/InitPayment.
async function recoverVercelPayments(resume) {
  if (!process.env.SIRVARD_PAYMENTS_BASE_URL || !process.env.AMERIA_BOT_SIGNING_SECRET ||
      !isSupabasePurchasesWriteEnabled()) return;
  const client = getSupabaseServerClient({ logInitError: false });
  if (!client) throw new Error("ameria_recovery_unavailable");
  const { data, error } = await client.from("purchases")
    .select("id,id_payment").eq("source_channel", "telegram_bot").eq("payment_provider", "ameria")
    .eq("tgid", pilot).is("processed_at", null).not("id_payment", "is", null)
    .in("status", ["Created", "Paid"]).abortSignal(AbortSignal.timeout(10000));
  if (error || !Array.isArray(data)) throw new Error("ameria_recovery_failed");
  for (const row of data) {
    if (checkoutPattern.test(row.id) && row.id_payment && paymentPattern.test(row.id_payment)) {
      resume(row.id_payment);
    }
  }
}

module.exports = {
  canStartAmeriaPayment, newCheckoutId, initAmeriaPayment, checkVercelPayment, recheckVercelPayment, recoverVercelPayments,
};

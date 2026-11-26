import Order from "../models/Order.js";
import Product from "../models/Product.js";
import { sendHtmlEmail } from "./email.service.js";
import { env } from "../config/env.js";

/*
 * "How was your tea?" email, once per order, a few days after delivery.
 * Each tea links to its product page, where the review form opens
 * (?review=1) for the logged-in customer. Teas the customer has already
 * reviewed for this order are left out; if all are, nothing is sent.
 *
 * Switch off with REVIEW_REQUESTS=off. REVIEW_REQUEST_DAYS sets the wait
 * (default 4 days after delivery).
 */

const MAX_AGE_DAYS = 14; // don't ask about old deliveries (e.g. right after deploying)
const BATCH = 100;

const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const site = () => (env.FRONTEND_URL || "https://www.ledovalley.com").replace(/\/$/, "");

const requestHtml = (order, teas) => {
  const name = String(order.customerSnapshot?.name || "").split(" ")[0];
  const rows = teas
    .map(({ product, item }) => {
      const variant = product.variants?.find?.((v) => String(v._id) === String(item.variantId));
      const img = variant?.images?.[0]?.url || product.variants?.[0]?.images?.[0]?.url;
      const link = `${site()}/shop/${encodeURIComponent(product.slug)}?review=1#reviews`;
      return `<tr>
        <td style="padding:10px 12px 10px 0;border-bottom:1px solid #eee;width:64px;">${img ? `<img src="${esc(img)}" alt="" width="56" height="56" style="border-radius:8px;object-fit:cover;display:block;">` : ""}</td>
        <td style="padding:10px 0;border-bottom:1px solid #eee;">
          <div style="font-weight:bold;">${esc(product.name)}</div>
          <a href="${esc(link)}" style="color:#14472b;font-size:13px;">★★★★★ Rate this tea</a>
        </td></tr>`;
    })
    .join("");

  return `<!DOCTYPE html><html><body style="font-family:Arial,Helvetica,sans-serif;background:#f5f7f4;padding:32px 12px;margin:0;">
  <div style="background:#fff;padding:28px;border-radius:12px;max-width:560px;margin:0 auto;color:#1d2420;">
    <h2 style="margin:0 0 12px;color:#14472b;">How was your tea${name ? `, ${esc(name)}` : ""}? 🍃</h2>
    <p style="margin:0 0 16px;">Your order ${esc(order.orderNumber)} arrived a few days ago. A quick rating helps other tea lovers choose, and tells us what to keep doing.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px;">${rows}</table>
    <p style="margin:20px 0 0;font-size:13px;color:#555;">It takes less than a minute. Log in with the account you ordered from.</p>
    <p style="font-size:12px;color:#888;margin:20px 0 0;">If something wasn't right with your order, just reply to this email with photos and we'll sort it out.</p>
  </div></body></html>`;
};

export const sendReviewRequests = async (now = new Date()) => {
  if (String(process.env.REVIEW_REQUESTS || "on").toLowerCase() === "off") return { checked: 0, sent: 0 };

  const waitDays = Math.max(1, Number(process.env.REVIEW_REQUEST_DAYS) || 4);
  const deliveredBefore = new Date(now.getTime() - waitDays * 24 * 3600 * 1000);
  const deliveredAfter = new Date(now.getTime() - MAX_AGE_DAYS * 24 * 3600 * 1000);

  const orders = await Order.find({
    status: "DELIVERED",
    "shipping.deliveredAt": { $lte: deliveredBefore, $gte: deliveredAfter },
    reviewRequestSentAt: null,
    "customerSnapshot.email": { $exists: true, $nin: [null, ""] },
  }).limit(BATCH);

  let sent = 0;
  for (const order of orders) {
    try {
      // Claim it first, so two servers or a retry can never email twice.
      const claimed = await Order.updateOne(
        { _id: order._id, reviewRequestSentAt: null },
        { $set: { reviewRequestSentAt: now } }
      );
      if (!claimed.modifiedCount) continue;

      const ids = [...new Set(order.items.map((i) => String(i.productId)))];
      const products = await Product.find({ _id: { $in: ids }, status: "ACTIVE" })
        .select("name slug variants reviews.customerId reviews.orderId")
        .lean();

      const teas = [];
      for (const product of products) {
        const reviewed = (product.reviews || []).some(
          (r) => String(r.customerId) === String(order.customerId) && String(r.orderId) === String(order._id)
        );
        if (reviewed) continue;
        const item = order.items.find((i) => String(i.productId) === String(product._id));
        teas.push({ product, item });
      }
      if (!teas.length) continue;

      await sendHtmlEmail({
        to: order.customerSnapshot.email,
        subject: "How was your Ledo Valley tea? 🍃",
        html: requestHtml(order, teas.slice(0, 6)),
      });
      sent++;
    } catch (error) {
      console.error("REVIEW REQUEST FAILED:", order.orderNumber, error?.message || error);
    }
  }

  if (sent) console.log(`REVIEW REQUESTS: sent ${sent}`);
  return { checked: orders.length, sent };
};

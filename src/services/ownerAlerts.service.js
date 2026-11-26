import Order from "../models/Order.js";
import { sendHtmlEmail } from "./email.service.js";
import { stockOverview } from "./stock.service.js";

/*
 * Emails to the business owner: every paid order, every website inquiry,
 * and a daily summary.
 *
 * Recipients: OWNER_ALERT_EMAILS (comma-separated) in the backend env.
 * Falls back to contact@ledovalley.com. Admin links use ADMIN_URL if set.
 * Alerts never block or fail the customer's request.
 */

const recipients = () => process.env.OWNER_ALERT_EMAILS || "contact@ledovalley.com";
const adminUrl = () => (process.env.ADMIN_URL || "").replace(/\/$/, "");

const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

const shell = (title, inner) => `<!DOCTYPE html><html><body style="font-family:Arial,Helvetica,sans-serif;background:#f5f7f4;padding:24px 12px;margin:0;">
<div style="background:#fff;padding:24px;border-radius:12px;max-width:620px;margin:0 auto;color:#1d2420;">
<h2 style="margin:0 0 16px;color:#14472b;font-size:20px;">${title}</h2>${inner}
<p style="font-size:11px;color:#999;margin:24px 0 0;">Automatic message from the Ledo Valley website.</p></div></body></html>`;

const row = (k, v) =>
  `<tr><td style="padding:4px 12px 4px 0;color:#666;vertical-align:top;white-space:nowrap;">${k}</td><td style="padding:4px 0;">${v}</td></tr>`;

const safeSend = async (label, message) => {
  try {
    await sendHtmlEmail({ to: recipients(), ...message });
  } catch (error) {
    console.error(`${label} FAILED:`, error?.message || error);
  }
};

/* ---------------- New paid order ---------------- */
export const sendNewOrderAlert = async (order) => {
  if (!order) return;
  const a = order.shippingAddress || {};
  const items = (order.items || [])
    .map(
      (i) =>
        `<tr><td style="padding:6px 0;border-bottom:1px solid #eee;">${esc(i.productName)}<br><span style="color:#888;font-size:12px;">${esc(i.variantSku)}</span></td><td style="padding:6px 0;border-bottom:1px solid #eee;text-align:right;">× ${esc(i.quantity)}</td><td style="padding:6px 0 6px 12px;border-bottom:1px solid #eee;text-align:right;">${inr(i.subtotal)}</td></tr>`
    )
    .join("");
  const link = adminUrl() ? `<p style="margin:20px 0 0;"><a href="${adminUrl()}/admin/orders/${order._id}" style="background:#14472b;color:#fff;text-decoration:none;padding:10px 20px;border-radius:999px;display:inline-block;">Open in admin</a></p>` : "";

  const html = shell(
    `New order #${esc(order.orderNumber)} · ${inr(order.grandTotal)}`,
    `<table style="font-size:14px;border-collapse:collapse;">
      ${row("Customer", `${esc(order.customerSnapshot?.name)}<br>${esc(order.customerSnapshot?.phone)} · ${esc(order.customerSnapshot?.email)}`)}
      ${row("Ship to", `${esc([a.city, a.state].filter(Boolean).join(", "))} ${esc(a.pincode)}`)}
      ${row("Payment", `${esc(order.payment?.method || "Online")} · ${esc(order.payment?.status)}`)}
      ${order.coupon?.code ? row("Coupon", esc(order.coupon.code)) : ""}
    </table>
    <table style="width:100%;font-size:14px;border-collapse:collapse;margin-top:16px;">${items}
      <tr><td></td><td style="padding:8px 0;text-align:right;font-weight:bold;">Total</td><td style="padding:8px 0 8px 12px;text-align:right;font-weight:bold;">${inr(order.grandTotal)}</td></tr>
    </table>
    ${order.attentionNote ? `<p style="background:#fff7e6;border:1px solid #f5d38a;padding:10px;border-radius:8px;font-size:13px;margin-top:16px;"><b>Needs attention:</b> ${esc(order.attentionNote)}</p>` : ""}
    ${link}`
  );

  await safeSend("NEW ORDER ALERT", {
    subject: `🛒 New order #${order.orderNumber} – ${inr(order.grandTotal)}`,
    html,
  });
};

/* ---------------- New website inquiry ---------------- */
export const sendNewInquiryAlert = async (inquiry) => {
  if (!inquiry) return;
  const isDistributor = /distributor|wholesale|dealer/i.test(inquiry.subject || "");
  const html = shell(
    `${isDistributor ? "New distributor enquiry" : "New website enquiry"}: ${esc(inquiry.subject)}`,
    `<table style="font-size:14px;border-collapse:collapse;">
      ${row("Name", esc(inquiry.fullName))}
      ${inquiry.companyName ? row("Business", esc(inquiry.companyName)) : ""}
      ${row("Email", `<a href="mailto:${esc(inquiry.email)}">${esc(inquiry.email)}</a>`)}
      ${inquiry.phone ? row("Phone", `<a href="tel:${esc(inquiry.phone)}">${esc(inquiry.phone)}</a>`) : ""}
    </table>
    <p style="white-space:pre-wrap;background:#f7f7f5;padding:12px;border-radius:8px;font-size:14px;margin-top:16px;">${esc(inquiry.message)}</p>
    ${adminUrl() ? `<p><a href="${adminUrl()}/admin/inquiries">Open enquiries in admin</a></p>` : ""}`
  );
  await safeSend("NEW INQUIRY ALERT", {
    subject: `${isDistributor ? "🤝 Distributor enquiry" : "✉️ Website enquiry"} – ${inquiry.fullName}`,
    html,
  });
};

/* ---------------- Daily summary ---------------- */
const PAID = ["SUCCESS"];

/* Start of "today" in India time, as a Date. */
const startOfIndiaDay = (now = new Date()) => {
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  const d = ist.toISOString().slice(0, 10);
  return new Date(`${d}T00:00:00.000+05:30`);
};

/* Yesterday's full day (India time), plus what's waiting right now. */
export const buildDailySummary = async (now = new Date()) => {
  const to = startOfIndiaDay(now);
  const from = new Date(to.getTime() - 24 * 3600 * 1000);

  const [paidToday, toPack, awaitingPickup, returnRequests, refundsPending, attention, stock] = await Promise.all([
    Order.find({ "payment.paidAt": { $gte: from, $lt: to }, "payment.status": { $in: PAID } })
      .select("orderNumber grandTotal items customerSnapshot.name shippingAddress.city")
      .lean(),
    Order.countDocuments({ status: "PAYMENT_SUCCESS" }),
    Order.countDocuments({ status: "READY_TO_SHIP" }),
    Order.countDocuments({ status: "RETURN_REQUESTED" }),
    Order.countDocuments({ status: "CANCELLED", "payment.status": "REFUND_PENDING" }),
    Order.countDocuments({ attentionNote: { $exists: true, $nin: [null, ""] }, createdAt: { $gte: new Date(now - 14 * 86400000) } }),
    stockOverview(now).catch(() => ({ threshold: 10, rows: [] })),
  ]);
  const lowStock = stock.rows.filter((r) => r.low);

  const revenue = paidToday.reduce((s, o) => s + (o.grandTotal || 0), 0);
  const products = {};
  for (const o of paidToday) {
    for (const i of o.items || []) {
      const k = i.variantSku || i.productName;
      products[k] = products[k] || { name: i.productName, sku: i.variantSku, qty: 0, value: 0 };
      products[k].qty += i.quantity || 0;
      products[k].value += i.subtotal || 0;
    }
  }
  const top = Object.values(products).sort((a, b) => b.qty - a.qty).slice(0, 8);

  return { from, paidToday, revenue, top, toPack, awaitingPickup, returnRequests, refundsPending, attention, lowStock, lowStockThreshold: stock.threshold };
};

export const sendDailySummary = async (now = new Date()) => {
  const s = await buildDailySummary(now);
  const day = s.from.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });

  const stat = (label, value, highlight) =>
    `<td style="padding:10px;border:1px solid #eee;border-radius:8px;text-align:center;${highlight ? "background:#fff7e6;" : ""}"><div style="font-size:20px;font-weight:bold;">${value}</div><div style="font-size:12px;color:#666;">${label}</div></td>`;

  const html = shell(
    `Daily summary · ${esc(day)}`,
    `<table style="width:100%;border-collapse:separate;border-spacing:6px;"><tr>
      ${stat("Paid orders yesterday", s.paidToday.length)}
      ${stat("Revenue yesterday", inr(s.revenue))}
    </tr><tr>
      ${stat("To pack", s.toPack, s.toPack > 0)}
      ${stat("Awaiting pickup", s.awaitingPickup)}
    </tr><tr>
      ${stat("Return requests", s.returnRequests, s.returnRequests > 0)}
      ${stat("Refunds to process", s.refundsPending, s.refundsPending > 0)}
    </tr></table>
    ${s.lowStock.length ? `<h3 style="font-size:15px;margin:20px 0 8px;color:#b45309;">Low stock (${s.lowStockThreshold} or fewer)</h3><table style="width:100%;font-size:14px;border-collapse:collapse;">${s.lowStock
      .slice(0, 15)
      .map((r) => `<tr><td style="padding:5px 0;border-bottom:1px solid #eee;">${esc(r.productName)} <span style="color:#888;font-size:12px;">${esc(r.weight)}</span></td><td style="padding:5px 0;border-bottom:1px solid #eee;text-align:right;${r.stock === 0 ? "color:#b42318;font-weight:bold;" : ""}">${r.stock === 0 ? "Sold out" : `${r.stock} left`}</td><td style="padding:5px 0 5px 12px;border-bottom:1px solid #eee;text-align:right;color:#666;font-size:12px;">${r.daysLeft !== null ? `~${r.daysLeft} days` : ""}</td></tr>`)
      .join("")}</table>${s.lowStock.length > 15 ? `<p style="font-size:12px;color:#666;">…and ${s.lowStock.length - 15} more on the Stock page.</p>` : ""}` : ""}
    ${s.attention ? `<p style="background:#fff7e6;border:1px solid #f5d38a;padding:10px;border-radius:8px;font-size:13px;">${s.attention} recent order(s) are marked <b>Needs attention</b> in the admin.</p>` : ""}
    <p style="font-size:12px;color:#666;margin:4px 0 0;">\u201cTo pack\u201d and the other counts are as of now.</p>
    ${s.top.length ? `<h3 style="font-size:15px;margin:20px 0 8px;">Sold yesterday</h3><table style="width:100%;font-size:14px;border-collapse:collapse;">${s.top
      .map((p) => `<tr><td style="padding:5px 0;border-bottom:1px solid #eee;">${esc(p.name)} <span style="color:#888;font-size:12px;">${esc(p.sku)}</span></td><td style="padding:5px 0;border-bottom:1px solid #eee;text-align:right;">× ${p.qty}</td><td style="padding:5px 0 5px 12px;border-bottom:1px solid #eee;text-align:right;">${inr(p.value)}</td></tr>`)
      .join("")}</table>` : `<p style="color:#666;">No paid orders yesterday.</p>`}
    ${adminUrl() ? `<p style="margin-top:20px;"><a href="${adminUrl()}/admin/orders" style="background:#14472b;color:#fff;text-decoration:none;padding:10px 20px;border-radius:999px;display:inline-block;">Open orders</a></p>` : ""}`
  );

  await safeSend("DAILY SUMMARY", {
    subject: `📊 Ledo Valley – ${day}: ${s.paidToday.length} order(s), ${inr(s.revenue)} · ${s.toPack} to pack`,
    html,
  });
};

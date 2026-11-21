import Customer from "../models/Customer.js";
import Order from "../models/Order.js";
import { sendHtmlEmail } from "./email.service.js";
import { env } from "../config/env.js";

/*
 * Abandoned-cart reminder.
 * One friendly email to a logged-in customer whose cart has items and
 * hasn't changed for 24 hours (and isn't older than 7 days), unless they
 * have placed an order since. Any change to the cart resets it, so each
 * cart gets at most one reminder.
 *
 * Only customers with a verified email are emailed. Visitors who aren't
 * logged in keep their cart in the browser, so they can't be reminded.
 */

const WAIT_HOURS = 24;
const MAX_AGE_DAYS = 7;
const BATCH = 50;

const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const site = () => (env.FRONTEND_URL || "https://www.ledovalley.com").replace(/\/$/, "");

const reminderHtml = (customer) => {
  const items = customer.cart
    .filter((i) => i.product)
    .map((i) => {
      const p = i.product;
      const v = p.variants?.find?.((x) => String(x._id) === String(i.variantId));
      const img = v?.images?.[0]?.url || p.images?.[0]?.url || p.variants?.[0]?.images?.[0]?.url;
      const weight = v?.weight ? `${v.weight.value}${v.weight.unit}` : "";
      return `<tr>
        <td style="padding:8px 12px 8px 0;border-bottom:1px solid #eee;width:64px;">${img ? `<img src="${esc(img)}" alt="" width="56" height="56" style="border-radius:8px;object-fit:cover;display:block;">` : ""}</td>
        <td style="padding:8px 0;border-bottom:1px solid #eee;">
          <a href="${site()}/shop/${esc(p.slug)}" style="color:#1d2420;text-decoration:none;font-weight:bold;">${esc(p.name)}</a>
          <div style="color:#888;font-size:12px;">${esc(weight)} · Qty ${esc(i.quantity)}</div>
        </td></tr>`;
    })
    .join("");

  const name = (customer.name || "").split(" ")[0];

  return `<!DOCTYPE html><html><body style="font-family:Arial,Helvetica,sans-serif;background:#f5f7f4;padding:32px 12px;margin:0;">
  <div style="background:#fff;padding:28px;border-radius:12px;max-width:560px;margin:0 auto;color:#1d2420;">
    <h2 style="margin:0 0 12px;color:#14472b;">Your tea is waiting${name ? `, ${esc(name)}` : ""} ☕</h2>
    <p style="margin:0 0 16px;">You left these in your cart at Ledo Valley. They're saved for you whenever you're ready.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px;">${items}</table>
    <p style="margin:24px 0;">
      <a href="${site()}/checkout" style="background:#14472b;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;display:inline-block;font-weight:bold;">Complete your order</a>
    </p>
    <p style="font-size:12px;color:#888;margin:0;">You're receiving this one-time reminder because you added items to your cart at ledovalley.com. Prices and stock are confirmed at checkout.</p>
  </div></body></html>`;
};

export const sendCartReminders = async (now = new Date()) => {
  // Switch off with CART_REMINDERS=off in the backend env.
  if (String(process.env.CART_REMINDERS || "on").toLowerCase() === "off") return { checked: 0, sent: 0 };

  const olderThan = new Date(now.getTime() - WAIT_HOURS * 3600 * 1000);
  const newerThan = new Date(now.getTime() - MAX_AGE_DAYS * 24 * 3600 * 1000);

  const customers = await Customer.find({
    "cart.0": { $exists: true },
    cartUpdatedAt: { $lte: olderThan, $gte: newerThan },
    cartReminderSentAt: null,
    email: { $exists: true, $nin: [null, ""] },
    emailVerified: true,
  })
    .limit(BATCH)
    .populate("cart.product", "name slug images variants status");

  let sent = 0;
  for (const customer of customers) {
    try {
      // Skip if they've placed an order since the cart last changed.
      const ordered = await Order.exists({
        customerId: customer._id,
        createdAt: { $gte: customer.cartUpdatedAt },
      });

      const hasLiveItems = customer.cart.some((i) => i.product && i.product.status === "ACTIVE");

      if (!ordered && hasLiveItems) {
        await sendHtmlEmail({
          to: customer.email,
          subject: "You left something in your cart 🍃",
          html: reminderHtml(customer),
        });
        sent++;
      }

      // Mark as handled either way, so it's never sent twice for this cart.
      await Customer.updateOne(
        { _id: customer._id, cartUpdatedAt: customer.cartUpdatedAt },
        { $set: { cartReminderSentAt: now } }
      );
    } catch (error) {
      console.error("CART REMINDER FAILED:", String(customer._id), error?.message || error);
    }
  }

  if (sent) console.log(`CART REMINDERS: sent ${sent}`);
  return { checked: customers.length, sent };
};

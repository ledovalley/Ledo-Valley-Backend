import crypto from "crypto";
import Customer from "../models/Customer.js";
import Coupon from "../models/Coupon.js";
import Order from "../models/Order.js";
import Settings from "../models/Settings.js";
import { sendHtmlEmail } from "./email.service.js";
import { env } from "../config/env.js";

/*
 * REFER A FRIEND
 *
 *  - Every customer has a code (e.g. RAHUL482). A friend types it at
 *    checkout and gets the friend discount on their FIRST paid order.
 *  - Some days after that order is delivered (and not refunded), the
 *    customer who shared the code gets a one-time reward coupon that only
 *    works on their account. They see it by email, on their account page
 *    and at checkout.
 *  - Both discounts are set in admin → Settings: flat ₹ or a percentage
 *    (with an optional ₹ cap).
 */

const PAID = ["SUCCESS", "REFUND_PENDING", "REFUNDED"];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const last10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);
const addrKey = (a) =>
  `${String(a?.pincode || "").trim()}|${String(a?.addressLine1 || "").toLowerCase().replace(/[^a-z0-9]/g, "")}`;

export const getReferralSettings = async () => {
  const s = await Settings.findOne().select("referral").lean();
  return { ...new Settings().toObject().referral, ...(s?.referral || {}) };
};

/* "₹100 off" / "10% off (up to ₹150)" */
export const describeOffer = (type, value, max) =>
  type === "PERCENT"
    ? `${Number(value)}% off${max ? ` (up to ₹${Number(max)})` : ""}`
    : `₹${Number(value)} off`;

/* The friend's discount on a tea total. */
export const friendDiscount = (settings, itemsTotal) => {
  const total = Number(itemsTotal) || 0;
  let d = settings.friendType === "PERCENT" ? (total * Number(settings.friendValue || 0)) / 100 : Number(settings.friendValue || 0);
  if (settings.friendType === "PERCENT" && settings.friendMaxDiscount) d = Math.min(d, Number(settings.friendMaxDiscount));
  return r2(Math.max(0, Math.min(d, total)));
};

/* The customer's own code, made the first time it's needed. */
export const ensureReferralCode = async (customer) => {
  if (customer.referralCode) return customer.referralCode;
  const base =
    String(customer.name || "TEA")
      .split(/\s+/)[0]
      .toUpperCase()
      .replace(/[^A-Z]/g, "")
      .slice(0, 6) || "TEA";
  for (let i = 0; i < 8; i++) {
    const code = `${base}${crypto.randomInt(100, 1000)}`;
    const taken = (await Customer.exists({ referralCode: code })) || (await Coupon.exists({ code }));
    if (taken) continue;
    const updated = await Customer.findOneAndUpdate(
      { _id: customer._id, $or: [{ referralCode: { $exists: false } }, { referralCode: null }] },
      { $set: { referralCode: code } },
      { new: true }
    ).lean();
    return updated?.referralCode || (await Customer.findById(customer._id).select("referralCode").lean())?.referralCode;
  }
  throw new Error("Couldn't make a referral code. Please try again.");
};

/*
 * Can this customer use this referral code?
 * @returns {Promise<{referrer, discount}|{problem: string}>}
 *   address: the delivery address (checkout); left out for the preview.
 */
export const checkReferralCode = async ({ code, customerId, itemsTotal, address, session = null }) => {
  const settings = await getReferralSettings();
  if (!settings.enabled) return { problem: "Invalid coupon" };

  const referrer = await Customer.findOne({ referralCode: String(code).toUpperCase().trim() })
    .select("name phone addresses")
    .session(session)
    .lean();
  if (!referrer) return { problem: "Invalid coupon" };
  if (!customerId) return { problem: "Please log in to use a friend's code." };
  if (String(referrer._id) === String(customerId)) return { problem: "You can't use your own referral code. Share it with friends instead!" };

  const customer = await Customer.findById(customerId).select("phone").session(session).lean();
  if (customer && last10(customer.phone) && last10(customer.phone) === last10(referrer.phone)) {
    return { problem: "This referral code can't be used on this account." };
  }

  // Cancelled orders don't count: someone who cancelled can still use a friend's code.
  const q = Order.exists({ customerId, "payment.status": { $in: PAID }, status: { $ne: "CANCELLED" } });
  if (session) q.session(session);
  if (await q) return { problem: "Referral codes are for a first order only." };

  if (address && (referrer.addresses || []).some((a) => addrKey(a) === addrKey(address))) {
    return { problem: "Referral codes can't be used for delivery to the referrer's address." };
  }

  if ((Number(itemsTotal) || 0) < Number(settings.minOrderAmount || 0)) {
    return {
      problem: `Your item total needs to be ₹${settings.minOrderAmount} or more for a referral code. Add ₹${Math.ceil(
        Number(settings.minOrderAmount) - (Number(itemsTotal) || 0)
      )} more to use it.`,
    };
  }

  return {
    referrer,
    discount: friendDiscount(settings, itemsTotal),
    type: settings.friendType,
    value: settings.friendValue,
  };
};

/* What a customer sees on their account page. */
export const referralSummary = async (customerId) => {
  const settings = await getReferralSettings();
  if (!settings.enabled) return { enabled: false };

  const customer = await Customer.findById(customerId).select("name referralCode").lean();
  if (!customer) return { enabled: false };
  const code = await ensureReferralCode(customer);

  const now = new Date();
  const [friendsOrdered, rewardsEarned, rewards] = await Promise.all([
    Order.countDocuments({ "referral.referrerId": customerId, "payment.status": { $in: PAID } }),
    Order.countDocuments({ "referral.referrerId": customerId, "referral.rewardIssuedAt": { $ne: null } }),
    Coupon.find({
      kind: "REFERRAL_REWARD",
      forCustomer: customerId,
      status: "ACTIVE",
      expiresAt: { $gt: now },
      $expr: { $lt: ["$usedCount", { $ifNull: ["$usageLimit", 1] }] },
    })
      .select("code type value maxDiscount minOrderAmount expiresAt")
      .sort({ expiresAt: 1 })
      .lean(),
  ]);

  const site = (env.FRONTEND_URL || "https://www.ledovalley.com").replace(/\/$/, "");
  const friendOffer = describeOffer(settings.friendType, settings.friendValue, settings.friendMaxDiscount);
  return {
    enabled: true,
    code,
    friendOffer,
    rewardOffer: describeOffer(settings.rewardType, settings.rewardValue, settings.rewardMaxDiscount),
    minOrderAmount: settings.minOrderAmount,
    rewardDelayDays: settings.rewardDelayDays,
    shareText: `Try Ledo Valley's Assam tea! Use my code ${code} for ${friendOffer} your first order${
      settings.minOrderAmount ? ` (item total ₹${settings.minOrderAmount} or more)` : ""
    }: ${site}/shop`,
    stats: { friendsOrdered, rewardsEarned },
    rewards,
  };
};

/* Unique reward code, e.g. THANKS-7KQ2M9 */
const newRewardCode = async () => {
  for (let i = 0; i < 8; i++) {
    const code = `THANKS-${crypto.randomBytes(4).toString("base64").replace(/[^A-Z0-9]/gi, "").toUpperCase().slice(0, 6)}`;
    if (code.length === 13 && !(await Coupon.exists({ code }))) return code;
  }
  return `THANKS-${Date.now().toString(36).toUpperCase()}`;
};

const rewardEmail = ({ referrer, friendName, coupon, site }) => {
  const offer = describeOffer(coupon.type, coupon.value, coupon.maxDiscount);
  const until = new Date(coupon.expiresAt).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });
  const first = String(referrer.name || "").split(/\s+/)[0];
  return `<!DOCTYPE html><html><body style="font-family:Arial,Helvetica,sans-serif;background:#f5f7f4;padding:32px 12px;margin:0;">
  <div style="background:#fff;padding:28px;border-radius:12px;max-width:560px;margin:0 auto;color:#1d2420;">
    <h2 style="margin:0 0 12px;color:#14472b;">Thank you${first ? `, ${esc(first)}` : ""}! 🍃</h2>
    <p style="margin:0 0 16px;">${friendName ? `${esc(friendName)} enjoyed` : "Your friend enjoyed"} their first Ledo Valley order, thanks to you. Here's your reward:</p>
    <div style="border:2px dashed #14472b;border-radius:12px;padding:18px;text-align:center;margin:0 0 16px;">
      <div style="font-size:22px;font-weight:bold;color:#14472b;">${esc(offer)}</div>
      <div style="font-size:20px;letter-spacing:2px;margin-top:8px;font-family:monospace;">${esc(coupon.code)}</div>
      <div style="font-size:13px;color:#555;margin-top:8px;">Valid until ${esc(until)}${coupon.minOrderAmount ? ` · item total ₹${coupon.minOrderAmount} or more` : ""} · one use · only on your account</div>
    </div>
    <p style="margin:0 0 20px;">It's waiting for you at checkout: just tap <b>Apply</b> next to “Your reward”.</p>
    <p style="margin:0;"><a href="${esc(site)}/shop" style="background:#14472b;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none;display:inline-block;">Shop now</a></p>
    <p style="font-size:12px;color:#888;margin:24px 0 0;">Keep sharing your code ${esc(referrer.referralCode || "")} from your account page to earn more.</p>
  </div></body></html>`;
};

/*
 * Daily: send rewards for referred orders delivered at least rewardDelayDays
 * ago and still paid (not refunded or returned).
 */
export const issueReferralRewards = async () => {
  const settings = await getReferralSettings();
  const cutoff = new Date(Date.now() - Number(settings.rewardDelayDays || 0) * 86400000);
  const site = (env.FRONTEND_URL || "https://www.ledovalley.com").replace(/\/$/, "");

  const due = await Order.find({
    "referral.referrerId": { $ne: null },
    "referral.rewardIssuedAt": null,
    "referral.rewardSkippedReason": null,
    status: "DELIVERED",
    "payment.status": "SUCCESS",
    "shipping.deliveredAt": { $lte: cutoff },
  })
    .select("orderNumber referral customerSnapshot")
    .limit(200);

  let sent = 0;
  for (const order of due) {
    try {
      const referrer = await Customer.findById(order.referral.referrerId).select("name email referralCode").lean();
      if (!referrer) {
        order.referral.rewardSkippedReason = "Referrer's account no longer exists";
        await order.save();
        continue;
      }

      const monthStart = new Date(new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 7) + "-01T00:00:00+05:30");
      const thisMonth = await Order.countDocuments({
        "referral.referrerId": referrer._id,
        "referral.rewardIssuedAt": { $gte: monthStart },
      });
      if (settings.monthlyRewardCap && thisMonth >= settings.monthlyRewardCap) {
        order.referral.rewardSkippedReason = `Monthly limit of ${settings.monthlyRewardCap} rewards reached`;
        await order.save();
        continue;
      }

      const coupon = await Coupon.create({
        code: await newRewardCode(),
        description: `Referral reward: ${order.customerSnapshot?.name || "a friend"}'s order ${order.orderNumber}`,
        kind: "REFERRAL_REWARD",
        forCustomer: referrer._id,
        type: settings.rewardType,
        value: settings.rewardValue,
        maxDiscount: settings.rewardType === "PERCENT" ? settings.rewardMaxDiscount || null : null,
        minOrderAmount: settings.rewardMinOrderAmount || 0,
        usageLimit: 1,
        onePerCustomer: true,
        showAtCheckout: false,
        expiresAt: new Date(Date.now() + Number(settings.rewardValidityDays || 60) * 86400000),
      });

      order.referral.rewardCouponCode = coupon.code;
      order.referral.rewardIssuedAt = new Date();
      await order.save();
      sent++;

      if (referrer.email) {
        await sendHtmlEmail({
          to: referrer.email,
          subject: `Your reward: ${describeOffer(coupon.type, coupon.value, coupon.maxDiscount)} at Ledo Valley`,
          html: rewardEmail({ referrer, friendName: String(order.customerSnapshot?.name || "").split(/\s+/)[0], coupon, site }),
        }).catch((e) => console.error("REFERRAL REWARD EMAIL FAILED:", e?.message || e));
      }
    } catch (error) {
      console.error(`REFERRAL REWARD FAILED for ${order.orderNumber}:`, error?.message || error);
    }
  }
  return { checked: due.length, sent };
};

/* Daily: delete reward coupons 30 days after they expired (unused or used). */
export const cleanupExpiredRewards = async () => {
  const before = new Date(Date.now() - 30 * 86400000);
  const { deletedCount } = await Coupon.deleteMany({ kind: "REFERRAL_REWARD", expiresAt: { $lt: before } });
  return deletedCount || 0;
};

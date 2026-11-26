import Order from "../../models/Order.js";
import Coupon from "../../models/Coupon.js";

const PAID = ["SUCCESS", "REFUND_PENDING", "REFUNDED"];

/*
 * GET /admin/referrals: paid orders placed with a friend's referral code
 * (latest 300), with who referred them and what happened to the reward.
 */
export const listReferrals = async (req, res) => {
  try {
    const orders = await Order.find({ "referral.referrerId": { $ne: null }, "payment.status": { $in: PAID } })
      .sort({ createdAt: -1 })
      .limit(300)
      .select("orderNumber createdAt grandTotal discountAmount status payment.status customerSnapshot.name referral")
      .populate("referral.referrerId", "name email phone")
      .lean();

    const codes = orders.map((o) => o.referral?.rewardCouponCode).filter(Boolean);
    const [coupons, usedIn] = await Promise.all([
      Coupon.find({ code: { $in: codes } }).select("code type value maxDiscount expiresAt usedCount").lean(),
      Order.find({ "coupon.code": { $in: codes }, "payment.status": { $in: PAID } }).select("orderNumber coupon.code").lean(),
    ]);
    const couponBy = Object.fromEntries(coupons.map((c) => [c.code, c]));
    const usedBy = Object.fromEntries(usedIn.map((o) => [o.coupon.code, o.orderNumber]));

    const rows = orders.map((o) => {
      const code = o.referral?.rewardCouponCode;
      const c = code ? couponBy[code] : null;
      let reward;
      if (o.referral?.rewardSkippedReason) reward = { state: "SKIPPED", note: o.referral.rewardSkippedReason };
      else if (!code) reward = { state: "WAITING", note: o.status === "DELIVERED" ? "Sent a few days after delivery" : "Sent after delivery" };
      else if (usedBy[code]) reward = { state: "USED", code, note: `Used on ${usedBy[code]}` };
      else if (c && new Date(c.expiresAt) < new Date()) reward = { state: "EXPIRED", code };
      else reward = { state: "SENT", code, expiresAt: c?.expiresAt || null, type: c?.type, value: c?.value, maxDiscount: c?.maxDiscount };
      return {
        orderId: o._id,
        orderNumber: o.orderNumber,
        date: o.createdAt,
        friend: o.customerSnapshot?.name || "",
        friendDiscount: o.discountAmount || 0,
        total: o.grandTotal,
        status: o.status,
        paymentStatus: o.payment?.status,
        code: o.referral?.code,
        referrer: o.referral?.referrerId
          ? { id: o.referral.referrerId._id, name: o.referral.referrerId.name, email: o.referral.referrerId.email, phone: o.referral.referrerId.phone }
          : null,
        reward,
      };
    });

    res.json({ rows });
  } catch (error) {
    console.error("LIST REFERRALS ERROR:", error);
    res.status(500).json({ message: "Couldn't load referrals." });
  }
};

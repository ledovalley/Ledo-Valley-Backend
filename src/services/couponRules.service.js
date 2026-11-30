import jwt from "jsonwebtoken";
import Order from "../models/Order.js";
import Coupon from "../models/Coupon.js";
import { env } from "../config/env.js";

/*
 * Per-customer coupon rules:
 *   firstOrderOnly  – only for a customer's first paid order
 *   onePerCustomer  – each customer can use the code once
 * Only paid orders count (an abandoned or failed payment doesn't use up
 * a customer's first order or their one use).
 */
const PAID = ["SUCCESS", "REFUND_PENDING", "REFUNDED"];
// A cancelled order doesn't use up a first order or a one-per-customer coupon.
const COUNTS = { "payment.status": { $in: PAID }, status: { $ne: "CANCELLED" } };

export const couponHasCustomerRules = (coupon) =>
  !!(coupon?.firstOrderOnly || coupon?.onePerCustomer || coupon?.forCustomer);

/** @returns {Promise<string|null>} reason the customer can't use it, or null */
export const customerCouponProblem = async (coupon, customerId, session = null) => {
  if (!couponHasCustomerRules(coupon)) return null;
  if (!customerId) return "Please log in to use this coupon.";

  // A reward made for one customer only works on their account.
  if (coupon.forCustomer && String(coupon.forCustomer) !== String(customerId)) {
    return "This code belongs to another account.";
  }

  if (coupon.firstOrderOnly) {
    const q = Order.exists({ customerId, ...COUNTS });
    if (session) q.session(session);
    if (await q) return "This coupon is only for your first order.";
  }

  if (coupon.onePerCustomer) {
    const q = Order.exists({ customerId, "coupon.code": coupon.code, ...COUNTS });
    if (session) q.session(session);
    if (await q) return "You've already used this coupon.";
  }

  return null;
};

/* Customer id from the login token if one was sent; never fails the request. */
export const optionalCustomerId = (req) => {
  try {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) return null;
    const decoded = jwt.verify(header.slice(7).trim(), env.JWT_CUSTOMER_SECRET);
    return decoded?.role === "CUSTOMER" && decoded.sub ? decoded.sub : null;
  } catch {
    return null;
  }
};

/*
 * A paid order with a coupon was cancelled: give the use back, so a coupon
 * with a usage limit (including one-use Refer-a-friend rewards) can be used
 * again. Call only for orders whose payment had succeeded (that's when the
 * use was counted).
 */
export const returnCouponUse = async (order, session = null) => {
  const code = order?.coupon?.code;
  if (!code) return;
  try {
    await Coupon.updateOne(
      { code, usedCount: { $gt: 0 } },
      { $inc: { usedCount: -1 } },
      session ? { session } : {}
    );
  } catch (error) {
    console.error("COUPON USE RETURN FAILED:", order.orderNumber, error?.message || error);
  }
};

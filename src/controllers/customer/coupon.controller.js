import Coupon from "../../models/Coupon.js";
import { customerCouponProblem, optionalCustomerId } from "../../services/couponRules.service.js";
import { checkReferralCode, referralSummary } from "../../services/referral.service.js";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/* Offers shown at checkout. Private codes (showAtCheckout off) are left out. */
export const listActiveCoupons = async (req, res) => {
  const now = new Date();
  const fields = "code description type value minOrderAmount maxDiscount expiresAt firstOrderOnly onePerCustomer";
  const usable = { $or: [{ usageLimit: null }, { $expr: { $lt: ["$usedCount", "$usageLimit"] } }] };

  const customerId = optionalCustomerId(req);
  const [coupons, rewards] = await Promise.all([
    Coupon.find({
      status: "ACTIVE",
      expiresAt: { $gt: now },
      showAtCheckout: { $ne: false },
      forCustomer: null,
      ...usable,
    })
      .select(fields)
      .lean(),
    // The logged-in customer's own rewards, listed first.
    customerId
      ? Coupon.find({ status: "ACTIVE", expiresAt: { $gt: now }, forCustomer: customerId, ...usable })
          .select(fields)
          .sort({ expiresAt: 1 })
          .lean()
      : [],
  ]);

  res.json([...rewards.map((c) => ({ ...c, yours: true })), ...coupons]);
};

/* GET /customer/referral (logged in): the customer's code, offer and rewards. */
export const getMyReferral = async (req, res) => {
  try {
    res.json(await referralSummary(req.customer.id));
  } catch (error) {
    console.error("REFERRAL SUMMARY ERROR:", error);
    res.status(500).json({ message: "Couldn't load your referral details." });
  }
};

export const validateCoupon = async (req, res) => {
  const code = typeof req.body?.code === "string" ? req.body.code.trim().slice(0, 40) : "";
  const orderAmount = Number(req.body?.orderAmount);

  if (!code || !Number.isFinite(orderAmount) || orderAmount <= 0) {
    return res.status(400).json({
      message: "Coupon code and order amount required",
    });
  }

  const coupon = await Coupon.findOne({
    code: code.toUpperCase(),
  });

  if (!coupon) {
    // Maybe a friend's referral code.
    const r = await checkReferralCode({ code, customerId: optionalCustomerId(req), itemsTotal: orderAmount });
    if (r.problem) {
      return res.status(r.problem === "Invalid coupon" ? 404 : 400).json({ message: r.problem });
    }
    return res.json({
      valid: true,
      referral: true,
      discountAmount: r.discount,
      finalAmount: r2(orderAmount - r.discount),
    });
  }

  if (coupon.status !== "ACTIVE") {
    return res.status(400).json({
      message: "Coupon inactive",
    });
  }

  if (coupon.expiresAt < new Date()) {
    return res.status(400).json({
      message: "Coupon expired",
    });
  }

  if (
    coupon.usageLimit !== null &&
    coupon.usedCount >= coupon.usageLimit
  ) {
    return res.status(400).json({
      message: "Coupon usage limit reached",
    });
  }

  if (orderAmount < coupon.minOrderAmount) {
    return res.status(400).json({
      // Item total = the teas, before delivery charges.
      message: `Your item total needs to be ₹${coupon.minOrderAmount} or more for this coupon. Add ₹${Math.ceil(coupon.minOrderAmount - orderAmount)} more to use it.`,
    });
  }

  const ruleProblem = await customerCouponProblem(coupon, optionalCustomerId(req));
  if (ruleProblem) {
    return res.status(400).json({ message: ruleProblem });
  }

  let discountAmount = 0;

  if (coupon.type === "PERCENT") {
    discountAmount =
      (orderAmount * coupon.value) / 100;

    if (coupon.maxDiscount) {
      discountAmount = Math.min(
        discountAmount,
        coupon.maxDiscount
      );
    }
  } else {
    discountAmount = coupon.value;
  }

  // Same rounding and cap as checkout.
  discountAmount = r2(Math.min(discountAmount, orderAmount));
  const finalAmount = r2(orderAmount - discountAmount);

  res.json({
    valid: true,
    discountAmount,
    finalAmount,
  });
};

import Coupon from "../../models/Coupon.js";

/* "2026-12-31" means until the end of 31 Dec in India, not 5:30 AM that morning. */
const endOfDayIst = (v) =>
  /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? new Date(`${v}T23:59:59.999+05:30`) : new Date(v);

export const createCoupon = async (req, res) => {
  try {
    const {
      code,
      description,
      type,
      value,
      minOrderAmount,
      maxDiscount,
      usageLimit,
      expiresAt,
      firstOrderOnly,
      onePerCustomer,
      showAtCheckout,
    } = req.body;

    if (!code || !type || !value || !expiresAt) {
      return res.status(400).json({
        message: "Missing required fields",
      });
    }

    const exists = await Coupon.findOne({
      code: code.toUpperCase(),
    });

    if (exists) {
      return res.status(400).json({
        message: "Coupon code already exists",
      });
    }

    const coupon = await Coupon.create({
      code: code.toUpperCase(),
      description,
      type,
      value,
      minOrderAmount,
      maxDiscount,
      usageLimit,
      expiresAt: endOfDayIst(expiresAt),
      firstOrderOnly: !!firstOrderOnly,
      onePerCustomer: !!onePerCustomer,
      showAtCheckout: showAtCheckout === undefined ? true : !!showAtCheckout,
    });

    res.status(201).json(coupon);
  } catch (error) {
    console.error("Create coupon error:", error);
    res.status(500).json({ message: "Failed to create coupon" });
  }
};

export const updateCoupon = async (req, res) => {
  const { couponId } = req.params;

  const coupon = await Coupon.findById(couponId);

  if (!coupon) {
    return res.status(404).json({ message: "Coupon not found" });
  }

  // Editable fields only; the code itself can't change (past orders use it).
  const b = req.body || {};
  const num = (v) => (v === "" || v === null || v === undefined ? null : Number(v));

  if (b.type !== undefined) {
    if (!["PERCENT", "FLAT"].includes(b.type)) return res.status(400).json({ message: "Invalid discount type" });
    coupon.type = b.type;
  }
  if (b.value !== undefined) {
    const v = num(b.value);
    if (!(v > 0)) return res.status(400).json({ message: "Discount value must be more than 0" });
    if ((b.type || coupon.type) === "PERCENT" && v > 100) {
      return res.status(400).json({ message: "Percentage discount cannot exceed 100" });
    }
    coupon.value = v;
  }
  if (b.minOrderAmount !== undefined) coupon.minOrderAmount = Math.max(0, num(b.minOrderAmount) || 0);
  if (b.maxDiscount !== undefined) coupon.maxDiscount = num(b.maxDiscount);
  if (b.usageLimit !== undefined) {
    const limit = num(b.usageLimit);
    if (limit !== null && limit < (coupon.usedCount || 0)) {
      return res.status(400).json({ message: `Usage limit can't be below the ${coupon.usedCount} times it's already been used` });
    }
    coupon.usageLimit = limit;
  }
  if (b.expiresAt !== undefined) {
    const d = endOfDayIst(b.expiresAt);
    if (Number.isNaN(d.getTime())) return res.status(400).json({ message: "Invalid expiry date" });
    coupon.expiresAt = d;
  }
  if (b.firstOrderOnly !== undefined) coupon.firstOrderOnly = !!b.firstOrderOnly;
  if (b.onePerCustomer !== undefined) coupon.onePerCustomer = !!b.onePerCustomer;
  if (b.showAtCheckout !== undefined) coupon.showAtCheckout = !!b.showAtCheckout;
  if (b.description !== undefined) coupon.description = String(b.description).slice(0, 300);

  await coupon.save();

  res.json(coupon);
};

export const toggleCouponStatus = async (req, res) => {
  const { couponId } = req.params;

  const coupon = await Coupon.findById(couponId);

  if (!coupon) {
    return res.status(404).json({ message: "Coupon not found" });
  }

  coupon.status =
    coupon.status === "ACTIVE" ? "INACTIVE" : "ACTIVE";

  await coupon.save();

  res.json({
    message: "Coupon status updated",
    status: coupon.status,
  });
};

export const deleteCoupon = async (req, res) => {
  const { couponId } = req.params;

  const coupon = await Coupon.findById(couponId);

  if (!coupon) {
    return res.status(404).json({ message: "Coupon not found" });
  }

  await coupon.deleteOne();

  res.json({ message: "Coupon deleted" });
};

export const getAllCoupons = async (req, res) => {
  // Reward codes made automatically for one customer are listed under Referrals.
  const coupons = await Coupon.find({ kind: { $ne: "REFERRAL_REWARD" } }).sort({
    createdAt: -1,
  });

  res.json(coupons);
};

import mongoose from "mongoose";

const couponSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      index: true,
    },

    description: {
      type: String,
      trim: true,
    },

    type: {
      type: String,
      enum: ["PERCENT", "FLAT"],
      required: true,
    },

    value: {
      type: Number,
      required: true,
      min: 0,
    },

    minOrderAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    maxDiscount: {
      type: Number,
      default: null, // Only applies for PERCENT
    },

    usageLimit: {
      type: Number,
      default: null, // null = unlimited
    },

    usedCount: {
      type: Number,
      default: 0,
    },

    expiresAt: {
      type: Date,
      required: true,
    },

    status: {
      type: String,
      enum: ["ACTIVE", "INACTIVE"],
      default: "ACTIVE",
    },

    notApplicableOnCOD: {
      type: Boolean,
      default: false,
    },

    // Only for a customer's first paid order (e.g. a welcome code).
    firstOrderOnly: {
      type: Boolean,
      default: false,
    },

    // Each customer can use it once.
    onePerCustomer: {
      type: Boolean,
      default: false,
    },

    // Listed under "Offers" at checkout. Off = private code (influencer,
    // staff, apology): works when typed in, but isn't shown to anyone.
    showAtCheckout: {
      type: Boolean,
      default: true,
    },

    // STANDARD = made in admin. REFERRAL_REWARD = created automatically for
    // one customer (forCustomer); hidden from the admin list and deleted
    // 30 days after it expires.
    kind: {
      type: String,
      enum: ["STANDARD", "REFERRAL_REWARD"],
      default: "STANDARD",
      index: true,
    },
    forCustomer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
      index: true,
    },
  },
  { timestamps: true }
);

export default mongoose.model("Coupon", couponSchema);

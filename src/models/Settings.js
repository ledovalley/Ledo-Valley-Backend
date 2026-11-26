import mongoose from "mongoose";

const settingsSchema = new mongoose.Schema(
  {
    codCharge: { type: Number, default: 29 },
    freeShippingThreshold: { type: Number, default: 1000 },
    flatShippingCharge: { type: Number, default: 90 },
    gstPercent: { type: Number, default: 5 },
    companyName: { type: String, default: "Ledo Valley" },
    companyEmail: { type: String, default: "hello@ledovalley.com" },
    companyPhone: { type: String, default: "+91 000 000 0000" },
    // A pack with this many units or fewer counts as "low stock" (Stock page, dashboard, 8 AM summary).
    lowStockThreshold: { type: Number, default: 10, min: 0 },

    // Refer a friend. Each discount is a flat ₹ amount or a percentage
    // (with an optional ₹ cap). Off until turned on in admin → Settings.
    referral: {
      enabled: { type: Boolean, default: false },
      // What the friend gets on their first order
      friendType: { type: String, enum: ["FLAT", "PERCENT"], default: "FLAT" },
      friendValue: { type: Number, default: 100, min: 0 },
      friendMaxDiscount: { type: Number, default: null },
      minOrderAmount: { type: Number, default: 499, min: 0 },
      // What the customer who shared the code gets
      rewardType: { type: String, enum: ["FLAT", "PERCENT"], default: "FLAT" },
      rewardValue: { type: Number, default: 100, min: 0 },
      rewardMaxDiscount: { type: Number, default: null },
      rewardMinOrderAmount: { type: Number, default: 0, min: 0 },
      rewardValidityDays: { type: Number, default: 60, min: 1 },
      // Reward is sent this many days after the friend's order is delivered
      // (time for any quality complaint first).
      rewardDelayDays: { type: Number, default: 7, min: 0 },
      // Most rewards one customer can earn in a calendar month
      monthlyRewardCap: { type: Number, default: 5, min: 0 },
    },
  },
  { timestamps: true }
);

export default mongoose.model("Settings", settingsSchema);

import Settings from "../../models/Settings.js";

// @route   GET /api/admin/settings
// @desc    Get global settings (admin)
export const getSettingsAdmin = async (req, res) => {
  try {
    let settings = await Settings.findOne();
    if (!settings) {
      settings = await Settings.create({}); // Creates default settings
    }
    res.json(settings);
  } catch (error) {
    console.error("Get Settings Error:", error);
    res.status(500).json({ message: "Failed to fetch settings" });
  }
};

// @route   PUT /api/admin/settings
// @desc    Update global settings (admin)
/*
 * Only these fields can be changed, each within sensible limits, so a
 * typo can't e.g. set GST to 50% or shipping to a negative amount.
 */
const NUMBER_RULES = {
  flatShippingCharge: { min: 0, max: 1000, label: "Shipping charge" },
  freeShippingThreshold: { min: 0, max: 100000, label: "Free shipping amount" },
  gstPercent: { min: 0, max: 28, label: "GST %" },
  codCharge: { min: 0, max: 500, label: "COD charge" },
  lowStockThreshold: { min: 0, max: 10000, label: "Low stock level" },
};
const TEXT_FIELDS = ["companyName", "companyEmail", "companyPhone"];

const cleanSettings = (body = {}) => {
  const out = {};
  for (const [key, rule] of Object.entries(NUMBER_RULES)) {
    if (body[key] === undefined || body[key] === "") continue;
    const n = Number(body[key]);
    if (!Number.isFinite(n) || n < rule.min || n > rule.max) {
      throw new Error(`${rule.label} must be between ${rule.min} and ${rule.max}.`);
    }
    out[key] = n;
  }
  for (const key of TEXT_FIELDS) {
    if (body[key] === undefined) continue;
    const v = String(body[key]).trim().slice(0, 120);
    if (!v) throw new Error("Company name, email and phone can't be empty.");
    out[key] = v;
  }
  if (out.companyEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.companyEmail)) {
    throw new Error("Support email doesn't look right.");
  }
  if (body.referral && typeof body.referral === "object") out.referral = cleanReferral(body.referral);
  return out;
};

/* Refer a friend settings: each discount is FLAT (₹) or PERCENT, with limits. */
const cleanReferral = (r) => {
  const out = { enabled: !!r.enabled };
  for (const who of ["friend", "reward"]) {
    const type = r[`${who}Type`] === "PERCENT" ? "PERCENT" : "FLAT";
    const value = Number(r[`${who}Value`]);
    const label = who === "friend" ? "Friend's discount" : "Reward";
    if (!Number.isFinite(value) || value <= 0 || (type === "PERCENT" ? value > 90 : value > 5000)) {
      throw new Error(type === "PERCENT" ? `${label} must be between 1% and 90%.` : `${label} must be between ₹1 and ₹5000.`);
    }
    const maxRaw = r[`${who}MaxDiscount`];
    const max = maxRaw === null || maxRaw === undefined || maxRaw === "" ? null : Number(maxRaw);
    if (max !== null && (!Number.isFinite(max) || max <= 0 || max > 5000)) {
      throw new Error(`${label} cap must be between ₹1 and ₹5000, or empty for no cap.`);
    }
    out[`${who}Type`] = type;
    out[`${who}Value`] = value;
    out[`${who}MaxDiscount`] = type === "PERCENT" ? max : null;
  }
  const whole = (key, label, min, max) => {
    const n = Number(r[key]);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
    out[key] = n;
  };
  whole("minOrderAmount", "Minimum order for a friend's code", 0, 100000);
  whole("rewardMinOrderAmount", "Minimum order to use a reward", 0, 100000);
  whole("rewardValidityDays", "Reward validity (days)", 7, 365);
  whole("rewardDelayDays", "Days after delivery before the reward is sent", 0, 30);
  whole("monthlyRewardCap", "Rewards per customer per month", 0, 100);
  if (out.friendType === "FLAT" && out.minOrderAmount && out.friendValue >= out.minOrderAmount) {
    throw new Error("The friend's flat discount must be less than the minimum order.");
  }
  return out;
};

export const updateSettingsAdmin = async (req, res) => {
  try {
    let changes;
    try {
      changes = cleanSettings(req.body);
    } catch (validation) {
      return res.status(400).json({ message: validation.message });
    }

    let settings = await Settings.findOne();
    if (!settings) {
      settings = await Settings.create(changes);
    } else {
      Object.assign(settings, changes);
      await settings.save();
    }
    res.json({ message: "Settings updated successfully", settings });
  } catch (error) {
    console.error("Update Settings Error:", error);
    res.status(500).json({ message: "Failed to update settings" });
  }
};

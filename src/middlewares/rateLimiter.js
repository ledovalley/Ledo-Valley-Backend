import rateLimit, { ipKeyGenerator } from "express-rate-limit";

// SMS codes cost money: 3 per hour for one phone number, and 10 per hour
// from one network (mobile networks in India put many customers behind one IP).
const smsPerPhone = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 3,
  keyGenerator: (req) => `phone|${String(req.body?.phone || "").replace(/\D/g, "").slice(-10)}`,
  message: { message: "Too many codes sent to this number. Please try again after an hour." },
  standardHeaders: true,
  legacyHeaders: false,
});

const smsPerNetwork = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  message: { message: "Too many SMS requests from this network. Please try again after an hour." },
  standardHeaders: true,
  legacyHeaders: false,
});

export const smsOtpLimiter = [smsPerNetwork, smsPerPhone];

/*
 * Emailed codes (sign-up, forgot password, resend code).
 * Counted per email address (5 per 15 minutes), so one person can't flood
 * an inbox, plus a generous cap per network (40 per 15 minutes). Many mobile
 * customers in India share one network address, so a low per-network limit
 * blocked genuine customers during busy times.
 */
const emailOtpPerEmail = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  keyGenerator: (req, res) => {
    const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 100);
    return email ? `email|${email}` : `ip|${ipKeyGenerator(req.ip || "")}`;
  },
  message: { message: "Too many codes sent to this email. Please wait 15 minutes and try again." },
  standardHeaders: true,
  legacyHeaders: false,
});

const emailOtpPerNetwork = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 40,
  message: { message: "Too many requests right now. Please wait a few minutes and try again." },
  standardHeaders: true,
  legacyHeaders: false,
});

export const emailOtpLimiter = [emailOtpPerNetwork, emailOtpPerEmail];

/*
 * Password login: 10 tries per 15 minutes for the same email from the same
 * network. Keyed on email + IP so customers sharing a mobile network's IP
 * don't block each other.
 */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) =>
    `${ipKeyGenerator(req.ip || "")}|${String(req.body?.email || "").toLowerCase().slice(0, 100)}`,
  message: { message: "Too many login attempts. Please wait 15 minutes or reset your password." },
  standardHeaders: true,
  legacyHeaders: false,
});

/* Entering codes: wrong codes are also counted per account (5 max). */
export const codeCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: { message: "Too many attempts. Please wait a few minutes and try again." },
  standardHeaders: true,
  legacyHeaders: false,
});

/*
 * Public forms (contact, newsletter, guest reviews): 10 per hour from one
 * network. Stops one visitor flooding your inbox or email quota, while
 * customers sharing a mobile network's IP aren't blocked in normal use.
 */
export const publicFormLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  message: { message: "Too many submissions. Please try again in an hour." },
  standardHeaders: true,
  legacyHeaders: false,
});

/* Pincode delivery checks (each may ask Shiprocket): 60 per 10 minutes. */
export const deliveryCheckLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 60,
  message: { message: "Too many pincode checks. Please wait a few minutes." },
  standardHeaders: true,
  legacyHeaders: false,
});

/*
 * "Track my order" without logging in: 20 look-ups per 10 minutes per network,
 * and 8 per order number (so nobody can try phone numbers against one order).
 */
const trackPerNetwork = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  message: { message: "Too many look-ups. Please wait a few minutes and try again." },
  standardHeaders: true,
  legacyHeaders: false,
});
const trackPerOrder = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 8,
  keyGenerator: (req) => {
    const n = String(req.body?.orderNumber || "").trim().replace(/^#/, "").toUpperCase().slice(0, 20);
    return n ? `order|${n}` : `ip|${ipKeyGenerator(req.ip || "")}`;
  },
  message: { message: "Too many look-ups for this order. Please wait 10 minutes and try again." },
  standardHeaders: true,
  legacyHeaders: false,
});
export const trackOrderLimiter = [trackPerNetwork, trackPerOrder];

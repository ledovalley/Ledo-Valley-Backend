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

// General rate limiter for email OTP requests
export const emailOtpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // Limit each IP to 5 requests per window
  message: {
    message: "Too many requests from this IP, please try again later",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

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

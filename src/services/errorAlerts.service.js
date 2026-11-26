import { sendHtmlEmail } from "./email.service.js";

/*
 * Emails when the server has errors, so problems are noticed the same day
 * instead of when a customer complains.
 *
 * - Errors are collected and sent as ONE email at most every 15 minutes,
 *   grouped by what failed, with a count. A burst of 500 identical errors
 *   is one line in one email.
 * - At most 8 emails a day; after that, errors are only logged.
 * - Recipients: ERROR_ALERT_EMAILS, else OWNER_ALERT_EMAILS, else
 *   contact@ledovalley.com. Set ERROR_ALERTS=off to disable.
 * - Sending an alert never throws and never affects a customer request.
 */

const FLUSH_AFTER_MS = 15 * 60 * 1000;
const MAX_EMAILS_PER_DAY = 8;
const MAX_LINES = 25;

const recipients = () =>
  process.env.ERROR_ALERT_EMAILS || process.env.OWNER_ALERT_EMAILS || "contact@ledovalley.com";
const enabled = () => String(process.env.ERROR_ALERTS || "on").toLowerCase() !== "off";

const pending = new Map(); // key -> { first, last, count, sample }
let timer = null;
let sentToday = 0;
let day = new Date().toDateString();

const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const istTime = (d) =>
  new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });

/* /api/admin/orders/66f0c2...a1/status -> /api/admin/orders/:id/status, so one bug is one line. */
const routeShape = (url = "") =>
  String(url)
    .split("?")[0]
    .replace(/\/[0-9a-f]{24}(?=\/|$)/gi, "/:id")
    .replace(/\/(?:LV|ORD)\d+[A-Z0-9]*(?=\/|$)/g, "/:order")
    .replace(/\/\d{4,}(?=\/|$)/g, "/:n");

const SECRET_KEYS = /pass|otp|token|secret|hash|salt|card|cvv|authorization|cookie|key$/i;

/* Copy of a request body with passwords, OTPs, tokens etc. hidden, for logs. */
export const redact = (value, depth = 0) => {
  if (value === null || value === undefined) return value;
  if (depth > 4) return "[…]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEYS.test(k) ? "[hidden]" : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "string" && value.length > 300) return `${value.slice(0, 300)}…`;
  return value;
};

const flush = async () => {
  timer = null;
  if (!pending.size) return;

  const today = new Date().toDateString();
  if (today !== day) {
    day = today;
    sentToday = 0;
  }

  const entries = [...pending.values()].sort((a, b) => b.count - a.count);
  pending.clear();

  if (sentToday >= MAX_EMAILS_PER_DAY) {
    console.error(`ERROR ALERTS: daily email limit reached; ${entries.length} error type(s) only logged.`);
    return;
  }
  sentToday += 1;

  const total = entries.reduce((s, e) => s + e.count, 0);
  const lines = entries.slice(0, MAX_LINES).map(
    (e) => `<tr>
<td style="padding:8px 8px 8px 0;border-top:1px solid #eee;vertical-align:top;font-weight:bold;">${e.count}×</td>
<td style="padding:8px 0;border-top:1px solid #eee;">
<div style="font-family:Menlo,Consolas,monospace;font-size:12px;">${esc(e.where)}</div>
<div style="color:#b42318;margin:2px 0;">${esc(e.message)}</div>
<div style="color:#888;font-size:12px;">${istTime(e.first)}${e.count > 1 ? ` – ${istTime(e.last)}` : ""}</div>
</td></tr>`
  );
  const more = entries.length > MAX_LINES ? `<p style="color:#666;">…and ${entries.length - MAX_LINES} more kinds. See the server logs.</p>` : "";

  const html = `<!DOCTYPE html><html><body style="font-family:Arial,Helvetica,sans-serif;background:#f7f5f4;padding:24px 12px;margin:0;">
<div style="background:#fff;padding:24px;border-radius:12px;max-width:640px;margin:0 auto;color:#1d2420;">
<h2 style="margin:0 0 8px;color:#b42318;font-size:20px;">Website server errors</h2>
<p style="margin:0 0 16px;color:#444;">${total} error${total === 1 ? "" : "s"} in the last few minutes. Forward this to your developer if it keeps happening. Customers saw an error message for these requests.</p>
<table style="width:100%;border-collapse:collapse;font-size:14px;">${lines.join("")}</table>${more}
<p style="font-size:11px;color:#999;margin:24px 0 0;">Automatic message from the Ledo Valley backend. At most one email every 15 minutes and ${MAX_EMAILS_PER_DAY} a day.</p>
</div></body></html>`;

  try {
    await sendHtmlEmail({
      to: recipients(),
      subject: `⚠️ Ledo Valley website: ${total} server error${total === 1 ? "" : "s"}`,
      html,
    });
  } catch (error) {
    console.error("ERROR ALERT EMAIL FAILED:", error?.message || error);
  }
};

/**
 * Record a server error for the next alert email.
 * @param {{ where: string, message?: string }} info
 */
export const reportServerError = ({ where, message }) => {
  try {
    if (!enabled()) return;
    const msg = String(message || "Internal Server Error").slice(0, 300);
    const key = `${where}|${msg}`;
    const now = new Date();
    const entry = pending.get(key);
    if (entry) {
      entry.count += 1;
      entry.last = now;
    } else {
      pending.set(key, { where, message: msg, count: 1, first: now, last: now });
    }
    if (!timer) {
      timer = setTimeout(() => flush().catch(() => {}), FLUSH_AFTER_MS);
      timer.unref?.();
    }
  } catch {
    // never let alerting break anything
  }
};

/* Send whatever is queued now (used just before the process exits). */
export const flushErrorAlerts = () => {
  if (timer) clearTimeout(timer);
  return flush().catch(() => {});
};

/*
 * Express middleware: notices every response with status 500+ (most
 * controllers catch their own errors and reply 500 without throwing, so the
 * global error handler never sees them).
 */
export const serverErrorMonitor = (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 500 && body && typeof body === "object") {
      res.locals.errorMessage = body.message || body.error;
    }
    return json(body);
  };

  res.on("finish", () => {
    if (res.statusCode < 500 || req.originalUrl.startsWith("/health")) return;
    reportServerError({
      where: `${req.method} ${routeShape(req.originalUrl)} → ${res.statusCode}`,
      message: res.locals.errorMessage,
    });
  });

  next();
};

/* Process-level problems: a promise nobody handled, or an uncaught crash. */
export const watchProcessErrors = () => {
  process.on("unhandledRejection", (reason) => {
    console.error("UNHANDLED PROMISE REJECTION:", reason);
    reportServerError({
      where: "Background task (unhandled promise)",
      message: reason?.message || String(reason),
    });
  });

  process.on("uncaughtException", (error) => {
    console.error("UNCAUGHT EXCEPTION, server will restart:", error);
    reportServerError({ where: "Server crashed (uncaught exception)", message: error?.message });
    const exit = () => process.exit(1);
    setTimeout(exit, 5000).unref();
    flushErrorAlerts().finally(exit);
  });
};

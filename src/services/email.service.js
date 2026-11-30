import * as brevo from "@getbrevo/brevo";
import fs from "fs";
import path from "path";
import { env } from "../config/env.js";

/* ======================================================
   BREVO CONFIG
====================================================== */

const apiInstance = new brevo.TransactionalEmailsApi();

// The enum might be tricky, it's safer to pass 0 which is the index for apiKey
apiInstance.setApiKey(0, env.BREVO_API_KEY);

/* ======================================================
   LOAD TEMPLATE (SAFE)
====================================================== */
const loadTemplate = (templateName) => {
  try {
    const filePath = path.join(process.cwd(), "emails", templateName);

    if (!fs.existsSync(filePath)) {
      throw new Error(`Template not found: ${templateName}`);
    }

    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    console.error("TEMPLATE LOAD ERROR:", error.message);
    throw error;
  }
};

/* Sender and reply address for every email (see config/env.js). */
const SENDER = { name: env.EMAIL_SENDER_NAME, email: env.EMAIL_SENDER };
const REPLY_TO = { name: env.EMAIL_SENDER_NAME, email: env.EMAIL_REPLY_TO };

/* ======================================================
   GENERIC SEND EMAIL
====================================================== */
const sendEmail = async ({ to, subject, html }) => {
  if (!to) return;

  try {
    await apiInstance.sendTransacEmail({
      subject,
      sender: SENDER,
      replyTo: REPLY_TO,
      to: [{ email: to }],
      htmlContent: html,
    });

  } catch (error) {
    console.error("EMAIL SEND ERROR:", error.response?.body || error.message);
    throw new Error("Email sending failed");
  }
};

/* Send a ready-made HTML email (used for owner alerts, summaries, reminders). */
export const sendHtmlEmail = async ({ to, subject, html }) => {
  const recipients = []
    .concat(to || [])
    .flatMap((t) => String(t).split(","))
    .map((t) => t.trim())
    .filter(Boolean);
  for (const email of recipients) {
    await sendEmail({ to: email, subject, html });
  }
};

/* Public tracking page for an AWB number. */
export const trackingUrlFor = (awb) =>
  awb ? `https://shiprocket.co/tracking/${encodeURIComponent(awb)}` : null;

/* Tracking link for an order: the one staff entered, else Shiprocket's (not for own-courier parcels). */
export const orderTrackingUrl = (shipping) => {
  if (shipping?.trackingUrl) return shipping.trackingUrl;
  if (shipping?.manual) return null;
  return trackingUrlFor(shipping?.awbCode);
};

/* ======================================================
   VERIFY ACCOUNT EMAIL
====================================================== */
export const sendVerificationEmail = async (to, token) => {
  if (!to) return;

  const verifyUrl = `${env.FRONTEND_URL}/verify-email?token=${token}`;
  const template = loadTemplate("verify-email.html");

  const html = template.replace(/{{VERIFY_URL}}/g, verifyUrl);

  await sendEmail({
    to,
    subject: "Verify your email – Ledo Valley",
    html,
  });
};

/* ======================================================
   ORDER CONFIRMATION
====================================================== */
export const sendOrderConfirmationEmail = async (order) => {
  if (!order?.customerSnapshot?.email) return;

  const template = loadTemplate("order-confirmation.html");
  const orderUrl = `${env.FRONTEND_URL.replace(/\/$/, "")}/account/orders`;

  const html = template
    .replace(/{{ORDER_NUMBER}}/g, order.orderNumber)
    .replace(/{{TOTAL}}/g, order.grandTotal.toFixed(2))
    .replace(/{{ORDER_URL}}/g, orderUrl)
    .replace(/{{TRACK_URL}}/g, `${env.FRONTEND_URL.replace(/\/$/, "")}/track-order`);

  await sendEmail({
    to: order.customerSnapshot.email,
    subject: `Order Confirmed – ${order.orderNumber}`,
    html,
  });
};

/* ======================================================
   ORDER SHIPPED
====================================================== */
export const sendOrderShippedEmail = async (order, { updated = false } = {}) => {
  if (!order?.customerSnapshot?.email) return;

  const template = loadTemplate("order-shipped.html");
  const awb = order.shipping?.awbCode;
  const trackUrl = orderTrackingUrl(order.shipping);
  const ordersUrl = `${(env.FRONTEND_URL || "https://www.ledovalley.com").replace(/\/$/, "")}/account/orders/${order._id}`;

  // Sent another way without a tracking number (e.g. delivered by hand): leave the line out.
  const noTracking = order.shipping?.manual && !awb;

  const base = noTracking
    ? template.replace(/<p[^>]*>\s*<strong>Tracking number:<\/strong>\s*{{AWB}}\s*<\/p>\s*/g, "")
    : template;

  const html = base
    .replace(/{{ORDER_NUMBER}}/g, order.orderNumber)
    .replace(/{{AWB}}/g, awb || "Will be shared soon")
    .replace(/{{COURIER}}/g, order.shipping?.courierName || "Our courier partner")
    .replace(/{{TRACK_URL}}/g, trackUrl || ordersUrl)
    .replace(
      /{{TRACK_NOTE}}/g,
      order.shipping?.manual && awb
        ? " To see where it is, enter the tracking number on the courier's website."
        : ""
    )
    .replace(
      /{{TRACK_LABEL}}/g,
      trackUrl
        ? order.shipping?.manual
          ? `Track on ${order.shipping?.courierName || "the courier's site"}`
          : "Track your parcel"
        : "View your order"
    );

  await sendEmail({
    to: order.customerSnapshot.email,
    subject: updated
      ? `Updated delivery details – ${order.orderNumber}`
      : `Order Shipped – ${order.orderNumber}`,
    html,
  });
};

/* ======================================================
   ORDER DELIVERED
====================================================== */
export const sendOrderDeliveredEmail = async (order) => {
  if (!order?.customerSnapshot?.email) return;

  const template = loadTemplate("order-delivered.html");

  const html = template.replace(
    /{{ORDER_NUMBER}}/g,
    order.orderNumber
  );

  await sendEmail({
    to: order.customerSnapshot.email,
    subject: `Order Delivered – ${order.orderNumber}`,
    html,
  });
};

/* ======================================================
   ORDER CANCELLED BY US (with the reason staff gave)
   refunded: true if a refund was started; otherwise paid orders say the
   refund follows, and unpaid ones say nothing was charged.
====================================================== */
const escHtml = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const sendOrderCancelledEmail = async (order, { reason, refunded } = {}) => {
  if (!order?.customerSnapshot?.email) return;

  const amount = `₹${Number(order.grandTotal).toFixed(2)}`;
  const paid = ["REFUNDED", "REFUND_PENDING", "SUCCESS"].includes(order.payment?.status) && order.payment?.method !== "COD";
  const moneyNote = refunded
    ? `Your full refund of <strong>${amount}</strong> has been started. It usually reaches your account within 5–7 working days.`
    : paid
      ? `Your full refund of <strong>${amount}</strong> will be processed within 1–2 working days.`
      : "You haven't been charged for this order.";

  const html = loadTemplate("order-cancelled.html")
    .replace(/{{ORDER_NUMBER}}/g, escHtml(order.orderNumber))
    .replace(/{{REASON}}/g, escHtml(reason || "Cancelled by Ledo Valley"))
    .replace(/{{MONEY_NOTE}}/g, moneyNote)
    .replace(/{{SHOP_URL}}/g, `${env.FRONTEND_URL.replace(/\/$/, "")}/shop`);

  await sendEmail({
    to: order.customerSnapshot.email,
    subject: `Order Cancelled – ${order.orderNumber}`,
    html,
  });
};

/* ======================================================
   REFUND CONFIRMED
====================================================== */
export const sendRefundEmail = async (order, amount) => {
  if (!order?.customerSnapshot?.email) return;

  const template = loadTemplate("refund-confirmed.html");

  const html = template
    .replace(/{{ORDER_NUMBER}}/g, order.orderNumber)
    .replace(/{{AMOUNT}}/g, Number(amount ?? order.returnInfo?.refundAmount ?? order.grandTotal).toFixed(2));

  await sendEmail({
    to: order.customerSnapshot.email,
    subject: `Refund Processed – ${order.orderNumber}`,
    html,
  });
};

/* ======================================================
   BULK NEWSLETTER (one email per subscriber)
   Each email carries a one-click unsubscribe (List-Unsubscribe headers):
   Gmail, Yahoo and Apple Mail show an "Unsubscribe" button next to the
   sender, and Gmail/Yahoo expect it from senders of bulk mail.
   onProgress({ success, failure }) is called every 20 emails.
====================================================== */
export const sendBulkNewsletter = async (
  emailPayloads, // [{ email, html, unsubscribeUrl }]
  subject,
  onProgress
) => {
  let success = 0;
  let failure = 0;

  for (const [i, item] of emailPayloads.entries()) {
    try {
      await apiInstance.sendTransacEmail({
        subject,
        sender: SENDER,
        replyTo: REPLY_TO,
        to: [{ email: item.email }],
        htmlContent: item.html,
        ...(item.unsubscribeUrl
          ? {
              headers: {
                "List-Unsubscribe": `<${item.unsubscribeUrl}>`,
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
              },
            }
          : {}),
      });

      success++;
    } catch (err) {
      console.error("NEWSLETTER SEND ERROR:", err.response?.body || err.message);
      failure++;
    }

    if (onProgress && (i + 1) % 20 === 0) await onProgress({ success, failure });
  }

  return { success, failure };
};

/* ======================================================
   NEWSLETTER VERIFICATION EMAIL
====================================================== */
export const sendNewsletterVerificationEmail = async (to, token) => {
  if (!to) return;

  const verifyUrl = `${env.BASE_URL}/api/customer/newsletter/verify?token=${token}`;

  const template = loadTemplate("newsletter-verify.html");

  const html = template
    .replace(/{{VERIFY_URL}}/g, verifyUrl)
    .replace(/{{YEAR}}/g, new Date().getFullYear());

  await sendEmail({
    to,
    subject: "Confirm your subscription – Ledo Valley",
    html,
  });
};

/* ======================================================
   SEND EMAIL OTP (Auth/Reset)
====================================================== */
export const sendEmailOtp = async (to, otp, purpose = "verification") => {
  if (!to) return;

  const subjectMap = {
    verification: "Verify your email – Ledo Valley",
    reset_password: "Password Reset OTP – Ledo Valley",
  };

  // We could use a template, but for OTP a simple styled HTML is fine
  const html = `
    <div style="font-family: Arial, sans-serif; padding: 20px; max-width: 600px; margin: 0 auto; border: 1px solid #eee; border-radius: 8px;">
      <h2 style="color: #333; text-align: center;">Ledo Valley</h2>
      <p style="font-size: 16px; color: #555;">Here is your One-Time Password (OTP) for ${purpose.replace("_", " ")}:</p>
      <div style="text-align: center; margin: 30px 0;">
        <span style="font-size: 32px; font-weight: bold; background: #f4f4f4; padding: 10px 20px; border-radius: 5px; letter-spacing: 5px;">${otp}</span>
      </div>
      <p style="font-size: 14px; color: #888;">This OTP is valid for 15 minutes. Do not share it with anyone.</p>
    </div>
  `;

  await sendEmail({
    to,
    subject: subjectMap[purpose] || "Your OTP – Ledo Valley",
    html,
  });
};

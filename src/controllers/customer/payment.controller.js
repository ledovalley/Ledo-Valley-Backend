import crypto from "crypto";
import Order from "../../models/Order.js";
import { env } from "../../config/env.js";
import { logEvent } from "../../utils/orderHelpers.js";
import { verifyPayUPayments } from "../../services/payu.service.js";
import {
  markOrderPaid,
  orderNumberFromTxnId,
  reconcileOrder,
} from "../../services/paymentReconciliation.service.js";

/*
 * PayU sends the customer's browser back here after payment.
 * A payment is recorded from PayU's own records (or a valid hash), and is
 * never thrown away because of a stock or email problem.
 */

const frontend = () => env.FRONTEND_URL || "https://www.ledovalley.com";

const payloadOf = (req) =>
  req.body && Object.keys(req.body).length ? req.body : req.query || {};

/* PayU response hash: sha512(SALT|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key) */
const validResponseHash = (p) => {
  if (!p?.hash || !p?.txnid) return false;

  const udf = [p.udf5, p.udf4, p.udf3, p.udf2, p.udf1].map((v) => v || "");
  let str = [
    env.PAYU_SALT,
    p.status || "",
    "", "", "", "", "",
    ...udf,
    p.email || "",
    p.firstname || "",
    p.productinfo || "Ledo Valley Order",
    p.amount || "",
    p.txnid,
    env.PAYU_KEY,
  ].join("|");

  const charges = p.additionalCharges || p.additional_charges;
  if (charges) str = `${charges}|${str}`;

  const expected = crypto.createHash("sha512").update(str).digest("hex");
  return expected === String(p.hash).toLowerCase();
};

const failedRedirect = (res, order, message) =>
  res.redirect(
    `${frontend()}/payment/payment-failed?${order ? `orderId=${order._id}&` : ""}error=${encodeURIComponent(message)}`
  );

const PROCESSING_MESSAGE =
  "Your payment is still being confirmed by your bank. Please don't pay again — your order will update automatically within a few minutes.";

/* ======================================================
   PAYU SUCCESS RETURN
====================================================== */
export const payuSuccess = async (req, res) => {
  const p = payloadOf(req);

  try {
    if (!p.txnid) return failedRedirect(res, null, "Invalid payment response");

    const order = await Order.findOne({ orderNumber: orderNumberFromTxnId(p.txnid) });
    if (!order) return failedRedirect(res, null, "Order not found");

    if (order.payment?.status === "SUCCESS") {
      return res.redirect(`${frontend()}/payment/payment-success`);
    }

    // Fast path: PayU says success and the hash proves it came from PayU.
    if (p.status === "success" && validResponseHash(p)) {
      await markOrderPaid(order._id, {
        txnid: p.txnid,
        mihpayid: p.mihpayid,
        amount: p.amount,
        source: "PayU return",
      });
      return res.redirect(`${frontend()}/payment/payment-success`);
    }

    // Otherwise ask PayU directly rather than guessing.
    const { result } = await reconcileOrder(order, "PayU return (verified)");
    if (result === "paid" || result === "already_paid") {
      return res.redirect(`${frontend()}/payment/payment-success`);
    }
    if (result === "pending") return failedRedirect(res, order, PROCESSING_MESSAGE);

    console.error("PAYU SUCCESS RETURN NOT CONFIRMED:", p.txnid, result);
    return failedRedirect(res, order, "We couldn't confirm this payment. If money was taken, it will be updated automatically or refunded.");
  } catch (error) {
    console.error("PAYU SUCCESS ERROR:", error);
    // Never tell the customer it failed when we simply couldn't check:
    // the reconciliation job will pick it up.
    return failedRedirect(res, null, PROCESSING_MESSAGE);
  }
};

/* ======================================================
   PAYU FAILURE RETURN
====================================================== */
export const payuFailure = async (req, res) => {
  const p = payloadOf(req);

  try {
    console.log("PAYU FAILURE RECEIVED:", { txnid: p.txnid, status: p.status, error: p.error_Message });

    if (!p.txnid) return failedRedirect(res, null, "Payment failed or cancelled");

    const order = await Order.findOne({ orderNumber: orderNumberFromTxnId(p.txnid) });
    if (!order) return failedRedirect(res, null, "Payment failed or cancelled");

    if (order.payment?.status === "SUCCESS") {
      return res.redirect(`${frontend()}/payment/payment-success`);
    }

    // PayU sometimes returns here while UPI/netbanking is still processing.
    let payu = null;
    try {
      payu = (await verifyPayUPayments([p.txnid]))[p.txnid];
    } catch (error) {
      console.error("PAYU VERIFY ON FAILURE ERROR:", error?.message || error);
    }

    if (payu?.status === "success") {
      await markOrderPaid(order._id, {
        txnid: p.txnid,
        mihpayid: payu.mihpayid,
        amount: payu.amount,
        source: "PayU check on failure return",
      });
      return res.redirect(`${frontend()}/payment/payment-success`);
    }

    if (payu?.status === "pending" || String(p.status).toLowerCase() === "pending" || !payu) {
      // Don't mark failed: the background check will settle it.
      order.payment.failureReason = "Awaiting confirmation from PayU";
      await order.save();
      return failedRedirect(res, order, PROCESSING_MESSAGE);
    }

    /* Confirmed failure */
    order.payment.status = "FAILED";
    order.payment.failureReason = p.error_Message || payu?.errorMessage || p.status || "Payment failed";

    logEvent(order, "Payment failed", order.payment.failureReason, "PayU");
    if ((order.payment.retryCount || 0) >= 1) {
      // Stock is only taken when a payment succeeds, so there is nothing to restore.
      order.status = "CANCELLED";
      order.cancelledBy = "SYSTEM";
      logEvent(order, "Order cancelled automatically", "Second payment attempt failed", "System");
    } else {
      order.status = "PAYMENT_FAILED";
    }

    await order.save();

    return failedRedirect(res, order, p.error_Message || "Payment failed or cancelled");
  } catch (error) {
    console.error("PAYU FAILURE HANDLER CRASHED:", error);
    return failedRedirect(res, null, "Payment failed or cancelled");
  }
};

/* ======================================================
   PAYU SERVER-TO-SERVER WEBHOOK
   Set in PayU Dashboard → Developers → Webhooks for
   "Payment success" and "Payment failure":
   https://<your-api-domain>/api/payment/payu-webhook
   The payload is never trusted directly: PayU is asked for the status.
====================================================== */
export const payuWebhook = async (req, res) => {
  const p = payloadOf(req);

  try {
    const txnid = p.txnid || p.merchantTransactionId;
    if (!txnid) return res.status(200).json({ message: "Ignored" });

    const order = await Order.findOne({ orderNumber: orderNumberFromTxnId(txnid) });
    if (!order) return res.status(200).json({ message: "Order not found" });

    if (order.payment?.status !== "SUCCESS") {
      await reconcileOrder(order, "PayU webhook");
    }

    return res.status(200).json({ message: "OK" });
  } catch (error) {
    console.error("PAYU WEBHOOK ERROR:", error);
    // 500 lets PayU retry later.
    return res.status(500).json({ message: "Webhook failed" });
  }
};

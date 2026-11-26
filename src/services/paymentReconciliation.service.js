import Order from "../models/Order.js";
import Product from "../models/Product.js";
import Customer from "../models/Customer.js";
import Coupon from "../models/Coupon.js";
import { verifyPayUPayments } from "./payu.service.js";
import { sendOrderConfirmationEmail } from "./email.service.js";
import { sendNewOrderAlert } from "./ownerAlerts.service.js";
import { noteIfNoCourier } from "./deliveryCoverage.service.js";
import { assignInvoiceNumber } from "./invoiceNumber.service.js";
import { historyPush, logEvent } from "../utils/orderHelpers.js";

/*
 * One place that records a successful PayU payment, used by:
 *   - the browser return from PayU (payment.controller)
 *   - PayU's server-to-server webhook
 *   - the reconciliation job and the admin "Check payment" button
 *
 * It is safe to call more than once: only the first call that flips the
 * payment to SUCCESS reduces stock, uses the coupon and sends the email.
 */

/* Every txnid this order has used: ORD100512A0, ORD100512A1, … (older orders: LV000512A0, …) */
export const orderTxnIds = (order) => {
  const tries = Math.max(0, Number(order?.payment?.retryCount || 0));
  const ids = [];
  for (let i = 0; i <= tries; i++) ids.push(`${order.orderNumber}A${i}`);
  if (order?.payment?.payuTxnId && !ids.includes(order.payment.payuTxnId)) {
    ids.push(order.payment.payuTxnId);
  }
  return ids;
};

export const orderNumberFromTxnId = (txnid = "") => String(txnid).split("A")[0];

/* Was this order cancelled by the system (not by the customer or staff)? */
const wasAutoCancelled = (order) => {
  if (order.status !== "CANCELLED") return false;
  if (order.cancelledBy) return order.cancelledBy === "SYSTEM";
  // Older orders: automatic cancels set a payment failure reason and no admin remark.
  return !!order.payment?.failureReason && !order.cancellationReason;
};

const amountsMatch = (paid, expected) =>
  paid === null || paid === undefined || Math.abs(Number(paid) - Number(expected)) < 0.01;

/**
 * Record a successful payment.
 * @returns {{ changed: boolean, order, note?: string }}
 */
export const markOrderPaid = async (orderId, { txnid, mihpayid, amount, source, by }) => {
  const current = await Order.findById(orderId);
  if (!current) throw new Error("Order not found");

  if (current.payment?.status === "SUCCESS" || current.payment?.status === "REFUNDED") {
    return { changed: false, order: current };
  }

  if (!amountsMatch(amount, current.grandTotal)) {
    const note = `PayU shows a successful payment of ₹${amount} for ${txnid}, but the order total is ₹${current.grandTotal}. Not marked as paid; please check in PayU.`;
    await Order.updateOne(
      { _id: current._id },
      { $set: { attentionNote: note }, $push: historyPush("Payment amount mismatch", note, by || "PayU") }
    );
    console.error("PAYMENT AMOUNT MISMATCH:", current.orderNumber, { amount, expected: current.grandTotal });
    return { changed: false, order: current, note };
  }

  const revive =
    ["PLACED", "PAYMENT_PENDING", "PAYMENT_FAILED"].includes(current.status) ||
    wasAutoCancelled(current);

  const update = {
    "payment.status": revive || current.status !== "CANCELLED" ? "SUCCESS" : "REFUND_PENDING",
    "payment.payuPaymentId": mihpayid || current.payment?.payuPaymentId,
    "payment.payuTxnId": txnid || current.payment?.payuTxnId,
    "payment.paidAt": new Date(),
    "payment.failureReason": null,
  };

  let note = null;

  if (revive) {
    update.status = "PAYMENT_SUCCESS";
    if (current.status === "CANCELLED") {
      update.cancelledBy = null;
      note = `Payment arrived after this order was automatically cancelled (found via ${source}). It has been restored as a paid order.`;
    }
  } else if (current.status === "CANCELLED") {
    // The customer or staff cancelled it, then the payment went through.
    note = `Payment of ₹${current.grandTotal} arrived after this order was cancelled (found via ${source}). Refund it from "Refunds to process".`;
  }

  // Atomic flip: only one caller can move the payment out of PENDING/FAILED.
  const flipped = await Order.findOneAndUpdate(
    { _id: current._id, "payment.status": { $nin: ["SUCCESS", "REFUNDED", "REFUND_PENDING"] } },
    {
      $set: update,
      $push: historyPush(
        update["payment.status"] === "SUCCESS" ? "Payment received" : "Payment received after cancellation",
        `₹${amount ?? current.grandTotal} by PayU${mihpayid ? ` (PayU id ${mihpayid})` : ""}, found via ${source}`,
        by || "PayU"
      ),
    },
    { new: true }
  );

  if (!flipped) {
    return { changed: false, order: await Order.findById(current._id) };
  }

  // A refund-pending order keeps no stock and gets no confirmation email.
  if (flipped.payment.status !== "SUCCESS") {
    if (note) {
      flipped.attentionNote = note;
      logEvent(flipped, "Needs attention", note, "System");
      await flipped.save();
    }
    return { changed: true, order: flipped, note };
  }

  /* Reduce stock. A paid order is never blocked by stock: short items are noted for staff. */
  const shortages = [];
  for (const item of flipped.items) {
    try {
      const product = await Product.findById(item.productId);
      const variant = product?.variants.id(item.variantId);
      if (!variant) {
        shortages.push(`${item.variantSku || item.productName} (product no longer exists)`);
        continue;
      }
      if (variant.stock < item.quantity) {
        shortages.push(`${item.variantSku}: needed ${item.quantity}, had ${variant.stock}`);
      }
      variant.stock = Math.max(0, variant.stock - item.quantity);
      variant.availability =
        variant.stock > 0 && variant.status === "ACTIVE" && product.status === "ACTIVE";
      await product.save();
    } catch (error) {
      shortages.push(`${item.variantSku}: stock update failed`);
      console.error("STOCK UPDATE FAILED:", flipped.orderNumber, error?.message || error);
    }
  }

  if (shortages.length) {
    note = [note, `Paid, but stock was short: ${shortages.join("; ")}.`].filter(Boolean).join(" ");
  }

  try {
    await Customer.findByIdAndUpdate(flipped.customerId, { cart: [] });
  } catch (error) {
    console.error("CART CLEAR FAILED:", flipped.orderNumber, error?.message || error);
  }

  if (flipped.coupon?.code) {
    try {
      await Coupon.findOneAndUpdate({ code: flipped.coupon.code }, { $inc: { usedCount: 1 } });
      if (flipped.referral?.referrerId) {
        await Customer.updateOne(
          { _id: flipped.customerId, referredBy: null },
          { $set: { referredBy: flipped.referral.referrerId } }
        ).catch(() => {});
      }
    } catch (error) {
      console.error("COUPON UPDATE FAILED:", flipped.orderNumber, error?.message || error);
    }
  }

  if (note) {
    flipped.attentionNote = note;
    logEvent(flipped, "Needs attention", note, "System");
    await flipped.save();
  }

  // GST invoice number (LV000813): only paid orders get one, so the series has no gaps.
  try {
    await assignInvoiceNumber(flipped, flipped.payment?.paidAt || new Date());
  } catch (error) {
    console.error("INVOICE NUMBER FAILED:", flipped.orderNumber, error?.message || error);
  }

  if (flipped.customerSnapshot?.email) {
    sendOrderConfirmationEmail(flipped).catch((error) =>
      console.error("CONFIRMATION EMAIL FAILED:", flipped.orderNumber, error?.message || error)
    );
  }

  // In the background: flag pincodes no Shiprocket courier serves (India Post
  // needed), then tell the owner. Never blocks or fails the payment.
  noteIfNoCourier(flipped)
    .catch((error) => console.error("COURIER CHECK FAILED:", flipped.orderNumber, error?.message || error))
    .finally(() => sendNewOrderAlert(flipped).catch(() => {}));

  console.log(`PAYMENT RECORDED: ${flipped.orderNumber} via ${source}`);
  return { changed: true, order: flipped, note };
};

/**
 * Ask PayU about every attempt for this order and record a success if found.
 * @returns {{ result: "paid" | "already_paid" | "pending" | "failed" | "not_found", order, note?, details }}
 */
export const reconcileOrder = async (order, source = "PayU check", by) => {
  const ids = orderTxnIds(order);
  const details = await verifyPayUPayments(ids);

  await Order.updateOne({ _id: order._id }, { $set: { "payment.lastCheckedAt": new Date() } });

  const success = ids.map((id) => [id, details[id]]).find(([, d]) => d?.status === "success");

  if (success) {
    const [txnid, d] = success;
    const outcome = await markOrderPaid(order._id, {
      txnid,
      mihpayid: d.mihpayid,
      amount: d.amount,
      source,
      by,
    });
    return {
      result: outcome.changed ? "paid" : outcome.note ? "mismatch" : "already_paid",
      order: outcome.order,
      note: outcome.note,
      details,
    };
  }

  const statuses = ids.map((id) => details[id]?.status).filter(Boolean);
  const result = statuses.includes("pending")
    ? "pending"
    : statuses.includes("failure")
      ? "failed"
      : "not_found";

  return { result, order, details };
};

/*
 * Background job: re-check recent unpaid orders with PayU so payments that
 * never reached the site's success page still get recorded.
 */
export const reconcileRecentPayments = async ({ days = 4 } = {}) => {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const candidates = await Order.find({
    createdAt: { $gte: since },
    "payment.method": { $ne: "COD" },
    "payment.status": { $in: ["PENDING", "FAILED"] },
    status: { $in: ["PLACED", "PAYMENT_PENDING", "PAYMENT_FAILED", "CANCELLED"] },
  }).limit(200);

  let recorded = 0;
  for (const order of candidates) {
    try {
      const { result } = await reconcileOrder(order, "automatic PayU check");
      if (result === "paid") recorded++;
    } catch (error) {
      console.error("RECONCILE FAILED:", order.orderNumber, error?.message || error);
    }
  }

  if (recorded) console.log(`PAYMENT RECONCILIATION: recorded ${recorded} missed payment(s)`);
  return { checked: candidates.length, recorded };
};

import Order from "../../models/Order.js";
import { sendRefundEmail, sendOrderShippedEmail, sendOrderDeliveredEmail, sendOrderCancelledEmail } from "../../services/email.service.js";
import { refundPayU, refundAccepted, refundMessage } from "../../services/payu.service.js";
import { addCreditNote, ensureInvoiceNumber } from "../../services/invoiceNumber.service.js";
import {
  createShiprocketOrder,
  assignCourier,
  requestPickup,
  cancelShiprocketOrder,
  generateLabels,
  generateManifest,
  listCouriers,
  reassignCourier,
  itemsWeightKg,
  checkServiceability,
} from "../../services/shiprocket.service.js";
import { generateBulkInvoicePDF } from "../../services/invoice.service.js";
import { buildOrderQuery, notify, restoreStock, logEvent, adminLabel, withRtoNote } from "../../utils/orderHelpers.js";
import { reconcileOrder } from "../../services/paymentReconciliation.service.js";
import { computeOrderTax } from "../../utils/gst.js";
import { returnCouponUse } from "../../services/couponRules.service.js";

/* ======================================================
   LIST ALL ORDERS (ADMIN)
====================================================== */
export const listAllOrders = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      search,
      status,
      paymentStatus,
      startDate,
      endDate,
      sort = "newest",
    } = req.query;

    const query = buildOrderQuery({ search, status, paymentStatus, startDate, endDate, attention: req.query.attention });

    /* ================= SORT ================= */

    let sortOption = { createdAt: -1 };

    if (sort === "oldest") sortOption = { createdAt: 1 };
    if (sort === "highValue") sortOption = { grandTotal: -1 };

    /* ================= EXECUTE ================= */

    const skip = (Number(page) - 1) * Number(limit);

    const [orders, total] = await Promise.all([
      Order.find(query)
        .sort(sortOption)
        .skip(skip)
        .limit(Number(limit))
        .select("-history")
        .lean(),

      Order.countDocuments(query),
    ]);

    res.json({
      orders,
      total,
      page: Number(page),
      pages: Math.ceil(total / Number(limit)),
    });

  } catch (error) {
    console.error("LIST ORDERS ERROR:", error);
    res.status(500).json({
      message: "Failed to fetch orders",
    });
  }
};

/* ======================================================
   BULK DOWNLOAD INVOICES (ADMIN)
====================================================== */
export const downloadBulkInvoices = async (req, res) => {
  try {
    const {
      search,
      status,
      paymentStatus,
      startDate,
      endDate,
      sort = "newest",
    } = req.query;

    const query = buildOrderQuery({ search, status, paymentStatus, startDate, endDate, attention: req.query.attention });

    let sortOption = { createdAt: -1 };
    if (sort === "oldest") sortOption = { createdAt: 1 };
    if (sort === "highValue") sortOption = { grandTotal: -1 };

    // Fetch all matching orders (we might want a limit here in the future if this gets too big, but let's fetch all matching for now)
    // To prevent total system crash, let's limit to max 500 invoices per bulk download.
    const orders = await Order.find(query).sort(sortOption).limit(500).lean();
    for (const o of orders) await ensureInvoiceNumber(o);

    if (!orders || orders.length === 0) {
      return res.status(404).json({ message: "No orders found for the given filters." });
    }

    const pdfBuffer = await generateBulkInvoicePDF(orders);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="Bulk-Invoices-${new Date().toISOString().split('T')[0]}.pdf"`
    );

    return res.end(pdfBuffer);
  } catch (error) {
    console.error("BULK INVOICE ERROR:", error);
    res.status(500).json({ message: "Failed to generate bulk invoices" });
  }
};

export const getOrderById = async (req, res) => {
  try {
    const { orderId } = req.params;

    const order = await Order.findById(orderId).lean();

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    res.json(order);
  } catch (error) {
    console.error("GET ORDER ERROR:", error);
    res.status(500).json({
      message: "Failed to fetch order",
    });
  }
};

const ORDER_STATUSES_AFTER_PICKUP = ["PICKUP_SCHEDULED", "PICKED_UP", "SHIPPED", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED"];

/*
 * Create the Shiprocket order, assign a courier and book pickup.
 * Each step is saved as soon as it succeeds and skipped if already done,
 * so if one step fails (e.g. low wallet balance) the admin can simply retry.
 */
/*
 * Expected delivery date shown to the customer, until the courier sends its
 * own: pickup day + Shiprocket's usual days for that pincode. Never fails.
 */
const estimateEtd = async (order, pickupDate) => {
  try {
    if (order.shipping?.etdSource === "courier") return;
    const r = await checkServiceability(order.shippingAddress?.pincode, itemsWeightKg(order.items));
    if (!r?.etaDays) return;
    const start = pickupDate ? new Date(`${pickupDate}T12:00:00+05:30`) : new Date();
    order.shipping.etd = new Date(start.getTime() + r.etaDays * 86400000);
    order.shipping.etdSource = "estimate";
  } catch {
    // no estimate is fine
  }
};

const bookShipment = async (order, by) => {
  if (!order.shipping?.shipmentId) {
    const shipment = await createShiprocketOrder(order);
    order.shipping = {
      ...(order.shipping?.toObject?.() || order.shipping || {}),
      shiprocketOrderId: String(shipment.order_id),
      shipmentId: String(shipment.shipment_id),
      status: "CREATED",
    };
    logEvent(order, "Shiprocket order created", `Shiprocket order ${shipment.order_id}`, by);
    await order.save();
  }

  if (!order.shipping.awbCode) {
    const awbResponse = await assignCourier(order.shipping.shipmentId);
    // Shiprocket returns these under response.data (response.* for an AWB that was already assigned).
    order.shipping.awbCode = awbResponse?.response?.data?.awb_code || awbResponse?.response?.awb_code || null;
    order.shipping.courierName =
      awbResponse?.response?.data?.courier_name || awbResponse?.response?.courier_name || order.shipping.courierName || null;
    if (order.shipping.status === "CREATED") order.shipping.status = "AWB_ASSIGNED";
    logEvent(
      order,
      "Courier assigned",
      [order.shipping.courierName, order.shipping.awbCode && `AWB ${order.shipping.awbCode}`].filter(Boolean).join(", "),
      by
    );
    await order.save();
  }

  if (!ORDER_STATUSES_AFTER_PICKUP.includes(order.shipping.status)) {
    await requestPickup(order.shipping.shipmentId);
    order.shipping.status = "PICKUP_SCHEDULED";
    order.shipping.pickupScheduledAt = new Date();
    logEvent(order, "Pickup booked", order.shipping.courierName || "", by);
    await estimateEtd(order);
  }
};

export const updateOrderStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status, remarks } = req.body;
    const by = await adminLabel(req);

    const order = await Order.findById(orderId);

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    /* ================= VALID TRANSITIONS ================= */

    const allowedTransitions = {
      PLACED: ["READY_TO_SHIP", "CANCELLED"],
      PAYMENT_SUCCESS: ["READY_TO_SHIP", "CANCELLED"],
      READY_TO_SHIP: ["SHIPPED", "CANCELLED"],
      SHIPPED: ["DELIVERED"],
      DELIVERED: [],
      RETURN_REQUESTED: ["RETURN_APPROVED"],
      RETURN_APPROVED: ["REFUNDED"],
    };

    if (
      !allowedTransitions[order.status] ||
      !allowedTransitions[order.status].includes(status)
    ) {
      return res.status(400).json({
        message: `Cannot change status from ${order.status} to ${status}`,
      });
    }

    // Refunds after a return go through completeRefund, which pays the customer back.
    if (status === "REFUNDED") {
      return res.status(400).json({
        message: "Use Complete refund to refund a returned order.",
      });
    }

    let emailToSend = null;

    /* =====================================================
       READY TO SHIP → book Shiprocket shipment + pickup
    ===================================================== */
    if (status === "READY_TO_SHIP") {
      if (order.payment.status !== "SUCCESS" && order.payment.method !== "COD") {
        return res.status(400).json({
          message: "Cannot ship unpaid order (except COD)",
        });
      }

      try {
        await bookShipment(order, by);
      } catch (error) {
        // Whatever succeeded is already saved; the order stays in its current status.
        logEvent(order, "Pickup booking failed", error.message, by);
        await order.save().catch(() => {});
        const noCourier = /servic|no courier|courier not (found|available)/i.test(error.message || "");
        return res.status(502).json({
          message: noCourier
            ? `${error.message}. No Shiprocket courier seems to deliver here: send it by India Post: "Ship this order" → "Another way".`
            : `${error.message}. Fix this in Shiprocket if needed, then click Book pickup again.`,
          noCourier,
        });
      }
    }

    /* =====================================================
       SHIPPED (manual override; the webhook normally does this)
    ===================================================== */
    if (status === "SHIPPED") {
      if (!order.shipping?.shipmentId) {
        return res.status(400).json({
          message: "Shipment not created yet",
        });
      }

      order.shipping.status = "SHIPPED";
      order.shipping.shippedAt = order.shipping.shippedAt || new Date();
      emailToSend = sendOrderShippedEmail;
    }

    /* =====================================================
       DELIVERED (manual override; the webhook normally does this)
    ===================================================== */
    if (status === "DELIVERED") {
      if (!order.shipping) order.shipping = {};

      order.shipping.status = "DELIVERED";
      order.shipping.deliveredAt = new Date();

      if (order.payment?.method === "COD" && order.payment?.status !== "SUCCESS") {
        order.payment.status = "SUCCESS";
        order.payment.paidAt = new Date();
      }

      emailToSend = sendOrderDeliveredEmail;
    }

    /* =====================================================
       CANCEL
       1. Cancel the Shiprocket shipment (if pickup was booked)
       2. Refund if paid — saved immediately so it can never run twice
       3. Put the items back in stock (paid online orders only)
    ===================================================== */
    if (status === "CANCELLED") {
      if (order.shipping?.shiprocketOrderId && order.shipping.status !== "CANCELLED") {
        try {
          await cancelShiprocketOrder(order.shipping.shiprocketOrderId);
        } catch (error) {
          return res.status(502).json({
            message: `${error.message}. Cancel it in your Shiprocket dashboard, then try again.`,
          });
        }
        order.shipping.status = "CANCELLED";
        logEvent(order, "Shiprocket shipment cancelled", "", by);
        await order.save();
      }

      let refunded = false;
      // Stock is only taken when an online payment succeeds (payment.controller),
      // so only paid online orders have stock to give back.
      const stockWasTaken = order.payment.status === "SUCCESS" && order.payment.method !== "COD";

      if (stockWasTaken) {
        const refundResponse = await refundPayU(order);

        if (!refundAccepted(refundResponse)) {
          return res.status(400).json({
            message: `Refund failed, so the order was not cancelled: ${refundMessage(refundResponse)}`,
          });
        }

        order.payment.status = "REFUNDED";
        refunded = true;
        await recordCreditNote(order, order.grandTotal, `Order cancelled${remarks ? `: ${remarks}` : ""}`);
        logEvent(order, "Refund started", `₹${Number(order.grandTotal).toFixed(2)} through PayU`, by);
      }

      order.status = "CANCELLED";
      order.cancelledBy = "ADMIN";
      if (remarks) order.cancellationReason = remarks;
      logEvent(order, "Order cancelled", remarks || "", by);
      await order.save();

      if (stockWasTaken) {
        await restoreStock(order);
        await returnCouponUse(order); // the coupon can be used again
      }

      // One email: cancelled, the reason, and the refund (replaces the separate refund email).
      await notify((o) => sendOrderCancelledEmail(o, { reason: remarks, refunded }), order, "CANCELLED EMAIL");

      return res.json({
        message: refunded ? "Order cancelled and refund started" : "Order cancelled",
        order,
      });
    }

    if (status !== "READY_TO_SHIP") {
      const labels = { SHIPPED: "Marked as shipped", DELIVERED: "Marked as delivered" };
      logEvent(order, labels[status] || `Status changed to ${status.replaceAll("_", " ").toLowerCase()}`, remarks || "", by);
    }
    if (status === "DELIVERED" && order.payment?.method === "COD" && order.payment?.status === "SUCCESS" && order.isModified("payment.status")) {
      logEvent(order, "Cash on delivery collected", `₹${Number(order.grandTotal).toFixed(2)}`, by);
    }
    order.status = status;
    await order.save();

    if (emailToSend) await notify(emailToSend, order, `${status} EMAIL`);

    res.json({
      message: "Order updated",
      order,
    });

  } catch (error) {
    console.error("UPDATE ORDER ERROR:", error);
    res.status(500).json({
      message: error?.message ? `Failed to update order: ${error.message}` : "Failed to update order",
    });
  }
};

/*
 * PATCH /admin/orders/:orderId/ship-manually
 * { courierName, trackingNumber, trackingUrl? }
 *
 * For parcels sent outside Shiprocket, e.g. India Post Speed Post when no
 * Shiprocket courier delivers to the pincode. Marks the order Shipped, saves
 * the courier and tracking number, and emails the customer. If a Shiprocket
 * shipment was already created for it, that is cancelled first so a Shiprocket
 * courier doesn't also come for pickup.
 */
/* GST credit note for a refund of an invoiced order. Never blocks the refund record. */
const recordCreditNote = async (order, amount, reason) => {
  try {
    await addCreditNote(order, amount, reason);
  } catch (error) {
    console.error("CREDIT NOTE FAILED:", order.orderNumber, error?.message || error);
  }
};

const INDIA_POST_URL = "https://www.indiapost.gov.in/";

export const shipOrderManually = async (req, res) => {
  try {
    const courierName = String(req.body.courierName || "").trim().slice(0, 60);
    const trackingNumber = String(req.body.trackingNumber || "").trim().toUpperCase().slice(0, 40);
    let trackingUrl = String(req.body.trackingUrl || "").trim().slice(0, 300);

    if (!courierName) return res.status(400).json({ message: "Enter the courier name." });
    // The tracking number is optional (e.g. delivered by hand or a local transporter).
    if (trackingUrl && !/^https?:\/\//i.test(trackingUrl)) {
      return res.status(400).json({ message: "The tracking link must start with https://" });
    }
    if (!trackingUrl && trackingNumber && /india\s*post|speed\s*post/i.test(courierName)) trackingUrl = INDIA_POST_URL;

    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    const codNotYetShipped = order.status === "PLACED" && order.payment?.method === "COD";
    if (!["PAYMENT_SUCCESS", "READY_TO_SHIP"].includes(order.status) && !codNotYetShipped) {
      return res.status(400).json({ message: `Can't ship an order that is ${order.status.replaceAll("_", " ").toLowerCase()}.` });
    }
    if (order.payment.status !== "SUCCESS" && order.payment.method !== "COD") {
      return res.status(400).json({ message: "Cannot ship unpaid order" });
    }

    const sr = order.shipping || {};
    if (sr.shiprocketOrderId && sr.status !== "CANCELLED") {
      try {
        await cancelShiprocketOrder(sr.shiprocketOrderId);
      } catch (error) {
        return res.status(502).json({
          message: `${error.message}. Cancel Shiprocket order ${sr.shiprocketOrderId} in your Shiprocket dashboard, then try again.`,
        });
      }
    }

    order.shipping = {
      manual: true,
      courierName,
      awbCode: trackingNumber || undefined,
      trackingUrl: trackingUrl || undefined,
      status: "SHIPPED",
      shippedAt: new Date(),
    };
    order.status = "SHIPPED";
    logEvent(
      order,
      `Shipped by ${courierName}`,
      `${trackingNumber ? `Tracking ${trackingNumber}` : "No tracking number"}${sr.shiprocketOrderId && sr.status !== "CANCELLED" ? " (Shiprocket shipment cancelled)" : ""}`,
      await adminLabel(req)
    );
    // The "no Shiprocket courier" note has been dealt with.
    if (order.attentionNote) {
      const rest = order.attentionNote
        .replace(/No Shiprocket courier delivers to pincode \d+\. Send it by India Post[^.]*?(Speed Post number|another way)\./, "")
        .trim();
      order.attentionNote = rest || null;
    }
    await order.save();

    await notify(sendOrderShippedEmail, order, "SHIPPED EMAIL");

    res.json({ message: `Marked as shipped by ${courierName}`, order });
  } catch (error) {
    console.error("SHIP MANUALLY ERROR:", error);
    res.status(500).json({ message: "Couldn't mark the order as shipped." });
  }
};

const PAYMENT_STATUSES = ["PENDING", "SUCCESS", "FAILED", "REFUND_PENDING", "REFUNDED"];

export const updatePaymentStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status } = req.body;

    if (!PAYMENT_STATUSES.includes(status)) {
      return res.status(400).json({ message: "Invalid payment status" });
    }

    const order = await Order.findById(orderId);

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    if (order.payment.method !== "COD") {
      return res.status(400).json({
        message: "Can only manually update payment status for COD orders",
      });
    }

    const before = order.payment.status;
    order.payment.status = status;
    if (status === "SUCCESS") {
      order.payment.paidAt = new Date();
    }
    if (before !== status) {
      logEvent(order, "Payment status changed", `${before} → ${status} (cash on delivery)`, await adminLabel(req));
    }

    await order.save();

    res.json({
      message: "Payment status updated",
      order,
    });
  } catch (error) {
    console.error("UPDATE PAYMENT STATUS ERROR:", error);
    res.status(500).json({
      message: "Failed to update payment status",
    });
  }
};

export const approveReturn = async (req, res) => {
  try {
    const { orderId } = req.params;

    const order = await Order.findById(orderId);

    if (!order || order.status !== "RETURN_REQUESTED") {
      return res.status(400).json({
        message: "Invalid return request",
      });
    }

    if (!order.returnInfo) order.returnInfo = {};
    order.status = "RETURN_APPROVED";
    order.returnInfo.status = "APPROVED";
    order.returnInfo.approvedAt = new Date();
    logEvent(order, "Return approved", "", await adminLabel(req));

    await order.save();

    res.json({
      message: "Return approved",
    });

  } catch (error) {
    console.error("APPROVE RETURN ERROR:", error);
    res.status(500).json({
      message: "Failed to approve return",
    });
  }
};

export const rejectReturn = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { remarks } = req.body || {};

    const order = await Order.findById(orderId);

    if (!order || order.status !== "RETURN_REQUESTED") {
      return res.status(400).json({
        message: "Invalid return request",
      });
    }

    if (!remarks || !String(remarks).trim()) {
      return res.status(400).json({ message: "Please give a reason for rejecting the return" });
    }

    if (!order.returnInfo) order.returnInfo = {};
    order.status = "RETURN_REJECTED";
    order.returnInfo.status = "REJECTED";
    order.returnInfo.rejectedAt = new Date();
    order.returnInfo.rejectionReason = String(remarks).trim();
    logEvent(order, "Return rejected", order.returnInfo.rejectionReason, await adminLabel(req));

    await order.save();

    res.json({ message: "Return rejected" });
  } catch (error) {
    console.error("REJECT RETURN ERROR:", error);
    res.status(500).json({ message: "Failed to reject return" });
  }
};

export const completeRefund = async (req, res) => {
  try {
    const { orderId } = req.params;

    const order = await Order.findById(orderId);

    if (!order || order.status !== "RETURN_APPROVED") {
      return res.status(400).json({
        message: "Refund not allowed",
      });
    }

    const refundResponse = await refundPayU(order);

    if (!refundAccepted(refundResponse)) {
      return res.status(400).json({
        message: `Refund failed: ${refundMessage(refundResponse)}`,
      });
    }

    // Save straight away so a later error can never trigger a second refund.
    if (!order.returnInfo) order.returnInfo = {};
    order.payment.status = "REFUNDED";
    order.status = "REFUNDED";
    order.returnInfo.status = "COMPLETED";
    order.returnInfo.refundedAt = new Date();
    await recordCreditNote(order, order.grandTotal, `Return${order.returnInfo.reason ? `: ${order.returnInfo.reason}` : ""}`);
    logEvent(order, "Refunded (return)", `₹${Number(order.grandTotal).toFixed(2)} through PayU`, await adminLabel(req));
    await order.save();

    await restoreStock(order);
    await notify(sendRefundEmail, order, "REFUND EMAIL");

    res.json({
      message: "Refund completed",
    });

  } catch (error) {
    console.error("REFUND ERROR:", error);
    res.status(500).json({
      message: error?.message ? `Failed to process refund: ${error.message}` : "Failed to process refund",
    });
  }
};

/*
 * PATCH /admin/orders/:orderId/quality-refund  { reason, amount? }
 *
 * Returns are only accepted for quality issues, reported by email and
 * verified by staff. This records the complaint and refunds through PayU in
 * one step: the full amount, or part of it (e.g. one damaged pack of three).
 * Stock is not added back (the goods were faulty).
 */
export const qualityRefund = async (req, res) => {
  try {
    const reason = String(req.body?.reason || "").trim().slice(0, 500);
    if (!reason) return res.status(400).json({ message: "Describe the quality issue." });

    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (!["DELIVERED", "RETURN_REJECTED"].includes(order.status)) {
      return res.status(400).json({ message: "Quality refunds are for delivered orders." });
    }
    if (order.payment?.status !== "SUCCESS") {
      return res.status(400).json({ message: "This order has no payment to refund." });
    }

    const total = Number(order.grandTotal);
    const amount =
      req.body?.amount === undefined || req.body?.amount === null || req.body?.amount === ""
        ? total
        : Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > total + 0.001) {
      return res.status(400).json({ message: `Refund amount must be between ₹1 and ₹${total.toFixed(2)}.` });
    }
    const refundAmount = Math.round(amount * 100) / 100;

    const refundResponse = await refundPayU(order, refundAmount);
    if (!refundAccepted(refundResponse)) {
      return res.status(400).json({ message: `Refund failed: ${refundMessage(refundResponse)}` });
    }

    // Save straight away so a later error can never trigger a second refund.
    const now = new Date();
    if (!order.returnInfo) order.returnInfo = {};
    if (!order.returnInfo.requestedAt) order.returnInfo.requestedAt = now;
    order.returnInfo.reason = `Quality issue: ${reason}`;
    order.returnInfo.status = "COMPLETED";
    order.returnInfo.approvedAt = now;
    order.returnInfo.refundAmount = refundAmount;
    order.returnInfo.refundedAt = now;
    order.payment.status = "REFUNDED";
    order.status = "REFUNDED";
    await recordCreditNote(order, refundAmount, `Quality issue: ${reason}`);
    logEvent(
      order,
      refundAmount < total ? "Part refund (quality issue)" : "Refunded (quality issue)",
      `₹${refundAmount.toFixed(2)} through PayU. ${reason}`,
      await adminLabel(req)
    );
    await order.save();

    await notify(sendRefundEmail, order, "REFUND EMAIL");

    res.json({
      message:
        refundAmount < total
          ? `Refunded ₹${refundAmount.toFixed(2)} of ₹${total.toFixed(2)}`
          : `Refunded ₹${refundAmount.toFixed(2)}`,
      order,
    });
  } catch (error) {
    console.error("QUALITY REFUND ERROR:", error);
    res.status(500).json({
      message: error?.message ? `Failed to refund: ${error.message}` : "Failed to refund",
    });
  }
};

/*
 * Refund an order the customer cancelled themselves.
 * Customer cancellations mark paid orders REFUND_PENDING but don't refund.
 */
export const refundCancelledOrder = async (req, res) => {
  try {
    const { orderId } = req.params;

    const order = await Order.findById(orderId);

    if (!order || order.status !== "CANCELLED" || order.payment?.status !== "REFUND_PENDING") {
      return res.status(400).json({
        message: "This order has no pending refund",
      });
    }

    const refundResponse = await refundPayU(order);

    if (!refundAccepted(refundResponse)) {
      return res.status(400).json({
        message: `Refund failed: ${refundMessage(refundResponse)}`,
      });
    }

    order.payment.status = "REFUNDED";
    await recordCreditNote(order, order.grandTotal, "Cancelled by customer");
    logEvent(order, "Refunded (cancelled by customer)", `₹${Number(order.grandTotal).toFixed(2)} through PayU`, await adminLabel(req));
    await order.save();

    await notify(sendRefundEmail, order, "REFUND EMAIL");

    res.json({ message: "Refund started", order });
  } catch (error) {
    console.error("REFUND CANCELLED ORDER ERROR:", error);
    res.status(500).json({
      message: error?.message ? `Failed to refund: ${error.message}` : "Failed to refund",
    });
  }
};

/*
 * Ask PayU for the real payment status and record it if it succeeded.
 * For orders showing "pending" or "failed" that were actually paid.
 */
export const verifyOrderPayment = async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (order.payment?.method === "COD") {
      return res.status(400).json({ message: "Cash on Delivery orders aren't paid through PayU" });
    }

    const { result, order: updated, note } = await reconcileOrder(order, "admin PayU check", await adminLabel(req));

    const messages = {
      paid: "PayU confirms this order was paid. It has been updated.",
      already_paid: "This order is already recorded as paid.",
      mismatch: note,
      pending: "PayU still shows this payment as pending. Check again in a few minutes.",
      failed: "PayU confirms the payment failed. The customer wasn't charged.",
      not_found: "PayU has no payment for this order. The customer didn't complete payment.",
    };

    res.json({ result, message: messages[result] || result, order: updated });
  } catch (error) {
    console.error("VERIFY PAYMENT ERROR:", error);
    res.status(502).json({
      message: `Couldn't check with PayU: ${error?.message || "unknown error"}`,
    });
  }
};

/*
 * GET /admin/orders/:orderId/credit-notes/:index
 * PDF of one credit note (index 0 = first refund on this order).
 */
export const downloadCreditNote = async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId).lean();
    const note = order?.creditNotes?.[Number(req.params.index)];
    if (!note) return res.status(404).json({ message: "Credit note not found" });

    const { generateCreditNotePDF } = await import("../../services/invoice.service.js");
    const pdf = await generateCreditNotePDF(order, note);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="Credit-Note-${note.number.replaceAll("/", "-")}.pdf"`);
    res.setHeader("Content-Length", pdf.length);
    return res.send(pdf);
  } catch (error) {
    console.error("CREDIT NOTE DOWNLOAD ERROR:", error);
    res.status(500).json({ message: "Couldn't create the credit note PDF." });
  }
};

export const downloadOrderInvoice = async (req, res) => {
  try {
    const { orderId } = req.params;

    const order = await Order.findById(orderId).lean();

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    await ensureInvoiceNumber(order);
    const { generateInvoicePDF } = await import("../../services/invoice.service.js");
    const pdfBuffer = await generateInvoicePDF(order);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="Invoice-${String(order.invoice?.number || order.orderNumber).replaceAll("/", "-")}.pdf"`
    );
    res.setHeader("Content-Length", pdfBuffer.length);

    return res.send(pdfBuffer);
  } catch (error) {
    console.error("ADMIN DOWNLOAD INVOICE ERROR:", error);
    res.status(500).json({
      message: "Failed to generate invoice",
    });
  }
};

/* ======================================================
   STAFF NOTES, "MARK HANDLED", LABELS AND MANIFESTS
====================================================== */

/* POST /admin/orders/:orderId/notes  { text } */
export const addOrderNote = async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim().slice(0, 1000);
    if (!text) return res.status(400).json({ message: "Write a note first." });

    const by = await adminLabel(req);
    const order = await Order.findByIdAndUpdate(
      req.params.orderId,
      { $push: { notes: { text, at: new Date(), by } } },
      { new: true }
    )
      .select("notes")
      .lean();
    if (!order) return res.status(404).json({ message: "Order not found" });

    res.json({ message: "Note added", notes: order.notes });
  } catch (error) {
    console.error("ADD NOTE ERROR:", error);
    res.status(500).json({ message: "Couldn't save the note." });
  }
};

/* DELETE /admin/orders/:orderId/notes/:noteId */
export const deleteOrderNote = async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });
    const note = order.notes?.id(req.params.noteId);
    if (!note) return res.status(404).json({ message: "Note not found" });

    logEvent(order, "Note deleted", note.text, await adminLabel(req));
    note.deleteOne();
    await order.save();

    res.json({ message: "Note deleted", notes: order.notes });
  } catch (error) {
    console.error("DELETE NOTE ERROR:", error);
    res.status(500).json({ message: "Couldn't delete the note." });
  }
};

/*
 * PATCH /admin/orders/:orderId/attention-handled  { comment? }
 * Clears the "Needs attention" note once staff have dealt with it.
 * The old note is kept in the order history.
 */
export const markAttentionHandled = async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });
    if (!order.attentionNote) return res.json({ message: "Nothing to clear", order });

    const comment = String(req.body?.comment || "").trim().slice(0, 300);
    logEvent(
      order,
      "Attention note marked handled",
      `${order.attentionNote}${comment ? ` | ${comment}` : ""}`,
      await adminLabel(req)
    );
    order.attentionNote = null;
    await order.save();

    res.json({ message: "Marked as handled", order });
  } catch (error) {
    console.error("ATTENTION HANDLED ERROR:", error);
    res.status(500).json({ message: "Couldn't update the order." });
  }
};

/* Orders with a live Shiprocket shipment, from a list of ids. */
const shiprocketOrdersFor = async (ids) => {
  const list = (Array.isArray(ids) ? ids : [ids]).map(String).filter((id) => /^[a-f0-9]{24}$/i.test(id)).slice(0, 100);
  if (!list.length) return { ready: [], skipped: [] };
  const orders = await Order.find({ _id: { $in: list } });
  const ready = [];
  const skipped = [];
  for (const o of orders) {
    const s = o.shipping || {};
    if (s.manual || !s.shipmentId || !s.awbCode || s.status === "CANCELLED" || o.status === "CANCELLED") {
      skipped.push(o.orderNumber);
    } else {
      ready.push(o);
    }
  }
  return { ready, skipped };
};

/*
 * POST /admin/orders/labels  { orderIds: [...] }
 * Shiprocket shipping labels (one PDF for all), to stick on the parcels.
 */
export const printLabels = async (req, res) => {
  try {
    const { ready, skipped } = await shiprocketOrdersFor(req.body?.orderIds);
    if (!ready.length) {
      return res.status(400).json({
        message: "None of these orders has a Shiprocket courier assigned yet. Book pickup first.",
        skipped,
      });
    }

    const { url, notCreated } = await generateLabels(ready.map((o) => o.shipping.shipmentId));

    const by = await adminLabel(req);
    await Promise.all(
      ready
        .filter((o) => !notCreated.includes(String(o.shipping.shipmentId)))
        .map((o) => {
          o.shipping.labelPrintedAt = new Date();
          logEvent(o, "Shipping label printed", "", by);
          return o.save().catch(() => {});
        })
    );

    const failed = ready.filter((o) => notCreated.includes(String(o.shipping.shipmentId))).map((o) => o.orderNumber);
    res.json({ url, skipped, failed });
  } catch (error) {
    console.error("PRINT LABELS ERROR:", error?.message || error);
    res.status(502).json({ message: error?.message || "Couldn't get the labels from Shiprocket." });
  }
};

/*
 * POST /admin/orders/manifest  { orderIds: [...] }
 * The pickup manifest the courier signs when collecting the parcels.
 */
export const printManifest = async (req, res) => {
  try {
    const { ready, skipped } = await shiprocketOrdersFor(req.body?.orderIds);
    if (!ready.length) {
      return res.status(400).json({
        message: "None of these orders has a Shiprocket courier assigned yet. Book pickup first.",
        skipped,
      });
    }

    const url = await generateManifest(
      ready.map((o) => o.shipping.shipmentId),
      ready.map((o) => o.shipping.shiprocketOrderId)
    );

    const by = await adminLabel(req);
    await Promise.all(
      ready.map((o) => {
        logEvent(o, "Manifest printed", "", by);
        return o.save().catch(() => {});
      })
    );

    res.json({ url, skipped });
  } catch (error) {
    console.error("PRINT MANIFEST ERROR:", error?.message || error);
    res.status(502).json({ message: error?.message || "Couldn't get the manifest from Shiprocket." });
  }
};

/*
 * PATCH /admin/orders/:orderId/returned-to-us  { refundAmount, restock, note? }
 *
 * The customer didn't accept the parcel and it came back (RTO), or staff
 * got it back some other way. Closes the order as Returned, optionally
 * puts the tea back in stock, and refunds the amount staff choose
 * (0 to the order total) through PayU with a credit note.
 */
export const markReturnedToUs = async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (!["SHIPPED", "READY_TO_SHIP"].includes(order.status)) {
      return res.status(400).json({ message: "Only orders that have been sent can be marked as returned." });
    }

    const prepaid = order.payment?.method !== "COD" && order.payment?.status === "SUCCESS";
    const total = Number(order.grandTotal) || 0;

    let refundAmount = 0;
    if (prepaid) {
      const raw = req.body?.refundAmount;
      refundAmount = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
      if (!Number.isFinite(refundAmount) || refundAmount < 0 || refundAmount > total + 0.001) {
        return res.status(400).json({ message: `Refund must be between ₹0 and ₹${total.toFixed(2)}.` });
      }
      refundAmount = Math.round(refundAmount * 100) / 100;
    }

    // Stock is only taken for online payments, so only those can go back.
    const restock = req.body?.restock !== false && order.payment?.method !== "COD";
    const note = String(req.body?.note || "").trim().slice(0, 300);
    const by = await adminLabel(req);

    if (refundAmount > 0) {
      const refundResponse = await refundPayU(order, refundAmount);
      if (!refundAccepted(refundResponse)) {
        return res.status(400).json({ message: `Refund failed, nothing was changed: ${refundMessage(refundResponse)}` });
      }
      order.payment.status = "REFUNDED";
      await recordCreditNote(order, refundAmount, "Not accepted by the customer (returned to origin)");
      logEvent(
        order,
        refundAmount < total ? "Part refund (returned parcel)" : "Refunded (returned parcel)",
        `₹${refundAmount.toFixed(2)} of ₹${total.toFixed(2)} through PayU`,
        by
      );
    }

    if (order.payment?.method === "COD" && order.payment.status !== "SUCCESS") {
      order.payment.status = "FAILED";
      order.payment.failureReason = "Not accepted on delivery (returned to us)";
    }

    const now = new Date();
    const before = order.rto?.toObject?.() || order.rto || {};
    order.rto = {
      ...before,
      startedAt: before.startedAt || now,
      backAt: before.backAt || now,
      closedAt: now,
      restocked: restock,
      refundAmount,
    };
    order.status = "RETURNED";
    order.attentionNote = withRtoNote(order.attentionNote);
    logEvent(
      order,
      "Returned to us",
      [
        restock ? "Tea put back in stock" : "Not put back in stock",
        prepaid ? (refundAmount > 0 ? `refunded ₹${refundAmount.toFixed(2)}` : "no refund") : "",
        note,
      ]
        .filter(Boolean)
        .join(" · "),
      by
    );
    await order.save();

    if (restock) await restoreStock(order);
    if (refundAmount > 0) await notify((o) => sendRefundEmail(o, refundAmount), order, "REFUND EMAIL");

    res.json({
      message:
        refundAmount > 0
          ? `Marked as returned and ₹${refundAmount.toFixed(2)} refunded`
          : "Marked as returned",
      order,
    });
  } catch (error) {
    console.error("RETURNED TO US ERROR:", error);
    res.status(500).json({ message: error?.message ? `Couldn't update the order: ${error.message}` : "Couldn't update the order" });
  }
};

/*
 * PATCH /admin/orders/:orderId/shipping-address
 * Correct the delivery address or phone (e.g. the customer called about a
 * typo). Only until the pickup is booked or the parcel is sent: after that
 * the courier already has the address. Saved in the order history (old → new).
 * If the state changes between Assam and elsewhere, the GST split
 * (CGST + SGST or IGST) on the invoice is worked out again.
 */
const ADDRESS_FIELDS = ["name", "phone", "addressLine1", "addressLine2", "city", "state", "pincode"];

export const updateShippingAddress = async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    const editable =
      ["PLACED", "PAYMENT_PENDING", "PAYMENT_SUCCESS", "PAYMENT_FAILED"].includes(order.status) &&
      !order.shipping?.shipmentId &&
      !order.shipping?.awbCode &&
      !order.shipping?.manual;
    if (!editable) {
      return res.status(400).json({
        message: "The pickup is already booked (or the parcel sent), so the address can't be changed here. Change it with the courier.",
      });
    }

    const next = {};
    for (const f of ADDRESS_FIELDS) next[f] = String(req.body?.[f] ?? "").trim().slice(0, f === "addressLine1" || f === "addressLine2" ? 200 : 80);
    next.phone = next.phone.replace(/[\s-]/g, "").replace(/^(\+91|91|0)(?=\d{10}$)/, "");

    if (!next.name || !next.addressLine1 || !next.city || !next.state || !next.pincode || !next.phone) {
      return res.status(400).json({ message: "Name, phone, address line 1, city, state and pincode are needed." });
    }
    if (!/^[6-9]\d{9}$/.test(next.phone)) {
      return res.status(400).json({ message: "The phone number should be a 10-digit Indian mobile number." });
    }
    if (!/^[1-9]\d{5}$/.test(next.pincode)) {
      return res.status(400).json({ message: "The pincode should be 6 digits." });
    }

    const before = order.shippingAddress?.toObject ? order.shippingAddress.toObject() : { ...(order.shippingAddress || {}) };
    const changed = ADDRESS_FIELDS.filter((f) => String(before[f] || "") !== next[f]);
    if (!changed.length) return res.json({ message: "Nothing changed", order });

    order.shippingAddress = { ...before, ...next };

    // Assam ↔ another state changes CGST + SGST ↔ IGST.
    if (changed.includes("state") && order.tax?.goodsRate !== undefined) {
      const tax = computeOrderTax({
        itemsTotal: order.itemsTotal,
        discountAmount: order.discountAmount,
        shippingAmount: order.shippingAmount,
        goodsRate: order.tax.goodsRate,
        state: next.state,
      });
      order.tax = tax;
      order.gstAmount = tax.totalGst;
    }

    const LABEL = { name: "Name", phone: "Phone", addressLine1: "Address", addressLine2: "Address line 2", city: "City", state: "State", pincode: "Pincode" };
    logEvent(
      order,
      "Delivery address changed",
      changed.map((f) => `${LABEL[f]}: ${before[f] || "—"} → ${next[f] || "—"}`).join("; ").slice(0, 500),
      await adminLabel(req)
    );
    await order.save();

    res.json({ message: "Delivery address updated", order });
  } catch (error) {
    console.error("UPDATE SHIPPING ADDRESS ERROR:", error);
    res.status(500).json({ message: "Couldn't update the address" });
  }
};

/*
 * PATCH /admin/orders/:orderId/shipping-details
 *   { courierName, trackingNumber?, trackingUrl?, notifyCustomer? }
 *
 * Fix the courier or tracking number of an order sent another way (not
 * Shiprocket), e.g. a typo. Optionally emails the customer the corrected
 * details. The old details are kept in the order history.
 */
export const updateManualShipping = async (req, res) => {
  try {
    const courierName = String(req.body.courierName || "").trim().slice(0, 60);
    const trackingNumber = String(req.body.trackingNumber || "").trim().toUpperCase().slice(0, 40);
    let trackingUrl = String(req.body.trackingUrl || "").trim().slice(0, 300);
    const notifyCustomer = req.body.notifyCustomer !== false;

    if (!courierName) return res.status(400).json({ message: "Enter the courier name." });
    if (trackingUrl && !/^https?:\/\//i.test(trackingUrl)) {
      return res.status(400).json({ message: "The tracking link must start with https://" });
    }
    if (!trackingUrl && trackingNumber && /india\s*post|speed\s*post/i.test(courierName)) trackingUrl = INDIA_POST_URL;

    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });
    if (!order.shipping?.manual) {
      return res.status(400).json({ message: "Only orders sent another way can be edited here. Shiprocket sets its own tracking." });
    }
    if (!["SHIPPED", "DELIVERED"].includes(order.status)) {
      return res.status(400).json({ message: "Only shipped or delivered orders can be edited." });
    }

    const before = {
      courier: order.shipping.courierName || "",
      number: order.shipping.awbCode || "",
      link: order.shipping.trackingUrl || "",
    };
    const after = { courier: courierName, number: trackingNumber, link: trackingUrl };
    if (before.courier === after.courier && before.number === after.number && before.link === after.link) {
      return res.json({ message: "Nothing changed", order });
    }

    order.shipping.courierName = courierName;
    order.shipping.awbCode = trackingNumber || undefined;
    order.shipping.trackingUrl = trackingUrl || undefined;

    const describe = (d) => [d.courier, d.number ? `tracking ${d.number}` : "no tracking number", d.link].filter(Boolean).join(", ");
    const willEmail = notifyCustomer && order.status === "SHIPPED";
    logEvent(
      order,
      "Shipping details corrected",
      `Was: ${describe(before)}. Now: ${describe(after)}.${willEmail ? " Customer emailed." : ""}`,
      await adminLabel(req)
    );
    await order.save();

    // Delivered orders don't need a new tracking email.
    if (willEmail) {
      await notify((o) => sendOrderShippedEmail(o, { updated: true }), order, "UPDATED SHIPPING EMAIL");
    }

    res.json({ message: willEmail ? "Saved, and the customer was emailed" : "Saved", order });
  } catch (error) {
    console.error("UPDATE SHIPPING DETAILS ERROR:", error);
    res.status(500).json({ message: "Couldn't save the shipping details." });
  }
};

/* ======================================================
   MISSED PICKUP: BOOK AGAIN OR CHANGE THE SHIPROCKET COURIER
====================================================== */
const PICKED_UP_STATES = ["PICKED_UP", "SHIPPED", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED"];

/* Today in India time as YYYY-MM-DD, plus `days`. */
const istDate = (days = 0) =>
  new Date(Date.now() + 5.5 * 3600 * 1000 + days * 86400 * 1000).toISOString().slice(0, 10);

/* A pickup date from the admin: today to 7 days ahead, or tomorrow by default. */
const pickupDateFrom = (value) => {
  const v = String(value || "").trim();
  if (!v) return istDate(1);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || v < istDate(0) || v > istDate(7)) {
    throw Object.assign(new Error("Choose a pickup date from today to 7 days ahead."), { status: 400 });
  }
  return v;
};

/* The order, if it's a Shiprocket parcel still waiting to be collected. */
const awaitingShiprocketPickup = async (orderId) => {
  const order = await Order.findById(orderId);
  if (!order) throw Object.assign(new Error("Order not found"), { status: 404 });
  const s = order.shipping || {};
  if (order.status !== "READY_TO_SHIP" || s.manual || !s.shipmentId || s.status === "CANCELLED") {
    throw Object.assign(new Error("This only works for Shiprocket orders waiting for pickup."), { status: 400 });
  }
  if (PICKED_UP_STATES.includes(s.status)) {
    throw Object.assign(new Error("Shiprocket says the courier has already collected this parcel."), { status: 400 });
  }
  return order;
};

const sendError = (res, error, label) => {
  if (error.status) return res.status(error.status).json({ message: error.message });
  console.error(label, error?.message || error);
  return res.status(502).json({ message: error?.message || "Shiprocket didn't respond. Please try again." });
};

/* GET /admin/orders/:orderId/couriers: Shiprocket couriers for this parcel. */
export const getCourierOptions = async (req, res) => {
  try {
    const order = await awaitingShiprocketPickup(req.params.orderId);
    const couriers = await listCouriers(order.shippingAddress?.pincode, itemsWeightKg(order.items));
    const current = String(order.shipping?.courierName || "").toLowerCase();
    res.json({
      current: order.shipping?.courierName || null,
      couriers: couriers.map((c) => ({ ...c, current: !!current && String(c.name).toLowerCase() === current })),
    });
  } catch (error) {
    sendError(res, error, "COURIER OPTIONS ERROR:");
  }
};

/* POST /admin/orders/:orderId/pickup-again  { date? } */
export const bookPickupAgain = async (req, res) => {
  try {
    const order = await awaitingShiprocketPickup(req.params.orderId);
    const date = pickupDateFrom(req.body?.date);
    if (!order.shipping.awbCode) {
      return res.status(400).json({ message: "No courier is assigned yet. Use Change courier." });
    }

    try {
      await requestPickup(order.shipping.shipmentId, { date, strict: true });
    } catch (error) {
      if (/already/i.test(error.message)) {
        return res.status(409).json({
          message:
            "Shiprocket says this pickup is still booked, so it can't be booked again. Couriers usually try again the next working day. If you want a different courier, use Change courier.",
        });
      }
      throw error;
    }

    order.shipping.status = "PICKUP_SCHEDULED";
    order.shipping.pickupScheduledAt = new Date();
    order.shipping.pickupDate = date;
    await estimateEtd(order, date);
    logEvent(order, "Pickup booked again", `${order.shipping.courierName || "Courier"}, for ${date}`, await adminLabel(req));
    await order.save();

    res.json({ message: `Pickup booked again for ${date}`, order });
  } catch (error) {
    sendError(res, error, "PICKUP AGAIN ERROR:");
  }
};

/*
 * POST /admin/orders/:orderId/change-courier  { courierId, courierName, date? }
 * Cancels the current AWB, assigns the chosen Shiprocket courier and books
 * its pickup. The customer gets the new tracking number in the "Shipped"
 * email when the courier collects the parcel.
 */
export const changeCourier = async (req, res) => {
  try {
    const order = await awaitingShiprocketPickup(req.params.orderId);
    const courierId = Number(req.body?.courierId);
    if (!Number.isInteger(courierId) || courierId <= 0) {
      return res.status(400).json({ message: "Choose a courier." });
    }
    const date = pickupDateFrom(req.body?.date);
    const by = await adminLabel(req);

    const before = { courier: order.shipping.courierName || "", awb: order.shipping.awbCode || "" };
    const assigned = await reassignCourier(order.shipping.shipmentId, before.awb, courierId);
    const newAwb = assigned?.response?.data?.awb_code || assigned?.response?.awb_code || null;
    const newCourier =
      assigned?.response?.data?.courier_name ||
      assigned?.response?.courier_name ||
      String(req.body?.courierName || "").slice(0, 60) ||
      null;

    if (before.awb) {
      order.shipping.previousAwbs = [...(order.shipping.previousAwbs || []), before.awb].slice(-10);
    }
    order.shipping.awbCode = newAwb;
    order.shipping.courierName = newCourier;
    order.shipping.status = "AWB_ASSIGNED";
    order.shipping.labelPrintedAt = undefined;
    order.shipping.etdSource = undefined; // new courier: estimate again below
    logEvent(
      order,
      "Courier changed",
      `Was ${before.courier || "unknown"}${before.awb ? ` (AWB ${before.awb})` : ""}. Now ${newCourier || "new courier"}${newAwb ? ` (AWB ${newAwb})` : ""}.`,
      by
    );
    await order.save();

    // New courier assigned: now book its pickup.
    try {
      await requestPickup(order.shipping.shipmentId, { date });
      order.shipping.status = "PICKUP_SCHEDULED";
      order.shipping.pickupScheduledAt = new Date();
      order.shipping.pickupDate = date;
      await estimateEtd(order, date);
      logEvent(order, "Pickup booked", `${newCourier || "New courier"}, for ${date}`, by);
      await order.save();
    } catch (error) {
      logEvent(order, "Pickup booking failed", error.message, by);
      await order.save().catch(() => {});
      return res.status(502).json({
        message: `Courier changed to ${newCourier || "the new courier"}, but booking the pickup failed: ${error.message}. Use Book pickup again.`,
        order,
      });
    }

    res.json({
      message: `Courier changed to ${newCourier || "the new courier"}, pickup booked for ${date}. Print the new label.`,
      order,
    });
  } catch (error) {
    sendError(res, error, "CHANGE COURIER ERROR:");
  }
};

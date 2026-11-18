import Order from "../../models/Order.js";
import { sendRefundEmail, sendOrderShippedEmail, sendOrderDeliveredEmail } from "../../services/email.service.js";
import { refundPayU, refundAccepted, refundMessage } from "../../services/payu.service.js";
import {
  createShiprocketOrder,
  assignCourier,
  requestPickup,
  cancelShiprocketOrder,
} from "../../services/shiprocket.service.js";
import { generateBulkInvoicePDF } from "../../services/invoice.service.js";
import { buildOrderQuery, notify, restoreStock } from "../../utils/orderHelpers.js";
import { reconcileOrder } from "../../services/paymentReconciliation.service.js";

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

    const query = buildOrderQuery({ search, status, paymentStatus, startDate, endDate });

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

    const query = buildOrderQuery({ search, status, paymentStatus, startDate, endDate });

    let sortOption = { createdAt: -1 };
    if (sort === "oldest") sortOption = { createdAt: 1 };
    if (sort === "highValue") sortOption = { grandTotal: -1 };

    // Fetch all matching orders (we might want a limit here in the future if this gets too big, but let's fetch all matching for now)
    // To prevent total system crash, let's limit to max 500 invoices per bulk download.
    const orders = await Order.find(query).sort(sortOption).limit(500).lean();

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
const bookShipment = async (order) => {
  if (!order.shipping?.shipmentId) {
    const shipment = await createShiprocketOrder(order);
    order.shipping = {
      ...(order.shipping?.toObject?.() || order.shipping || {}),
      shiprocketOrderId: String(shipment.order_id),
      shipmentId: String(shipment.shipment_id),
      status: "CREATED",
    };
    await order.save();
  }

  if (!order.shipping.awbCode) {
    const awbResponse = await assignCourier(order.shipping.shipmentId);
    order.shipping.awbCode = awbResponse?.response?.awb_code || null;
    order.shipping.courierName =
      awbResponse?.response?.courier_name || order.shipping.courierName || null;
    if (order.shipping.status === "CREATED") order.shipping.status = "AWB_ASSIGNED";
    await order.save();
  }

  if (!ORDER_STATUSES_AFTER_PICKUP.includes(order.shipping.status)) {
    await requestPickup(order.shipping.shipmentId);
    order.shipping.status = "PICKUP_SCHEDULED";
    order.shipping.pickupScheduledAt = new Date();
  }
};

export const updateOrderStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status, remarks } = req.body;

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
        await bookShipment(order);
      } catch (error) {
        // Whatever succeeded is already saved; the order stays in its current status.
        return res.status(502).json({
          message: `${error.message}. Fix this in Shiprocket if needed, then click Book pickup again.`,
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
      }

      order.status = "CANCELLED";
      order.cancelledBy = "ADMIN";
      if (remarks) order.cancellationReason = remarks;
      await order.save();

      if (stockWasTaken) await restoreStock(order);

      if (refunded) await notify(sendRefundEmail, order, "REFUND EMAIL");

      return res.json({
        message: refunded ? "Order cancelled and refund started" : "Order cancelled",
        order,
      });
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

    order.payment.status = status;
    if (status === "SUCCESS") {
      order.payment.paidAt = new Date();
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

    const { result, order: updated, note } = await reconcileOrder(order, "admin PayU check");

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

export const downloadOrderInvoice = async (req, res) => {
  try {
    const { orderId } = req.params;

    const order = await Order.findById(orderId).lean();

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
      });
    }

    const { generateInvoicePDF } = await import("../../services/invoice.service.js");
    const pdfBuffer = await generateInvoicePDF(order);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="Invoice-${order.orderNumber}.pdf"`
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

import mongoose from "mongoose";
import crypto from "crypto";
import Order from "../../models/Order.js";
import Product from "../../models/Product.js";
import { env } from "../../config/env.js";
import { generateInvoicePDF } from "../../services/invoice.service.js";
import { ensureInvoiceNumber } from "../../services/invoiceNumber.service.js";
import { reconcileOrder } from "../../services/paymentReconciliation.service.js";
import { CUSTOMER_HIDDEN_FIELDS, logEvent, notify } from "../../utils/orderHelpers.js";
import { refundPayU, refundAccepted, refundMessage } from "../../services/payu.service.js";
import { addCreditNote } from "../../services/invoiceNumber.service.js";
import { sendRefundEmail } from "../../services/email.service.js";

/* ======================================================
   LIST CUSTOMER ORDERS
====================================================== */
export const listMyOrders = async (req, res) => {
    try {
        const orders = await Order.find({
            customerId: req.customer.id,
        })
            .sort({ createdAt: -1 })
            .select(CUSTOMER_HIDDEN_FIELDS)
            .lean();

        res.json(orders);
    } catch (error) {
        console.error("LIST MY ORDERS ERROR:", error);
        res.status(500).json({
            message: "Failed to fetch orders",
        });
    }
};

/* ======================================================
   CHECK PAYMENT (customer)
   Used by the "confirming your payment" page. Asks PayU at most
   once every 20 seconds per order, then returns the current order.
====================================================== */
export const checkMyPayment = async (req, res) => {
    try {
        const order = await Order.findOne({
            _id: req.params.orderId,
            customerId: req.customer.id,
        });

        if (!order) {
            return res.status(404).json({ message: "Order not found" });
        }

        const lastChecked = order.payment?.lastCheckedAt
            ? new Date(order.payment.lastCheckedAt).getTime()
            : 0;

        const needsCheck =
            order.payment?.method !== "COD" &&
            ["PENDING", "FAILED"].includes(order.payment?.status) &&
            Date.now() - lastChecked > 20 * 1000;

        let latest = order;
        if (needsCheck) {
            try {
                ({ order: latest } = await reconcileOrder(order, "customer payment page"));
            } catch (error) {
                console.error("CUSTOMER PAYMENT CHECK FAILED:", order.orderNumber, error?.message || error);
            }
        }

        const fresh = await Order.findById(latest._id).select(CUSTOMER_HIDDEN_FIELDS).lean();
        res.json(fresh);
    } catch (error) {
        console.error("CHECK MY PAYMENT ERROR:", error);
        res.status(500).json({ message: "Failed to check payment" });
    }
};

export const getMyOrder = async (req, res) => {
    try {
        const { orderId } = req.params;

        const order = await Order.findOne({
            _id: orderId,
            customerId: req.customer.id,
        })
            .select(CUSTOMER_HIDDEN_FIELDS)
            .lean();

        if (!order) {
            return res.status(404).json({
                message: "Order not found",
            });
        }

        res.json(order);
    } catch (error) {
        console.error("GET MY ORDER ERROR:", error);
        res.status(500).json({
            message: "Failed to fetch order",
        });
    }
};

export const downloadMyInvoice = async (req, res) => {
    try {
        const { orderId } = req.params;

        const order = await Order.findOne({
            _id: orderId,
            customerId: req.customer.id,
            "payment.status": "SUCCESS",
        }).lean();

        if (!order) {
            return res.status(404).json({
                message: "Invoice not found",
            });
        }

        await ensureInvoiceNumber(order);
        const pdfBuffer = await generateInvoicePDF(order);

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
            "Content-Disposition",
            `attachment; filename="Invoice-${String(order.invoice?.number || order.orderNumber).replaceAll("/", "-")}.pdf"`
        );
        res.setHeader("Content-Length", pdfBuffer.length);

        return res.send(pdfBuffer);
    } catch (error) {
        console.error("DOWNLOAD INVOICE ERROR:", error);
        res.status(500).json({
            message: "Failed to generate invoice",
        });
    }
};

export const cancelMyOrder = async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        const { orderId } = req.params;

        const order = await Order.findOne({
            _id: orderId,
            customerId: req.customer.id,
        }).session(session);

        if (!order) {
            throw new Error("Order not found");
        }

        if (order.status === "CANCELLED") {
            throw new Error("Order already cancelled");
        }

        // Only until the pickup is booked with the courier (or it's sent another
        // way). After that the parcel is on its way and can't be cancelled.
        if (
            !["PLACED", "PAYMENT_PENDING", "PAYMENT_SUCCESS"].includes(order.status) ||
            order.shipping?.awbCode ||
            order.shipping?.shipmentId
        ) {
            throw new Error("This order has already been booked with the courier, so it can't be cancelled now.");
        }

        order.status = "CANCELLED";
        order.cancelledBy = "CUSTOMER";

        if (order.payment.status === "PENDING") {
            order.payment.status = "FAILED";
        }

        /* ==========================
           RESTORE STOCK IF PAID
        =========================== */

        if (order.payment.status === "SUCCESS") {
            for (const item of order.items) {
                const product = await Product.findById(
                    item.productId
                ).session(session);

                const variant = product?.variants.id(
                    item.variantId
                );

                if (variant) {
                    variant.stock += item.quantity;

                    variant.availability =
                        variant.stock > 0 &&
                        variant.status === "ACTIVE" &&
                        product.status === "ACTIVE";

                    await product.save({ session });
                }
            }

            // Staff refund this from the admin ("Refunds to process").
            order.payment.status = "REFUND_PENDING";
        }

        logEvent(
            order,
            "Cancelled by customer",
            order.payment.status === "REFUND_PENDING" ? "Paid: refund needed" : "",
            "Customer"
        );
        await order.save({ session });

        await session.commitTransaction();
        session.endSession();

        // Paid online: refund the full amount through PayU straight away.
        let message = "Order cancelled.";
        if (order.payment.status === "REFUND_PENDING") {
            const amount = `₹${Number(order.grandTotal).toFixed(2)}`;
            const refunded = await refundCancelledAutomatically(order._id);
            message = refunded
                ? `Order cancelled. Your full refund of ${amount} has been started; it usually reaches your account in 5–7 working days.`
                : `Order cancelled. Your full refund of ${amount} will be processed within 1–2 working days.`;
        }

        res.json({ message });

    } catch (error) {
        await session.abortTransaction();
        session.endSession();

        console.error("CANCEL ORDER ERROR:", error);
        res.status(400).json({
            message: error.message || "Failed to cancel order",
        });
    }
};

/*
 * Full PayU refund for an order the customer has just cancelled.
 * Returns true if PayU accepted it. If not (PayU down, no payment id), the
 * order stays "Refund pending" and staff refund it from the admin as before.
 */
const refundCancelledAutomatically = async (orderId) => {
    try {
        const order = await Order.findById(orderId);
        if (!order || order.status !== "CANCELLED" || order.payment?.status !== "REFUND_PENDING") return false;
        if (order.payment?.method === "COD" || !order.payment?.payuPaymentId) return false;

        const response = await refundPayU(order);
        if (!refundAccepted(response)) {
            logEvent(order, "Automatic refund failed", `${refundMessage(response)}. Refund it from the admin.`, "System");
            await order.save();
            return false;
        }

        order.payment.status = "REFUNDED";
        try {
            await addCreditNote(order, order.grandTotal, "Cancelled by customer");
        } catch (error) {
            console.error("CREDIT NOTE FAILED:", order.orderNumber, error?.message || error);
        }
        logEvent(order, "Refunded automatically (cancelled by customer)", `₹${Number(order.grandTotal).toFixed(2)} through PayU`, "System");
        await order.save();
        await notify(sendRefundEmail, order, "REFUND EMAIL");
        return true;
    } catch (error) {
        console.error("AUTO REFUND ERROR:", error?.message || error);
        return false;
    }
};

/* ======================================================
   RETRY PAYMENT
====================================================== */
export const retryPayment = async (req, res) => {
    try {
        const { orderId } = req.params;
        const SEVENTY_TWO_HOURS = 72 * 60 * 60 * 1000;

        const order = await Order.findOne({
            _id: orderId,
            customerId: req.customer.id,
        });

        if (!order) {
            return res.status(404).json({
                message: "Order not found",
            });
        }

        /* ❌ Validation */
        if (
            !["PAYMENT_PENDING", "PAYMENT_FAILED"].includes(order.status)
        ) {
            return res.status(400).json({
                message: "Payment retry not allowed for this order status",
            });
        }

        // Before taking a second payment, make sure the first one didn't go through.
        try {
            const { result } = await reconcileOrder(order, "check before retry");
            if (result === "paid" || result === "already_paid") {
                return res.status(409).json({
                    message: "Good news: your payment went through, so there's no need to pay again.",
                    paid: true,
                });
            }
            if (result === "pending") {
                return res.status(409).json({
                    message: "Your bank is still confirming the earlier payment. Please wait a few minutes before trying again.",
                    pending: true,
                });
            }
        } catch (error) {
            console.error("PRE-RETRY PAYU CHECK FAILED:", order.orderNumber, error?.message || error);
            return res.status(503).json({
                message: "We couldn't confirm your earlier payment just now. Please try again in a minute.",
            });
        }

        if ((order.payment.retryCount || 0) >= 1) {
            return res.status(400).json({
                message: "Maximum retry attempts reached (1)",
            });
        }

        /* 🔥 Time restriction: 3 Days */
        const createdTime = new Date(order.createdAt).getTime();
        const now = Date.now();

        if (now - createdTime > SEVENTY_TWO_HOURS) {
            return res.status(400).json({
                message: "Retry window expired (3 days)",
            });
        }

        const txnid = `${order.orderNumber}A${(order.payment.retryCount || 0) + 1}`; 
        const amount = order.grandTotal.toFixed(2);
        const hashString = `${env.PAYU_KEY}|${txnid}|${amount}|Ledo Valley Order|${order.customerSnapshot.name}|${order.customerSnapshot.email}|||||||||||${env.PAYU_SALT}`;
        const hash = crypto
            .createHash("sha512")
            .update(hashString)
            .digest("hex");

        /* Increment retry count and reset to pending if failed */
        order.payment.status = "PENDING";
        order.status = "PAYMENT_PENDING";
        order.payment.retryCount = (order.payment.retryCount || 0) + 1;
        logEvent(order, "Payment retried", `Attempt ${order.payment.retryCount + 1}`, "Customer");

        await order.save();

        res.json({
            payu: {
                key: env.PAYU_KEY,
                txnid,
                amount,
                productinfo: "Ledo Valley Order",
                firstname: order.customerSnapshot.name,
                email: order.customerSnapshot.email,
                phone: order.customerSnapshot.phone,
                hash,
                surl: `${env.BASE_URL}/api/payment/success`,
                furl: `${env.BASE_URL}/api/payment/failure`,
            },
        });

    } catch (error) {
        console.error("RETRY PAYMENT ERROR:", error);
        res.status(500).json({
            message: "Failed to retry payment",
        });
    }
};

export const requestReturn = async (req, res) => {
  // Returns are only for quality issues and are handled by email: the customer
  // writes to us, staff verify, then refund from the admin ("Quality issue refund").
  if (String(process.env.SELF_SERVICE_RETURNS || "off").toLowerCase() !== "on") {
    return res.status(403).json({
      message: `We don't accept returns, except for quality issues. Please email ${process.env.RETURNS_EMAIL || "ledovalley1@gmail.com"} with your order number and photos.`,
    });
  }

    try {
        const { orderId } = req.params;
        const { reason } = req.body;

        const order = await Order.findOne({
            _id: orderId,
            customerId: req.customer.id,
        });

        if (!order) {
            return res.status(404).json({
                message: "Order not found",
            });
        }

        if (order.status !== "DELIVERED") {
            return res.status(400).json({
                message: "Return not allowed",
            });
        }

        if (order.returnInfo?.status === "REQUESTED") {
            return res.status(400).json({
                message: "Return already requested",
            });
        }

        if (!order.shipping?.deliveredAt) {
            return res.status(400).json({
                message: "Delivery not confirmed",
            });
        }

        const diffDays =
            (Date.now() - order.shipping.deliveredAt) /
            (1000 * 60 * 60 * 24);

        if (diffDays > 7) {
            return res.status(400).json({
                message: "Return window expired",
            });
        }

        order.status = "RETURN_REQUESTED";

        order.returnInfo = {
            requestedAt: new Date(),
            reason,
            status: "REQUESTED",
            refundAmount: order.grandTotal,
        };
        logEvent(order, "Return requested", reason, "Customer");

        await order.save();

        res.json({
            message: "Return request submitted",
        });

    } catch (error) {
        console.error("RETURN REQUEST ERROR:", error);
        res.status(500).json({
            message: "Failed to request return",
        });
    }
};

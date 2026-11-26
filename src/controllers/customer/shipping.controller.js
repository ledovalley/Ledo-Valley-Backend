import Order from "../../models/Order.js";
import { sendOrderShippedEmail, sendOrderDeliveredEmail } from "../../services/email.service.js";
import { notify, logEvent, withRtoNote, RTO_RETURNING_NOTE, RTO_BACK_NOTE } from "../../utils/orderHelpers.js";

/* ======================================================
   SHIPROCKET WEBHOOK

   Security: set the same secret in Shiprocket (Settings → API →
   Webhooks → Token) and in SHIPROCKET_WEBHOOK_TOKEN on the server.
   Shiprocket sends it in the "x-api-key" header.

   Shiprocket sends statuses like "IN TRANSIT" or "OUT FOR DELIVERY";
   they are normalised to IN_TRANSIT / OUT_FOR_DELIVERY below.
====================================================== */

const normalise = (value) =>
  String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "");

const PICKUP_STAGE = [
  "AWB_ASSIGNED",
  "PICKUP_SCHEDULED",
  "PICKUP_GENERATED",
  "PICKUP_QUEUED",
  "PICKUP_RESCHEDULED",
  "OUT_FOR_PICKUP",
  "LABEL_GENERATED",
  "MANIFEST_GENERATED",
];

const SHIPPED_STAGE = [
  "PICKED_UP",
  "SHIPPED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "REACHED_AT_DESTINATION_HUB",
  "REACHED_DESTINATION_HUB",
  "UNDELIVERED",
  "DELAYED",
];

/* Which order status a Shiprocket status implies, or null for "record only". */
const targetStatus = (srStatus) => {
  if (srStatus === "DELIVERED") return "DELIVERED";
  if (SHIPPED_STAGE.includes(srStatus) || srStatus.startsWith("IN_TRANSIT")) return "SHIPPED";
  if (PICKUP_STAGE.includes(srStatus)) return "READY_TO_SHIP";
  // CANCELED, RTO_*, LOST, DAMAGED… are recorded on the shipment only;
  // staff decide what to do (refund, reship) from the admin.
  return null;
};

// Order statuses the webhook may move forward. Cancelled, returned or
// refunded orders are never changed by the webhook.
const RANK = { PLACED: 0, PAYMENT_SUCCESS: 0, READY_TO_SHIP: 1, SHIPPED: 2, DELIVERED: 3 };

const findOrder = async (body) => {
  const srIds = [body.sr_order_id, body.order_id]
    .filter((v) => v !== undefined && v !== null && v !== "")
    .map(String);
  const awb = body.awb || body.awb_code;
  const channelId = body.channel_order_id || body.order_id;

  const or = [];
  if (srIds.length) or.push({ "shipping.shiprocketOrderId": { $in: srIds } });
  if (awb) or.push({ "shipping.awbCode": String(awb) });
  if (channelId) {
    const ref = String(channelId);
    or.push({ orderNumber: ref });
    if (ref.includes("_")) or.push({ orderNumber: ref.split("_")[0] });
  }
  if (!or.length) return null;

  return Order.findOne({ $or: or });
};

export const shiprocketWebhook = async (req, res) => {
  try {
    const expectedToken =
      process.env.SHIPROCKET_WEBHOOK_TOKEN ||
      process.env.SHIPROCKET_WEBHOOK_SECRET;
    if (expectedToken) {
      if (req.get("x-api-key") !== expectedToken) {
        return res.status(401).json({ message: "Unauthorized" });
      }
    } else {
      console.warn(
        "SHIPROCKET WEBHOOK: SHIPROCKET_WEBHOOK_TOKEN is not set, so anyone can call this webhook. Set it to secure order updates."
      );
    }

    const body = req.body || {};
    const srStatus = normalise(body.current_status || body.shipment_status);

    if (!srStatus) {
      return res.status(400).json({ message: "Invalid payload" });
    }

    const order = await findOrder(body);

    if (!order) {
      console.warn("SHIPROCKET WEBHOOK: no matching order", {
        order_id: body.order_id,
        sr_order_id: body.sr_order_id,
        awb: body.awb,
      });
      return res.status(200).json({ message: "Order not found" });
    }

    // Sent by India Post / another courier: Shiprocket updates (e.g. the
    // cancelled Shiprocket shipment) must not overwrite its details.
    if (order.shipping?.manual) {
      return res.status(200).json({ message: "Shipped outside Shiprocket; ignored" });
    }

    // After we changed the courier, Shiprocket may still report on the old AWB.
    const reportedAwb = body.awb || body.awb_code;
    if (reportedAwb && (order.shipping?.previousAwbs || []).includes(String(reportedAwb))) {
      return res.status(200).json({ message: "Update for an old AWB; ignored" });
    }

    if (!order.shipping) order.shipping = {};

    if (body.shipment_id) order.shipping.shipmentId = String(body.shipment_id);
    if (body.awb) order.shipping.awbCode = String(body.awb);
    if (body.courier_name) order.shipping.courierName = body.courier_name;
    if (order.shipping.status !== srStatus) {
      const pretty = srStatus.replaceAll("_", " ").toLowerCase();
      logEvent(order, `Courier update: ${pretty}`, [order.shipping.courierName, body.current_status_location || body.location].filter(Boolean).join(", "), "Shiprocket");
    }
    order.shipping.status = srStatus;

    // For the customer's tracking timeline: expected date and courier updates.
    const etd = body.etd ? new Date(String(body.etd).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(body.etd)) ? "" : "+05:30")) : null;
    if (etd && !Number.isNaN(etd.getTime()) && !srStatus.startsWith("RTO")) {
      order.shipping.etd = etd;
      order.shipping.etdSource = "courier";
    }
    const events = order.shipping.events || [];
    const last = events[events.length - 1];
    if (!last || last.status !== srStatus) {
      const at = body.current_timestamp ? new Date(String(body.current_timestamp).replace(" ", "T") + "+05:30") : new Date();
      events.push({
        at: Number.isNaN(at.getTime()) ? new Date() : at,
        status: srStatus,
        location: String(body.current_status_location || body.location || "").slice(0, 80) || undefined,
      });
      order.shipping.events = events.slice(-30);
    }

    // Customer didn't accept it: the courier brings it back (RTO). Flag it for staff.
    if (srStatus.startsWith("RTO") && ["READY_TO_SHIP", "SHIPPED"].includes(order.status)) {
      if (!order.rto) order.rto = {};
      if (!order.rto.startedAt) order.rto.startedAt = new Date();
      if (srStatus === "RTO_DELIVERED") {
        if (!order.rto.backAt) order.rto.backAt = new Date();
        order.attentionNote = withRtoNote(order.attentionNote, RTO_BACK_NOTE);
      } else if (!order.rto.backAt) {
        order.attentionNote = withRtoNote(order.attentionNote, RTO_RETURNING_NOTE);
      }
    }

    const target = targetStatus(srStatus);
    const currentRank = RANK[order.status];
    const canMove =
      target && currentRank !== undefined && RANK[target] > currentRank;

    let emailToSend = null;

    if (canMove) {
      order.status = target;

      if (target === "SHIPPED") {
        order.shipping.shippedAt = order.shipping.shippedAt || new Date();
        emailToSend = sendOrderShippedEmail; // only once, on first move to SHIPPED
      }

      if (target === "DELIVERED") {
        order.shipping.shippedAt = order.shipping.shippedAt || new Date();
        order.shipping.deliveredAt = new Date();

        if (order.payment?.method === "COD" && order.payment?.status !== "SUCCESS") {
          order.payment.status = "SUCCESS";
          order.payment.paidAt = new Date();
        }

        emailToSend = sendOrderDeliveredEmail;
      }
    }

    await order.save();

    if (emailToSend) await notify(emailToSend, order, `WEBHOOK ${target} EMAIL`);

    return res.status(200).json({ message: "Webhook processed" });
  } catch (error) {
    console.error("SHIPROCKET WEBHOOK ERROR:", error);
    return res.status(500).json({ message: "Webhook failed" });
  }
};

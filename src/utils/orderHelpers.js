import Product from "../models/Product.js";
import Admin from "../models/Admin.js";

/* Fields customers must never see (staff notes, history, cost prices). */
export const CUSTOMER_HIDDEN_FIELDS = "-notes -history -attentionNote -items.costPrice";

/* ================= ORDER HISTORY ================= */
const HISTORY_LIMIT = 200;

export const historyEntry = (event, detail = "", by = "System") => ({
  at: new Date(),
  event: String(event).slice(0, 80),
  ...(detail ? { detail: String(detail).slice(0, 500) } : {}),
  by: String(by || "System").slice(0, 60),
});

/* Add an event to an order document (saved with the order's next save). */
export const logEvent = (order, event, detail, by) => {
  if (!order) return;
  if (!order.history) order.history = [];
  order.history.push(historyEntry(event, detail, by));
  const extra = order.history.length - HISTORY_LIMIT;
  if (extra > 0) order.history.splice(0, extra);
};

/* The same as an update, for code that uses Order.updateOne / findOneAndUpdate. */
export const historyPush = (event, detail, by) => ({
  history: { $each: [historyEntry(event, detail, by)], $slice: -HISTORY_LIMIT },
});

/* Who is doing this, for notes and history: the admin's login ID. */
const adminIds = new Map();
export const adminLabel = async (req) => {
  const id = req?.admin?.id;
  if (!id) return "Admin";
  if (adminIds.has(id)) return adminIds.get(id);
  try {
    const admin = await Admin.findById(id).select("userId").lean();
    const label = admin?.userId ? `Admin ${admin.userId}` : "Admin";
    adminIds.set(id, label);
    return label;
  } catch {
    return "Admin";
  }
};

/* ================= RETURN TO ORIGIN (RTO) NOTES ================= */
export const RTO_RETURNING_NOTE =
  'Returning to you (RTO): the customer didn\'t accept the parcel; when it reaches you, click "Returned to us" to restock and refund.';
export const RTO_BACK_NOTE = 'Back with you (RTO delivered): click "Returned to us" to restock and refund.';
const RTO_NOTES = /(Returning to you \(RTO\)|Back with you \(RTO delivered\)):[^.]*\.\s*/g;

/* The attention note with any RTO note removed, and `add` appended if given. */
export const withRtoNote = (existing, add) => {
  const rest = String(existing || "").replace(RTO_NOTES, "").trim();
  return [rest, add].filter(Boolean).join(" ") || null;
};

/* Escape user text before using it in a MongoDB $regex. */
export const escapeRegex = (value = "") =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/*
 * Shared filter for the admin order list and bulk invoices.
 * Dates come from <input type="date"> as YYYY-MM-DD and are treated as
 * whole days in India time, so "to 18 Nov" includes orders placed on 18 Nov.
 */
export const buildOrderQuery = ({ search, status, paymentStatus, startDate, endDate, attention } = {}) => {
  const query = {};

  // "Needs attention" tab: orders with a note for staff (payment mismatch, stock short, no courier…).
  if (attention === "true" || attention === true) {
    query.attentionNote = { $exists: true, $nin: [null, ""] };
  }

  if (search && String(search).trim()) {
    const safe = escapeRegex(String(search).trim());
    query.$or = [
      { orderNumber: { $regex: safe, $options: "i" } },
      { "customerSnapshot.name": { $regex: safe, $options: "i" } },
      { "customerSnapshot.email": { $regex: safe, $options: "i" } },
      { "customerSnapshot.phone": { $regex: safe, $options: "i" } },
    ];
  }

  if (status) query.status = status;
  else if (query.attentionNote) query.status = { $nin: ["DELIVERED", "REFUNDED"] };
  if (paymentStatus) query["payment.status"] = paymentStatus;

  const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d));

  if (startDate || endDate) {
    query.createdAt = {};
    if (startDate) {
      query.createdAt.$gte = isDay(startDate)
        ? new Date(`${startDate}T00:00:00.000+05:30`)
        : new Date(startDate);
    }
    if (endDate) {
      query.createdAt.$lte = isDay(endDate)
        ? new Date(`${endDate}T23:59:59.999+05:30`)
        : new Date(endDate);
    }
  }

  return query;
};

/*
 * Send an email without letting a mail failure undo an order change
 * that has already happened (refund, shipment, status update).
 */
export const notify = async (sendFn, order, label = "EMAIL") => {
  if (!order?.customerSnapshot?.email) return;
  try {
    await sendFn(order);
  } catch (error) {
    console.error(`${label} FAILED for order ${order.orderNumber}:`, error?.message || error);
  }
};

/* Put an order's items back into stock. Logs and continues on per-item errors. */
export const restoreStock = async (order) => {
  for (const item of order.items) {
    try {
      const product = await Product.findById(item.productId);
      const variant = product?.variants.id(item.variantId);
      if (!variant) continue;

      variant.stock += item.quantity;
      variant.availability =
        variant.stock > 0 &&
        variant.status === "ACTIVE" &&
        product.status === "ACTIVE";

      await product.save();
    } catch (error) {
      console.error(
        `RESTOCK FAILED for order ${order.orderNumber}, variant ${item.variantId}:`,
        error?.message || error
      );
    }
  }
};

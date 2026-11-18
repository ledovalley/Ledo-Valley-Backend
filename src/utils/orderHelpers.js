import Product from "../models/Product.js";

/* Escape user text before using it in a MongoDB $regex. */
export const escapeRegex = (value = "") =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/*
 * Shared filter for the admin order list and bulk invoices.
 * Dates come from <input type="date"> as YYYY-MM-DD and are treated as
 * whole days in India time, so "to 18 Nov" includes orders placed on 18 Nov.
 */
export const buildOrderQuery = ({ search, status, paymentStatus, startDate, endDate } = {}) => {
  const query = {};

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

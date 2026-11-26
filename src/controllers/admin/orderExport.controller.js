import Order from "../../models/Order.js";
import { buildOrderQuery } from "../../utils/orderHelpers.js";
import { orderTax, gstParts } from "../../utils/gst.js";

/*
 * GET /api/admin/orders/export
 *
 *   type   = orders (one row per order, default) | items (one row per item)
 *   scope  = all (default) | sales (only orders that were actually paid,
 *            plus COD orders that weren't cancelled)
 *   search, status, paymentStatus, startDate, endDate: same as the order list
 *
 * Returns a CSV file that opens directly in Excel / Google Sheets
 * (UTF-8 with BOM so ₹ and Hindi/Assamese names show correctly).
 */

const MAX_ROWS = 20000;

const PAID_STATES = ["SUCCESS", "REFUND_PENDING", "REFUNDED"];

/* Dates in India time, in a format spreadsheets recognise: 2026-11-18 14:05 */
const istFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const ist = (value) => {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const parts = Object.fromEntries(istFormatter.formatToParts(d).map((p) => [p.type, p.value]));
  const hour = parts.hour === "24" ? "00" : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}`;
};

const money = (n) => (n === null || n === undefined || n === "" ? "" : Number(n).toFixed(2));

/* Quote every cell; neutralise spreadsheet formulas (=, +, -, @) in text. */
const cell = (value) => {
  if (value === null || value === undefined) return '""';
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

const row = (values) => values.map(cell).join(",") + "\r\n";

const ORDER_COLUMNS = [
  "Order number",
  "Invoice number",
  "Invoice date (IST)",
  "Order date (IST)",
  "Paid on (IST)",
  "Status",
  "Payment method",
  "Payment status",
  "Customer",
  "Email",
  "Phone",
  "City",
  "State",
  "Pincode",
  "Items",
  "Units",
  "Items total",
  "Discount",
  "Coupon",
  "Shipping",
  "COD charge",
  "Grand total",
  "Taxable value",
  "CGST",
  "SGST",
  "IGST",
  "Total GST",
  "Refunded",
  "Credit notes",
  "Credit note GST",
  "Courier",
  "AWB",
  "PayU payment id",
];

const ITEM_COLUMNS = [
  "Order number",
  "Order date (IST)",
  "Status",
  "Payment status",
  "Customer",
  "State",
  "Product",
  "SKU",
  "Pack",
  "Quantity",
  "Unit price",
  "Line total",
  "Cost price (unit)",
  "Line margin",
];

const refundedAmount = (o) => {
  if (o.payment?.status !== "REFUNDED") return "";
  const fromNotes = (o.creditNotes || []).reduce((sum, n) => sum + (Number(n.amount) || 0), 0);
  return money(fromNotes || o.returnInfo?.refundAmount || o.grandTotal);
};

const orderRow = (o) => {
  const items = o.items || [];
  const units = items.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
  const tax = orderTax(o);
  const parts = gstParts(tax.totalGst, tax.intraState);
  const notes = o.creditNotes || [];
  return row([
    o.orderNumber,
    o.invoice?.number || "",
    ist(o.invoice?.date),
    ist(o.createdAt),
    ist(o.payment?.paidAt),
    o.status,
    o.payment?.method || "",
    o.payment?.status || "",
    o.customerSnapshot?.name || o.shippingAddress?.name || "",
    o.customerSnapshot?.email || "",
    o.customerSnapshot?.phone || o.shippingAddress?.phone || "",
    o.shippingAddress?.city || "",
    o.shippingAddress?.state || "",
    o.shippingAddress?.pincode || "",
    items.length,
    units,
    money(o.itemsTotal),
    money(o.discountAmount),
    o.coupon?.code || "",
    money(o.shippingAmount),
    money(o.codCharge),
    money(o.grandTotal),
    money(tax.totalTaxable),
    money(parts.cgst),
    money(parts.sgst),
    money(parts.igst),
    money(tax.totalGst),
    refundedAmount(o),
    notes.map((n) => `${n.number} (${money(n.amount)})`).join("; "),
    notes.length ? money(notes.reduce((sum, n) => sum + (Number(n.gst) || 0), 0)) : "",
    o.shipping?.courierName || "",
    o.shipping?.awbCode || "",
    o.payment?.payuPaymentId || "",
  ]);
};

const itemRows = (o) =>
  (o.items || [])
    .map((i) => {
      const qty = Number(i.quantity) || 0;
      const unit = Number(i.finalPrice) || 0;
      const line = i.subtotal !== undefined ? Number(i.subtotal) : unit * qty;
      const hasCost = i.costPrice !== undefined && i.costPrice !== null;
      return row([
        o.orderNumber,
        ist(o.createdAt),
        o.status,
        o.payment?.status || "",
        o.customerSnapshot?.name || o.shippingAddress?.name || "",
        o.shippingAddress?.state || "",
        i.productName || "",
        i.variantSku || "",
        i.weight || "",
        qty,
        money(unit),
        money(line),
        hasCost ? money(i.costPrice) : "",
        hasCost ? money(line - Number(i.costPrice) * qty) : "",
      ]);
    })
    .join("");

export const exportOrders = async (req, res) => {
  try {
    const { search, status, paymentStatus, startDate, endDate } = req.query;
    const type = req.query.type === "items" ? "items" : "orders";
    const scope = req.query.scope === "sales" ? "sales" : "all";

    const query = buildOrderQuery({ search, status, paymentStatus, startDate, endDate, attention: req.query.attention });

    if (scope === "sales") {
      const salesFilter = {
        $or: [
          { "payment.status": { $in: PAID_STATES } },
          {
            "payment.method": "COD",
            status: { $nin: ["CANCELLED", "PAYMENT_FAILED"] },
          },
        ],
      };
      // buildOrderQuery may already use $or for search, so combine with $and.
      if (query.$or) {
        query.$and = [{ $or: query.$or }, salesFilter];
        delete query.$or;
      } else {
        Object.assign(query, salesFilter);
      }
    }

    const total = await Order.countDocuments(query);
    if (total > MAX_ROWS) {
      return res.status(400).json({
        message: `That's ${total} orders, more than ${MAX_ROWS} in one file. Choose a shorter date range.`,
      });
    }

    const today = ist(new Date()).slice(0, 10);
    const range =
      startDate || endDate ? `${startDate || "start"}_to_${endDate || today}` : `all_to_${today}`;
    const filename = `ledo-valley-${scope === "sales" ? "sales" : "orders"}${type === "items" ? "-items" : ""}_${range}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Row-Count", String(total));
    // The admin runs on another domain: let it read the file name and count.
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Row-Count");

    res.write("﻿");
    res.write(row(type === "items" ? ITEM_COLUMNS : ORDER_COLUMNS));

    const cursor = Order.find(query).sort({ createdAt: 1 }).lean().cursor();
    for await (const o of cursor) {
      res.write(type === "items" ? itemRows(o) : orderRow(o));
    }
    res.end();
  } catch (error) {
    console.error("ORDER EXPORT FAILED:", error?.message || error);
    if (!res.headersSent) {
      res.status(500).json({ message: "Couldn't create the export. Please try again." });
    } else {
      res.end();
    }
  }
};

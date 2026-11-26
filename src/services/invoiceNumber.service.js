import Counter from "../models/Counter.js";
import Order from "../models/Order.js";
import { financialYear, orderTax } from "../utils/gst.js";

/*
 * GST invoice and credit note numbers.
 *
 *   Invoice:      LV000813           continues the series used so far
 *   Credit note:  CN/2026-27/00001   (CREDIT_NOTE_PREFIX, default "CN")
 *
 * Invoices: until now each invoice showed its order number (LV000500,
 * LV000501, ...), and order numbers are given when an order is placed,
 * so unpaid orders left gaps. Invoices now keep that LV series, carrying
 * on from the last LV number ever given, but a number is given only when
 * a payment succeeds: no more gaps. Orders get their own new series
 * (ORD100001, ...; see models/Order.js), so the two never mix.
 *
 * INVOICE_START_AFTER=812 makes the first new invoice LV000813 instead of
 * working it out (only read when the invoice series is first created).
 *
 * Credit notes: one series per financial year, restarting on 1 April.
 * GST rules allow at most 16 characters (letters, digits, "/" and "-").
 */

const prefix = (name, fallback) =>
  String(process.env[name] || fallback)
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "")
    .slice(0, 4) || fallback;

const format = (pre, fy, seq) => {
  const base = `${pre}/${fy}/`;
  const digits = Math.max(String(seq).length, Math.min(5, 16 - base.length));
  return `${base}${String(seq).padStart(digits, "0")}`;
};

/* Old order numbers were "LV" + (counter + 499), 6 digits. */
const LEGACY_ORDER_OFFSET = 499;
const INVOICE_KEY = "invoice";
const formatInvoice = (seq) => `LV${String(seq).padStart(6, "0")}`;

/* Where the invoice series carries on from: the last LV order number ever given. */
const invoiceStartAfter = async () => {
  const fromEnv = Math.floor(Number(process.env.INVOICE_START_AFTER) || 0);
  if (fromEnv > 0) return fromEnv;
  const old = await Counter.findOne({ id: "orderNumber" }).lean();
  return (Number(old?.seq) || 0) + LEGACY_ORDER_OFFSET;
};

const nextSeq = async (key, startAfter = 0) => {
  if (startAfter > 0) {
    // Seed a new series once; does nothing if it already exists.
    await Counter.updateOne({ id: key }, { $setOnInsert: { seq: startAfter } }, { upsert: true });
  }
  const counter = await Counter.findOneAndUpdate({ id: key }, { $inc: { seq: 1 } }, { new: true, upsert: true });
  return counter.seq;
};

/**
 * Give a paid order its invoice number (once). Called right after the
 * payment is recorded, which only one caller can do per order.
 */
export const assignInvoiceNumber = async (order, date = new Date()) => {
  if (order?.invoice?.number) return order.invoice;

  const fy = financialYear(date);
  const exists = await Counter.exists({ id: INVOICE_KEY });
  const seq = await nextSeq(INVOICE_KEY, exists ? 0 : await invoiceStartAfter());
  const invoice = { number: formatInvoice(seq), date, financialYear: fy };

  const res = await Order.updateOne(
    { _id: order._id, "invoice.number": { $in: [null, ""] } },
    { $set: { invoice } }
  );
  if (!res.modifiedCount) {
    console.error("INVOICE NUMBER NOT SAVED (order already had one):", order.orderNumber, invoice.number);
    const fresh = await Order.findById(order._id).select("invoice").lean();
    return fresh?.invoice || invoice;
  }
  order.invoice = invoice;
  return invoice;
};

/**
 * Record a credit note on the order for a refund (caller saves the order).
 * Only for orders that had a numbered GST invoice. GST is reduced in the
 * same proportion as the order's GST to its total.
 */
export const addCreditNote = async (order, amount, reason) => {
  if (!order?.invoice?.number) return null;
  const gross = Math.round(Number(amount) * 100) / 100;
  if (!(gross > 0)) return null;

  const date = new Date();
  const fy = financialYear(date);
  const seq = await nextSeq(`creditnote:${fy}`);
  const tax = orderTax(order);
  const share = Number(order.grandTotal) > 0 ? tax.totalGst / Number(order.grandTotal) : 0;
  const gst = Math.round(gross * share * 100) / 100;

  const note = {
    number: format(prefix("CREDIT_NOTE_PREFIX", "CN"), fy, seq),
    date,
    amount: gross,
    taxable: Math.round((gross - gst) * 100) / 100,
    gst,
    reason: String(reason || "Refund").slice(0, 200),
  };
  if (!Array.isArray(order.creditNotes)) order.creditNotes = [];
  order.creditNotes.push(note);
  return note;
};

const PAID_STATES = ["SUCCESS", "REFUND_PENDING", "REFUNDED"];

/*
 * Safety net, used when an invoice is downloaded: a paid order that should
 * have a number but doesn't (e.g. the database hiccuped at payment time)
 * gets one now. Orders paid before numbered invoices started keep their
 * old invoice (the order number), so the new series isn't mixed up.
 */
export const ensureInvoiceNumber = async (order) => {
  if (order?.invoice?.number || !PAID_STATES.includes(order?.payment?.status)) return order;
  const paidAt = order.payment?.paidAt;
  if (!paidAt) return order;

  const first = await Order.findOne({ "invoice.number": { $type: "string" } })
    .sort({ "invoice.date": 1 })
    .select("invoice.date")
    .lean();
  if (!first?.invoice?.date || new Date(paidAt) < new Date(first.invoice.date)) return order;

  try {
    order.invoice = await assignInvoiceNumber(order, new Date(paidAt));
  } catch (error) {
    console.error("INVOICE NUMBER (late) FAILED:", order.orderNumber, error?.message || error);
  }
  return order;
};

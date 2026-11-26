import Order from "../../models/Order.js";
import { orderTax, gstParts, isIntraState, TEA_HSN, HOME_STATE } from "../../utils/gst.js";

/*
 * GET /api/admin/reports/gst-summary?month=2026-11
 *
 * One CSV for the month, laid out for the GST return (GSTR-1):
 *   1. Summary
 *   2. B2C sales by place of supply and rate (table 7, B2CS), net of credit notes
 *   3. HSN summary (table 12)
 *   4. Documents issued (table 13)
 *   5. Every invoice and 6. every credit note, to cross-check
 *
 * Sales are counted by invoice date (= payment date), credit notes by their
 * own date, both in India time. All buyers are unregistered (B2C).
 */

/* GST state codes, for "place of supply". */
const STATE_CODES = {
  "jammu and kashmir": "01", "himachal pradesh": "02", punjab: "03", chandigarh: "04", uttarakhand: "05",
  haryana: "06", delhi: "07", "nct of delhi": "07", rajasthan: "08", "uttar pradesh": "09", bihar: "10",
  sikkim: "11", "arunachal pradesh": "12", nagaland: "13", manipur: "14", mizoram: "15", tripura: "16",
  meghalaya: "17", assam: "18", "west bengal": "19", jharkhand: "20", odisha: "21", orissa: "21",
  chhattisgarh: "22", "madhya pradesh": "23", gujarat: "24", "dadra and nagar haveli and daman and diu": "26",
  "daman and diu": "26", "dadra and nagar haveli": "26", maharashtra: "27", karnataka: "29", goa: "30",
  lakshadweep: "31", kerala: "32", "tamil nadu": "33", puducherry: "34", pondicherry: "34",
  "andaman and nicobar islands": "35", telangana: "36", "andhra pradesh": "37", ladakh: "38",
};

const placeOfSupply = (state) => {
  const name = String(state || "").trim();
  const key = name.toLowerCase().replace(/&/g, "and").replace(/\s+/g, " ");
  const code = STATE_CODES[key];
  return code ? `${code}-${name}` : `??-${name || "Unknown"} (check state)`;
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const money = (n) => r2(n).toFixed(2);

const cell = (value) => {
  if (value === null || value === undefined) return '""';
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
const row = (values) => values.map(cell).join(",") + "\r\n";

const istDay = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10) : "");

/* Tea weight in kg (for the HSN quantity). */
const teaKg = (items = []) =>
  items.reduce((sum, i) => {
    const v = Number(i.weight?.value) || 0;
    const unit = String(i.weight?.unit || "g").toLowerCase();
    return sum + ((unit === "kg" ? v * 1000 : v) * (Number(i.quantity) || 0)) / 1000;
  }, 0);

/* Invoice and credit note numbers sort by their running number at the end (LV000813, CN/2026-27/00001). */
const seqOf = (n) => Number((String(n).match(/(\d+)$/) || [])[1]) || 0;

export const gstSummary = async (req, res) => {
  try {
    const month = String(req.query.month || "");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ message: "Choose a month, e.g. 2026-11." });
    }
    const [y, m] = month.split("-").map(Number);
    const from = new Date(`${month}-01T00:00:00+05:30`);
    const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
    const to = new Date(`${next}-01T00:00:00+05:30`);

    const fields =
      "orderNumber invoice creditNotes shippingAddress.state grandTotal itemsTotal discountAmount shippingAmount gstAmount tax items.weight items.quantity payment.paidAt payment.status";

    const [sales, withNotes, paidWithoutInvoice] = await Promise.all([
      Order.find({ "invoice.number": { $exists: true, $ne: null }, "invoice.date": { $gte: from, $lt: to } }).select(fields).lean(),
      Order.find({ creditNotes: { $elemMatch: { date: { $gte: from, $lt: to } } } }).select(fields).lean(),
      Order.countDocuments({
        "payment.status": { $in: ["SUCCESS", "REFUND_PENDING", "REFUNDED"] },
        "payment.paidAt": { $gte: from, $lt: to },
        $or: [{ "invoice.number": { $exists: false } }, { "invoice.number": null }],
      }),
    ]);

    /* ---- collect lines: one per (order, goods|shipping), signed (+ sale, − credit note) ---- */
    const b2cs = new Map(); // key pos|rate
    const hsn = { goods: { qty: 0, value: 0, taxable: 0, igst: 0, cgst: 0, sgst: 0 }, shipping: { value: 0, taxable: 0, igst: 0, cgst: 0, sgst: 0 } };
    let goodsRate = null;
    let shippingRate = null;

    const add = (pos, rate, intra, taxable, gst, sign, part, qtyKg = 0) => {
      const key = `${pos}|${rate}`;
      const t = b2cs.get(key) || { pos, rate, saleTaxable: 0, saleTax: 0, cnTaxable: 0, cnTax: 0 };
      if (sign > 0) {
        t.saleTaxable += taxable;
        t.saleTax += gst;
      } else {
        t.cnTaxable += taxable;
        t.cnTax += gst;
      }
      b2cs.set(key, t);
      const h = hsn[part];
      const p = gstParts(gst, intra);
      h.value += sign * (taxable + gst);
      h.taxable += sign * taxable;
      h.igst += sign * p.igst;
      h.cgst += sign * p.cgst;
      h.sgst += sign * p.sgst;
      if (part === "goods") h.qty += sign * qtyKg;
    };

    const invoiceRows = [];
    for (const o of sales) {
      const tax = orderTax(o);
      const state = o.shippingAddress?.state;
      const intra = isIntraState(state);
      const pos = placeOfSupply(state);
      goodsRate ??= tax.goodsRate;
      shippingRate ??= tax.shippingRate;
      add(pos, tax.goodsRate, intra, tax.goodsTaxable, tax.goodsGst, 1, "goods", teaKg(o.items));
      if (tax.shippingTaxable || tax.shippingGst) add(pos, tax.shippingRate, intra, tax.shippingTaxable, tax.shippingGst, 1, "shipping");
      const p = gstParts(tax.totalGst, intra);
      invoiceRows.push([o.invoice.number, istDay(o.invoice.date), o.orderNumber, pos, money(tax.totalTaxable), money(p.igst), money(p.cgst), money(p.sgst), money(o.grandTotal)]);
    }
    invoiceRows.sort((a, b) => seqOf(a[0]) - seqOf(b[0]));

    const noteRows = [];
    for (const o of withNotes) {
      const tax = orderTax(o);
      const state = o.shippingAddress?.state;
      const intra = isIntraState(state);
      const pos = placeOfSupply(state);
      // A refund is split between tea and shipping in the order's own proportions.
      const goodsShare = tax.totalTaxable > 0 ? tax.goodsTaxable / tax.totalTaxable : 1;
      for (const n of o.creditNotes || []) {
        const d = new Date(n.date);
        if (!(d >= from && d < to)) continue;
        const taxable = Number(n.taxable) || 0;
        const gst = Number(n.gst) || 0;
        const gTaxable = r2(taxable * goodsShare);
        const gGst = r2(gst * goodsShare);
        // Weight returned only when the whole tea value is credited (rare); otherwise 0.
        add(pos, tax.goodsRate, intra, gTaxable, gGst, -1, "goods");
        if (taxable - gTaxable || gst - gGst) add(pos, tax.shippingRate, intra, r2(taxable - gTaxable), r2(gst - gGst), -1, "shipping");
        const p = gstParts(gst, intra);
        noteRows.push([n.number, istDay(n.date), o.orderNumber, o.invoice?.number || "", pos, money(taxable), money(p.igst), money(p.cgst), money(p.sgst), money(n.amount), n.reason || ""]);
      }
    }
    noteRows.sort((a, b) => seqOf(a[0]) - seqOf(b[0]));

    /* ---- totals ---- */
    const sum = (rows, i) => r2(rows.reduce((s, r) => s + Number(r[i]), 0));
    const salesTotals = { taxable: sum(invoiceRows, 4), igst: sum(invoiceRows, 5), cgst: sum(invoiceRows, 6), sgst: sum(invoiceRows, 7), value: sum(invoiceRows, 8) };
    const noteTotals = { taxable: sum(noteRows, 5), igst: sum(noteRows, 6), cgst: sum(noteRows, 7), sgst: sum(noteRows, 8), value: sum(noteRows, 9) };

    let out = "﻿";
    out += row([`Ledo Valley — GST summary for ${month}`]);
    out += row([`All sales are to unregistered buyers (B2C). Home state: ${HOME_STATE} (CGST + SGST); other states IGST. Prices include GST.`]);
    out += "\r\n";

    out += row(["1. SUMMARY"]);
    out += row(["", "Count", "Taxable value", "IGST", "CGST", "SGST", "Total value"]);
    out += row(["Invoices", invoiceRows.length, money(salesTotals.taxable), money(salesTotals.igst), money(salesTotals.cgst), money(salesTotals.sgst), money(salesTotals.value)]);
    out += row(["Credit notes (refunds)", noteRows.length, money(-noteTotals.taxable), money(-noteTotals.igst), money(-noteTotals.cgst), money(-noteTotals.sgst), money(-noteTotals.value)]);
    out += row(["Net", "", money(salesTotals.taxable - noteTotals.taxable), money(salesTotals.igst - noteTotals.igst), money(salesTotals.cgst - noteTotals.cgst), money(salesTotals.sgst - noteTotals.sgst), money(salesTotals.value - noteTotals.value)]);
    if (paidWithoutInvoice) {
      out += row([`Note: ${paidWithoutInvoice} order(s) paid this month have no invoice number yet (opening the invoice in the admin gives them one). Re-download after that.`]);
    }
    out += "\r\n";

    out += row(["2. B2C SALES BY PLACE OF SUPPLY AND RATE (GSTR-1 table 7, B2CS) — net of credit notes"]);
    out += row(["Place of supply", "Rate %", "Sales taxable", "Sales tax", "Credit notes taxable", "Credit notes tax", "Net taxable value", "IGST", "CGST", "SGST"]);
    const b2csRows = [...b2cs.values()].sort((a, b) => a.pos.localeCompare(b.pos) || a.rate - b.rate);
    for (const t of b2csRows) {
      const intra = t.pos.startsWith("18-");
      const netTax = r2(t.saleTax - t.cnTax);
      const p = gstParts(netTax, intra);
      out += row([t.pos, t.rate, money(t.saleTaxable), money(t.saleTax), money(t.cnTaxable), money(t.cnTax), money(t.saleTaxable - t.cnTaxable), money(p.igst), money(p.cgst), money(p.sgst)]);
    }
    if (!b2csRows.length) out += row(["No sales this month"]);
    if (b2csRows.some((t) => t.saleTaxable - t.cnTaxable < 0)) {
      out += row(["Note: a negative row is a refund of a sale from an earlier month with no sales to that state this month. Your CA reports it as an amendment (B2CSA) or adjusts it."]);
    }
    out += "\r\n";

    out += row(["3. HSN SUMMARY (GSTR-1 table 12) — net of credit notes"]);
    out += row(["HSN", "Description", "UQC", "Quantity", "Rate %", "Total value", "Taxable value", "IGST", "CGST", "SGST"]);
    const g = hsn.goods;
    out += row([TEA_HSN, "Tea", "KGS", g.qty.toFixed(3), goodsRate ?? "", money(g.value), money(g.taxable), money(g.igst), money(g.cgst), money(g.sgst)]);
    const s = hsn.shipping;
    if (s.value || s.taxable) {
      out += row(["(see note)", "Shipping charged to customers", "", "", shippingRate ?? "", money(s.value), money(s.taxable), money(s.igst), money(s.cgst), money(s.sgst)]);
      out += row(["Note: shipping is charged with the tea. Many CAs report it under the tea's HSN (one supply); confirm with yours."]);
    }
    out += "\r\n";

    out += row(["4. DOCUMENTS ISSUED (GSTR-1 table 13)"]);
    out += row(["Document", "From", "To", "Total issued", "Cancelled", "Net issued"]);
    out += row(["Invoices for outward supply", invoiceRows[0]?.[0] || "", invoiceRows.at(-1)?.[0] || "", invoiceRows.length, 0, invoiceRows.length]);
    out += row(["Credit notes", noteRows[0]?.[0] || "", noteRows.at(-1)?.[0] || "", noteRows.length, 0, noteRows.length]);
    out += "\r\n";

    out += row(["5. INVOICES"]);
    out += row(["Invoice number", "Invoice date", "Order", "Place of supply", "Taxable value", "IGST", "CGST", "SGST", "Invoice value"]);
    for (const r of invoiceRows) out += row(r);
    out += "\r\n";

    out += row(["6. CREDIT NOTES"]);
    out += row(["Credit note", "Date", "Order", "Against invoice", "Place of supply", "Taxable value", "IGST", "CGST", "SGST", "Amount", "Reason"]);
    for (const r of noteRows) out += row(r);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="ledo-valley-gst-summary_${month}.csv"`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    res.setHeader("Cache-Control", "no-store");
    res.send(out);
  } catch (error) {
    console.error("GST SUMMARY ERROR:", error);
    res.status(500).json({ message: "Couldn't create the GST summary." });
  }
};

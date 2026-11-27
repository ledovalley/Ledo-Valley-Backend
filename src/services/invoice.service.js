import puppeteer from "puppeteer";
import chromium from "@sparticuz/chromium";
import { orderTax, gstParts } from "../utils/gst.js";

/* Customer-typed text (names, addresses) must not become HTML or scripts in the PDF renderer. */
const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const inr = (n) =>
  `₹${(Math.round((Number(n) || 0) * 100) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const longDate = (d) =>
  new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });

const SELLER_HTML = `
        <div class="company-info">
          <strong>Ledo Valley Consumer Products</strong><br/>
          Unit no. 7, Cosmo Plaza Market,<br/>AT Road, Tinsukia, Assam 786125<br/>
          Email: contact@ledovalley.com<br/>
          <div class="gst-badge">GSTIN: 18AAMFL1175F1Z8</div>
        </div>`;

const buyerHtml = (order) => `
          <strong>${esc(order.customerSnapshot?.name || "Valued Customer")}</strong><br/>
          ${esc(order.shippingAddress?.addressLine1)}<br/>
          ${order.shippingAddress?.addressLine2 ? esc(order.shippingAddress.addressLine2) + "<br/>" : ""}
          ${esc(order.shippingAddress?.city)}, ${esc(order.shippingAddress?.state)} - ${esc(order.shippingAddress?.pincode)}<br/>
          Phone: ${esc(order.shippingAddress?.phone)}`;

/* Summary of taxable value and GST by line type (tea, shipping). */
const taxSummaryHtml = (order) => {
  const t = orderTax(order);
  const rows = [
    ["Tea (HSN 0902)", t.goodsTaxable, t.goodsGst, t.goodsRate],
    ...(Number(order.shippingAmount) > 0 ? [[t.legacy ? "Shipping" : "Shipping charges", t.shippingTaxable, t.shippingGst, t.shippingRate]] : []),
  ];
  const head = t.intraState
    ? "<th>Supply</th><th class='text-right'>Taxable value</th><th class='text-right'>CGST</th><th class='text-right'>SGST</th><th class='text-right'>Total GST</th>"
    : "<th>Supply</th><th class='text-right'>Taxable value</th><th class='text-right'>IGST</th><th class='text-right'>Total GST</th>";
  const body = rows
    .map(([label, taxable, gst, rate]) => {
      const p = gstParts(gst, t.intraState);
      const cells = t.intraState
        ? `<td class="text-right">${inr(p.cgst)}<br/><small>@ ${rate / 2}%</small></td><td class="text-right">${inr(p.sgst)}<br/><small>@ ${rate / 2}%</small></td>`
        : `<td class="text-right">${inr(p.igst)}<br/><small>@ ${rate}%</small></td>`;
      return `<tr><td>${label}</td><td class="text-right">${inr(taxable)}</td>${cells}<td class="text-right">${inr(gst)}</td></tr>`;
    })
    .join("");
  const tp = gstParts(t.totalGst, t.intraState);
  const totalCells = t.intraState
    ? `<td class="text-right">${inr(tp.cgst)}</td><td class="text-right">${inr(tp.sgst)}</td>`
    : `<td class="text-right">${inr(tp.igst)}</td>`;
  return `
      <table class="tax-table">
        <thead><tr>${head}</tr></thead>
        <tbody>${body}
          <tr class="tax-total"><td>Total</td><td class="text-right">${inr(t.totalTaxable)}</td>${totalCells}<td class="text-right">${inr(t.totalGst)}</td></tr>
        </tbody>
      </table>`;
};

const generateInvoiceHtml = (order) => {
  return `
    <div class="invoice-container">
      <div class="invoice-header">
        <div>
          <div class="logo">Ledo Valley</div>
          <div style="font-size: 14px; margin-top: 5px; color: #666;">Tax Invoice</div>
        </div>${SELLER_HTML}
      </div>

      <div class="bill-to-section">
        <div class="address-box">
          <div class="section-title">Bill To / Ship To</div>${buyerHtml(order)}
        </div>
        <div class="address-box" style="text-align: right;">
          <div class="section-title">Invoice Details</div>
          <strong>Invoice No: ${esc(order.invoice?.number || order.orderNumber)}</strong><br/>
          Invoice date: ${longDate(order.invoice?.date || order.payment?.paidAt || order.createdAt)}<br/>
          ${order.invoice?.number ? `Order No: ${esc(order.orderNumber)}<br/>` : ""}
          Payment: ${esc(order.payment?.method || "N/A")} (${esc(order.payment?.status || "PENDING")})<br/>
          Place of supply: ${esc(order.shippingAddress?.state || "-")}
        </div>
      </div>

      <table>
        <thead>
          <tr>
            <th>Description</th>
            <th class="text-right">HSN</th>
            <th class="text-right">Weight</th>
            <th class="text-right">Qty</th>
            <th class="text-right">Rate</th>
            <th class="text-right">Amount</th>
          </tr>
        </thead>
        <tbody>
          ${order.items.map(item => `
            <tr>
              <td><strong>${esc(item.productName)}</strong><br/><small style="color: #999">SKU: ${esc(item.variantSku)}</small></td>
              <td class="text-right">0902</td>
              <td class="text-right">${esc(item.weight?.value || "")}${esc(item.weight?.unit || "")}</td>
              <td class="text-right">${item.quantity}</td>
              <td class="text-right">₹${item.finalPrice?.toLocaleString("en-IN")}</td>
              <td class="text-right">₹${item.subtotal?.toLocaleString("en-IN")}</td>
            </tr>
          `).join("")}
        </tbody>
      </table>

      <div class="totals-section">
        <div class="totals-table">
          <div class="totals-row">
            <span>Items Subtotal</span>
            <span>₹${order.itemsTotal?.toLocaleString("en-IN")}</span>
          </div>
          ${order.discountAmount > 0 ? `
            <div class="totals-row" style="color: #c62828">
              <span>Discount${order.coupon?.code ? ` (${esc(order.coupon.code)})` : ""}</span>
              <span>-₹${order.discountAmount.toLocaleString("en-IN")}</span>
            </div>
          ` : ""}
          <div class="totals-row">
            <span>Shipping</span>
            <span>₹${(order.shippingAmount || 0).toLocaleString("en-IN")}</span>
          </div>
          ${order.codCharge > 0 ? `
            <div class="totals-row">
              <span>
                COD Charge<br/>
                <span style="font-size: 9px; color: #666;">(Inclusive of 5% GST)</span>
              </span>
              <span>₹${order.codCharge.toLocaleString("en-IN")}</span>
            </div>
          ` : ""}
          <div class="totals-row grand-total">
            <span>Total Amount</span>
            <span>₹${order.grandTotal?.toLocaleString("en-IN")}</span>
          </div>
          <div class="totals-row" style="font-size: 10px; color: #666; padding-top: 0;">
            <span>All amounts include GST</span><span></span>
          </div>
        </div>
      </div>

      <div class="section-title" style="margin-top: 10px;">GST summary</div>
      ${taxSummaryHtml(order)}

      <div class="footer">
        <strong>Terms & Conditions:</strong><br/>
        1. Returns and refunds as per our Returns &amp; Refund Policy at www.ledovalley.com.<br/>
        2. This is a computer generated invoice and does not require a physical signature.<br/>
        3. Prices include GST: tea (HSN 0902) and shipping charges at the rates shown above. Tax is not payable on reverse charge.<br/>
        <br/>
        <center>Thank you for shopping with Ledo Valley! We hope you enjoy your tea.</center>
      </div>
    </div>
  `;
};

/* GST credit note for a refund (full or part) of an invoiced order. */
const generateCreditNoteHtml = (order, note) => {
  const intraState = orderTax(order).intraState;
  const p = gstParts(note.gst, intraState);
  const taxRowsHtml = intraState
    ? `<div class="totals-row"><span>CGST</span><span>${inr(p.cgst)}</span></div>
          <div class="totals-row"><span>SGST</span><span>${inr(p.sgst)}</span></div>`
    : `<div class="totals-row"><span>IGST</span><span>${inr(p.igst)}</span></div>`;
  return `
    <div class="invoice-container">
      <div class="invoice-header">
        <div>
          <div class="logo">Ledo Valley</div>
          <div style="font-size: 14px; margin-top: 5px; color: #666;">Credit Note</div>
        </div>${SELLER_HTML}
      </div>

      <div class="bill-to-section">
        <div class="address-box">
          <div class="section-title">Issued To</div>${buyerHtml(order)}
        </div>
        <div class="address-box" style="text-align: right;">
          <div class="section-title">Credit Note Details</div>
          <strong>Credit Note No: ${esc(note.number)}</strong><br/>
          Date: ${longDate(note.date)}<br/>
          Against invoice: ${esc(order.invoice?.number || order.orderNumber)}<br/>
          Invoice date: ${longDate(order.invoice?.date || order.createdAt)}<br/>
          Place of supply: ${esc(order.shippingAddress?.state || "-")}
        </div>
      </div>

      <table>
        <thead><tr><th>Reason</th><th class="text-right">Amount refunded</th></tr></thead>
        <tbody><tr><td>${esc(note.reason)}</td><td class="text-right">${inr(note.amount)}</td></tr></tbody>
      </table>

      <div class="totals-section">
        <div class="totals-table">
          <div class="totals-row"><span>Taxable value</span><span>${inr(note.taxable)}</span></div>
          ${taxRowsHtml}
          <div class="totals-row grand-total"><span>Total credit</span><span>${inr(note.amount)}</span></div>
        </div>
      </div>

      <div class="footer">
        This credit note reduces the value and GST of the invoice above for the amount refunded.<br/>
        This is a computer generated document and does not require a physical signature.
      </div>
    </div>
  `;
};

const getBaseHtmlWrapper = (content) => {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <style>
        body { font-family: 'Helvetica Neue', 'Helvetica', Helvetica, Arial, sans-serif; color: #333; margin: 0; padding: 40px; }
        .invoice-container { position: relative; }
        .invoice-header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 50px; border-bottom: 2px solid #0d4728; padding-bottom: 20px; }
        .logo { color: #0d4728; font-size: 28px; font-weight: bold; text-transform: uppercase; letter-spacing: 1px; }
        .company-info { text-align: right; font-size: 12px; line-height: 1.6; color: #666; }
        
        .bill-to-section { display: flex; justify-content: space-between; margin-bottom: 40px; }
        .section-title { font-size: 10px; font-weight: bold; text-transform: uppercase; color: #999; margin-bottom: 8px; }
        .address-box { font-size: 13px; line-height: 1.5; }
        
        table { width: 100%; border-collapse: collapse; margin-bottom: 30px; }
        th { background: #f9f9f9; text-align: left; padding: 12px; font-size: 11px; text-transform: uppercase; border-bottom: 1px solid #eee; color: #666; }
        td { padding: 12px; border-bottom: 1px solid #eee; font-size: 13px; }
        .text-right { text-align: right; }
        
        .totals-section { display: flex; justify-content: flex-end; }
        .totals-table { width: 250px; }
        .totals-row { display: flex; justify-content: space-between; padding: 8px 0; font-size: 13px; }
        .grand-total { border-top: 2px solid #0d4728; margin-top: 10px; padding-top: 10px; font-weight: bold; font-size: 18px; color: #0d4728; }
        
        .footer { margin-top: 100px; font-size: 10px; color: #999; line-height: 1.6; border-top: 1px solid #eee; padding-top: 20px; }
        .gst-badge { display: inline-block; padding: 4px 8px; background: #e8f5e9; color: #2e7d32; border-radius: 4px; font-size: 10px; font-weight: bold; margin-top: 5px; }
        .page-break { page-break-after: always; }
        .tax-table th, .tax-table td { padding: 6px 10px; font-size: 11px; }
        .tax-table small { color: #999; font-size: 9px; }
        .tax-total td { font-weight: bold; border-top: 1px solid #ccc; }
      </style>
    </head>
    <body>
      ${content}
    </body>
    </html>
  `;
};

/* ======================================================
   PDF RENDERING
   Starting Chromium is the slow part (several seconds), so one browser is
   kept open and shared by all invoice / credit note downloads, and closed
   after 2 minutes without use to free the server's memory. If it crashes,
   the next download starts a new one.
====================================================== */
const PDF_OPTIONS = {
  format: "A4",
  printBackground: true,
  margin: { top: "0px", right: "0px", bottom: "0px", left: "0px" },
};
const IDLE_CLOSE_MS = 2 * 60 * 1000;

let browserPromise = null;
let idleTimer = null;
let activeRenders = 0;

const launchBrowser = async () => {
  const isProd = process.env.NODE_ENV === "production";
  return puppeteer.launch({
    args: isProd ? chromium.args : ["--no-sandbox"],
    defaultViewport: isProd ? chromium.defaultViewport : null,
    executablePath: isProd ? await chromium.executablePath() : undefined,
    headless: isProd ? chromium.headless : true,
  });
};

const getBrowser = async () => {
  if (browserPromise) {
    const existing = await browserPromise.catch(() => null);
    if (existing && existing.connected) return existing;
    browserPromise = null;
  }
  const starting = launchBrowser();
  browserPromise = starting;
  const browser = await starting.catch((err) => {
    if (browserPromise === starting) browserPromise = null;
    throw err;
  });
  browser.on("disconnected", () => {
    if (browserPromise === starting) browserPromise = null;
  });
  return browser;
};

const scheduleIdleClose = () => {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (activeRenders > 0) return scheduleIdleClose();
    const closing = browserPromise;
    browserPromise = null;
    const browser = closing ? await closing.catch(() => null) : null;
    if (browser) await browser.close().catch(() => {});
  }, IDLE_CLOSE_MS);
  idleTimer.unref?.();
};

/* HTML → PDF buffer. Scripts are off: nothing in an order can run code here. */
const renderPdf = async (html) => {
  activeRenders++;
  clearTimeout(idleTimer);
  try {
    const browser = await getBrowser();
    const page = await browser.newPage();
    try {
      await page.setJavaScriptEnabled(false);
      // Everything is inline (no web fonts or images to wait for).
      await page.setContent(html, { waitUntil: "load" });
      return Buffer.from(await page.pdf(PDF_OPTIONS));
    } finally {
      await page.close().catch(() => {});
    }
  } finally {
    activeRenders--;
    scheduleIdleClose();
  }
};

export const generateInvoicePDF = async (order) =>
  renderPdf(getBaseHtmlWrapper(generateInvoiceHtml(order)));

export const generateBulkInvoicePDF = async (orders) => {
  // All invoices in one PDF, each starting on a new page.
  const contentHtml = orders
    .map((order, index) =>
      index < orders.length - 1
        ? generateInvoiceHtml(order) + '<div class="page-break"></div>'
        : generateInvoiceHtml(order)
    )
    .join("");
  return renderPdf(getBaseHtmlWrapper(contentHtml));
};

/* PDF for one credit note. */
export const generateCreditNotePDF = async (order, note) =>
  renderPdf(getBaseHtmlWrapper(generateCreditNoteHtml(order, note)));

/* For tests and previews. */
export const _invoiceHtml = generateInvoiceHtml;
export const _creditNoteHtml = generateCreditNoteHtml;

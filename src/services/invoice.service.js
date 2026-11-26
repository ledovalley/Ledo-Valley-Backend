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

export const generateInvoicePDF = async (order) => {
  const isProd = process.env.NODE_ENV === 'production';

  const browser = await puppeteer.launch({
    args: isProd ? chromium.args : ["--no-sandbox"],
    defaultViewport: isProd ? chromium.defaultViewport : null,
    executablePath: isProd ? await chromium.executablePath() : undefined,
    headless: isProd ? chromium.headless : true,
  });

  try {
    const page = await browser.newPage();
    // The invoice needs no scripts; keeping them off means nothing in an order can run code here.
    await page.setJavaScriptEnabled(false);
    const htmlContent = generateInvoiceHtml(order);
    const html = getBaseHtmlWrapper(htmlContent);

    await page.setContent(html, { waitUntil: "networkidle0" });

    const pdf = await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' }
    });

    return Buffer.from(pdf);
  } finally {
    await browser.close();
  }
};

export const generateBulkInvoicePDF = async (orders) => {
  const isProd = process.env.NODE_ENV === 'production';

  const browser = await puppeteer.launch({
    args: isProd ? chromium.args : ["--no-sandbox"],
    defaultViewport: isProd ? chromium.defaultViewport : null,
    executablePath: isProd ? await chromium.executablePath() : undefined,
    headless: isProd ? chromium.headless : true,
  });

  try {
    const page = await browser.newPage();
    // The invoice needs no scripts; keeping them off means nothing in an order can run code here.
    await page.setJavaScriptEnabled(false);
    
    // Generate HTML for all orders separated by page breaks
    const contentHtml = orders.map((order, index) => {
      const invoiceHtml = generateInvoiceHtml(order);
      // Add page break after every invoice EXCEPT the last one
      if (index < orders.length - 1) {
        return invoiceHtml + '<div class="page-break"></div>';
      }
      return invoiceHtml;
    }).join("");

    const html = getBaseHtmlWrapper(contentHtml);

    await page.setContent(html, { waitUntil: "networkidle0" });

    const pdf = await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' }
    });

    return Buffer.from(pdf);
  } finally {
    await browser.close();
  }
};


/* PDF for one credit note. */
export const generateCreditNotePDF = async (order, note) => {
  const isProd = process.env.NODE_ENV === "production";
  const browser = await puppeteer.launch({
    args: isProd ? chromium.args : ["--no-sandbox"],
    defaultViewport: isProd ? chromium.defaultViewport : null,
    executablePath: isProd ? await chromium.executablePath() : undefined,
    headless: isProd ? chromium.headless : true,
  });
  try {
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setContent(getBaseHtmlWrapper(generateCreditNoteHtml(order, note)), { waitUntil: "networkidle0" });
    const pdf = await page.pdf({ format: "A4", printBackground: true, margin: { top: "0px", right: "0px", bottom: "0px", left: "0px" } });
    return Buffer.from(pdf);
  } finally {
    await browser.close();
  }
};

/* For tests and previews. */
export const _invoiceHtml = generateInvoiceHtml;
export const _creditNoteHtml = generateCreditNoteHtml;

/*
 * GST on an order. All prices on the site INCLUDE GST, so the tax is
 * worked backwards from each amount:  taxable = amount / (1 + rate),
 * GST = amount − taxable.
 *
 *   Tea (HSN 0902)      → the GST % from admin Settings (5%)
 *   Shipping charges    → SHIPPING_GST_PERCENT (default 5%)
 *
 * The coupon discount reduces the tea's taxable value.
 * Delivery in Assam (our state) → CGST + SGST (half each); elsewhere → IGST.
 */

export const HOME_STATE = "Assam";
export const TEA_HSN = "0902";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const shippingGstRate = () => {
  const v = Number(process.env.SHIPPING_GST_PERCENT);
  return Number.isFinite(v) && v >= 0 ? v : 5;
};

const split = (gross, rate) => {
  const taxable = r2(gross / (1 + rate / 100));
  return { taxable, gst: r2(gross - taxable) };
};

/* Calculated once at checkout and stored on the order (order.tax). */
export const computeOrderTax = ({ itemsTotal, discountAmount = 0, shippingAmount = 0, goodsRate, state }) => {
  const goodsGross = r2(Number(itemsTotal) - Number(discountAmount));
  const shipRate = shippingGstRate();
  const goods = split(goodsGross, Number(goodsRate) || 0);
  const shipping = split(Number(shippingAmount) || 0, shipRate);
  const intraState = isIntraState(state);

  return {
    goodsRate: Number(goodsRate) || 0,
    goodsTaxable: goods.taxable,
    goodsGst: goods.gst,
    shippingRate: shipRate,
    shippingTaxable: shipping.taxable,
    shippingGst: shipping.gst,
    totalTaxable: r2(goods.taxable + shipping.taxable),
    totalGst: r2(goods.gst + shipping.gst),
    intraState,
  };
};

export const isIntraState = (state) => String(state || "").trim().toLowerCase() === HOME_STATE.toLowerCase();

/*
 * Tax figures for any order, including ones placed before order.tax
 * existed (then only the tea's GST was recorded, in gstAmount).
 */
export const orderTax = (order) => {
  if (order?.tax?.totalGst !== undefined && order?.tax?.totalGst !== null) return order.tax;
  const goodsGst = r2(order?.gstAmount);
  const goodsGross = r2(Number(order?.itemsTotal || 0) - Number(order?.discountAmount || 0));
  const shippingGross = r2(order?.shippingAmount);
  return {
    goodsRate: 5,
    goodsTaxable: r2(goodsGross - goodsGst),
    goodsGst,
    shippingRate: 0,
    shippingTaxable: shippingGross,
    shippingGst: 0,
    totalTaxable: r2(goodsGross - goodsGst + shippingGross),
    totalGst: goodsGst,
    intraState: isIntraState(order?.shippingAddress?.state),
    legacy: true,
  };
};

/* CGST / SGST / IGST for a GST amount. */
export const gstParts = (gst, intraState) => {
  const g = r2(gst);
  if (intraState) {
    const cgst = r2(g / 2);
    return { cgst, sgst: r2(g - cgst), igst: 0 };
  }
  return { cgst: 0, sgst: 0, igst: g };
};

/* Indian financial year for a date (India time): 2026-27 runs 1 Apr 2026 – 31 Mar 2027. */
export const financialYear = (date = new Date()) => {
  const ist = new Date(new Date(date).getTime() + 5.5 * 3600 * 1000);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
};

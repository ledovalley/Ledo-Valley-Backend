import Product from "../models/Product.js";
import Order from "../models/Order.js";
import Settings from "../models/Settings.js";

/*
 * Stock overview: every pack of every tea (archived teas left out), with
 * units sold in the last 30 days and roughly how many days the stock lasts
 * at that pace. Used by the admin Stock page and the 8 AM summary.
 */

const PAID = ["SUCCESS", "REFUND_PENDING", "REFUNDED"];

export const getLowStockThreshold = async () => {
  const s = await Settings.findOne().select("lowStockThreshold").lean();
  return Number.isFinite(s?.lowStockThreshold) ? s.lowStockThreshold : 10;
};

export const stockOverview = async (now = new Date()) => {
  const since = new Date(now.getTime() - 30 * 24 * 3600 * 1000);

  const [products, sold, threshold] = await Promise.all([
    Product.find({ status: { $ne: "ARCHIVED" } })
      .select("name slug status variants._id variants.variantSku variants.weight variants.stock variants.status variants.availability variants.finalPrice variants.costPrice variants.images")
      .lean(),
    Order.aggregate([
      { $match: { "payment.status": { $in: PAID }, "payment.paidAt": { $gte: since } } },
      { $unwind: "$items" },
      { $group: { _id: "$items.variantId", units: { $sum: "$items.quantity" } } },
    ]),
    getLowStockThreshold(),
  ]);

  const soldBy = new Map(sold.map((s) => [String(s._id), s.units]));

  const rows = [];
  for (const p of products) {
    for (const v of p.variants || []) {
      const sold30 = soldBy.get(String(v._id)) || 0;
      const perDay = sold30 / 30;
      const onSale = p.status === "ACTIVE" && v.status === "ACTIVE";
      rows.push({
        productId: p._id,
        productName: p.name,
        productStatus: p.status,
        variantId: v._id,
        sku: v.variantSku || "",
        weight: v.weight ? `${v.weight.value} ${v.weight.unit}` : "",
        stock: Number(v.stock) || 0,
        variantStatus: v.status,
        onSale,
        price: v.finalPrice,
        costPrice: v.costPrice ?? null,
        image: v.images?.[0]?.url || null,
        sold30,
        daysLeft: perDay > 0 ? Math.floor((Number(v.stock) || 0) / perDay) : null,
        low: onSale && (Number(v.stock) || 0) <= threshold,
      });
    }
  }

  // Most urgent first: on-sale packs, lowest stock.
  rows.sort((a, b) => Number(b.onSale) - Number(a.onSale) || a.stock - b.stock || a.productName.localeCompare(b.productName));
  return { threshold, rows };
};

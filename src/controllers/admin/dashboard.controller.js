import Order from "../../models/Order.js";
import Product from "../../models/Product.js";
import Customer from "../../models/Customer.js";
import ContactInquiry from "../../models/ContactInquiry.js";
import Settings from "../../models/Settings.js";
import { orderTax } from "../../utils/gst.js";

/*
 * GET /api/admin/dashboard/stats?range=1d|7d|30d|90d
 *
 * Every figure is for the chosen period (India time) and counts only
 * orders that were actually PAID (by payment date):
 *   orders       paid orders, not counting fully refunded ones
 *   revenue      money received, minus refunds
 *   teaSales     tea sales excluding GST (after discounts), minus refunds
 *   profit       teaSales minus the cost price of the tea
 *                (cost counts once tea has left: an order cancelled and
 *                refunded before shipping costs nothing)
 *   gst          GST collected (tea + shipping), minus refunded GST
 * Each figure also comes for the previous period of the same length, for
 * the "vs previous" change.
 *
 * Plus "To do" counts (always current, not tied to the period).
 */

const DAY = 24 * 60 * 60 * 1000;
const IST_OFFSET = 5.5 * 60 * 60 * 1000;
const PAID = ["SUCCESS", "REFUND_PENDING", "REFUNDED"];
const SHIPPED_STATES = ["SHIPPED", "DELIVERED", "RETURN_REQUESTED", "RETURN_APPROVED", "RETURN_REJECTED", "RETURNED"];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/* Midnight India time at the start of the day containing `date`. */
const startOfIstDay = (date) => {
  const ist = new Date(date.getTime() + IST_OFFSET);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET);
};

const periodFor = (range, now = new Date()) => {
  const days = { "1d": 1, "7d": 7, "30d": 30, "90d": 90 }[range] || 30;
  const to = now;
  const from = new Date(startOfIstDay(now).getTime() - (days - 1) * DAY); // "1d" = today
  const prevFrom = new Date(from.getTime() - days * DAY);
  return { days, from, to, prevFrom, prevTo: from };
};

/* How much of this order has been (or is being) refunded. */
const refundedOf = (o) => {
  const total = Number(o.grandTotal) || 0;
  if (o.payment?.status === "REFUND_PENDING") return total;
  if (o.payment?.status !== "REFUNDED") return 0;
  const notes = (o.creditNotes || []).reduce((s, n) => s + (Number(n.amount) || 0), 0);
  return Math.min(total, notes || Number(o.returnInfo?.refundAmount) || total);
};

const wasShipped = (o) =>
  !!o.shipping?.shippedAt || SHIPPED_STATES.includes(o.status) || (o.status === "REFUNDED" && !!o.shipping?.awbCode);

const summarise = (orders) => {
  let revenue = 0, teaSales = 0, cost = 0, gst = 0, refunds = 0, missingCost = 0, count = 0;

  for (const o of orders) {
    const total = Number(o.grandTotal) || 0;
    const refunded = refundedOf(o);
    const kept = total > 0 ? Math.max(0, 1 - refunded / total) : 0;
    const tax = orderTax(o);

    if (kept > 0) count += 1; // fully refunded orders don't count as sales
    revenue += total - refunded;
    refunds += refunded;
    teaSales += (Number(tax.goodsTaxable) || 0) * kept;
    gst += (Number(tax.totalGst) || 0) * kept;

    // Tea that left (or will leave) the warehouse costs money even if refunded later.
    const fullyRefundedBeforeShipping = kept === 0 && !wasShipped(o);
    // Returned to us and put back in stock: the tea wasn't used up.
    const backInStock = o.status === "RETURNED" && o.rto?.restocked;
    if (!fullyRefundedBeforeShipping && !backInStock) {
      for (const item of o.items || []) {
        if (item.costPrice === undefined || item.costPrice === null) missingCost += 1;
        cost += (Number(item.costPrice) || 0) * (Number(item.quantity) || 0);
      }
    }
  }

  return {
    orders: count,
    revenue: r2(revenue),
    teaSales: r2(teaSales),
    cost: r2(cost),
    profit: r2(teaSales - cost),
    gst: r2(gst),
    refunds: r2(refunds),
    averageOrder: count ? r2(revenue / count) : 0,
    itemsWithoutCost: missingCost,
  };
};

const paidOrdersBetween = (from, to) =>
  Order.find({ "payment.status": { $in: PAID }, "payment.paidAt": { $gte: from, $lt: to } })
    .select("rto grandTotal itemsTotal discountAmount shippingAmount gstAmount tax payment status shipping.shippedAt shipping.awbCode returnInfo.refundAmount creditNotes items.productName items.quantity items.subtotal items.costPrice shippingAddress.state customerSnapshot.name orderNumber createdAt")
    .lean();

/* Low-stock packs (shared with the Stock page and the 8 AM summary). */
export const countLowStock = async (threshold) => {
  const [row] = await Product.aggregate([
    { $match: { status: "ACTIVE" } },
    { $unwind: "$variants" },
    { $match: { "variants.status": "ACTIVE", "variants.stock": { $lte: threshold } } },
    { $count: "n" },
  ]);
  return row?.n || 0;
};

export const getDashboardStats = async (req, res, next) => {
  try {
    const range = ["1d", "7d", "30d", "90d"].includes(req.query.range) ? req.query.range : "30d";
    const p = periodFor(range);
    const settings = (await Settings.findOne().lean()) || {};
    const lowStockThreshold = Number.isFinite(settings.lowStockThreshold) ? settings.lowStockThreshold : 10;

    const [
      current,
      previous,
      newCustomers,
      totalCustomers,
      totalProducts,
      toPack,
      awaitingPickup,
      needsAttention,
      returnRequests,
      refundsToProcess,
      newEnquiries,
      lowStock,
    ] = await Promise.all([
      paidOrdersBetween(p.from, p.to),
      paidOrdersBetween(p.prevFrom, p.prevTo),
      Customer.countDocuments({ createdAt: { $gte: p.from, $lt: p.to } }),
      Customer.countDocuments(),
      Product.countDocuments({ status: "ACTIVE" }),
      Order.countDocuments({ status: "PAYMENT_SUCCESS" }),
      Order.countDocuments({ status: "READY_TO_SHIP" }),
      Order.countDocuments({
        attentionNote: { $exists: true, $nin: [null, ""] },
        status: { $nin: ["DELIVERED", "REFUNDED"] },
      }),
      Order.countDocuments({ status: "RETURN_REQUESTED" }),
      Order.countDocuments({ status: "CANCELLED", "payment.status": "REFUND_PENDING" }),
      ContactInquiry.countDocuments({ status: "PENDING", spam: { $ne: true } }),
      countLowStock(lowStockThreshold),
    ]);

    const stats = summarise(current);
    const prevStats = summarise(previous);

    /* Chart: by India-time hour (today) or day. */
    const buckets = new Map();
    const label = (d) => {
      const ist = new Date(new Date(d).getTime() + IST_OFFSET).toISOString();
      return range === "1d" ? `${ist.slice(11, 13)}:00` : ist.slice(0, 10);
    };
    if (range === "1d") {
      const nowHour = Number(label(new Date()).slice(0, 2));
      for (let h = 0; h <= nowHour; h++) buckets.set(`${String(h).padStart(2, "0")}:00`, { revenue: 0, orders: 0 });
    } else {
      for (let t = p.from.getTime(); t < p.to.getTime(); t += DAY) buckets.set(label(new Date(t)), { revenue: 0, orders: 0 });
    }
    for (const o of current) {
      const key = label(o.payment.paidAt);
      const b = buckets.get(key) || { revenue: 0, orders: 0 };
      b.revenue = r2(b.revenue + (Number(o.grandTotal) || 0) - refundedOf(o));
      b.orders += 1;
      buckets.set(key, b);
    }
    const comparisonChart = [...buckets.entries()].map(([date, v]) => ({ date, ...v }));

    /* Top products by units, from orders that weren't fully refunded. */
    const top = new Map();
    for (const o of current) {
      if (refundedOf(o) >= Number(o.grandTotal)) continue;
      for (const item of o.items || []) {
        const t = top.get(item.productName) || { name: item.productName, totalSold: 0, revenue: 0 };
        t.totalSold += Number(item.quantity) || 0;
        t.revenue = r2(t.revenue + (Number(item.subtotal) || 0));
        top.set(item.productName, t);
      }
    }
    const topProducts = [...top.values()].sort((a, b) => b.totalSold - a.totalSold).slice(0, 5);

    /* Latest paid orders. */
    const recentOrders = [...current]
      .sort((a, b) => new Date(b.payment.paidAt) - new Date(a.payment.paidAt))
      .slice(0, 6)
      .map((o) => ({
        _id: o._id,
        orderNumber: o.orderNumber,
        customerName: o.customerSnapshot?.name || "Customer",
        total: o.grandTotal,
        status: o.status,
        date: o.payment.paidAt,
        itemsCount: (o.items || []).reduce((acc, i) => acc + (Number(i.quantity) || 0), 0),
      }));

    res.status(200).json({
      success: true,
      range,
      period: { from: p.from, to: p.to },
      stats: {
        ...stats,
        // Old field names, kept for older admin builds.
        totalRevenue: stats.revenue,
        totalProfit: stats.profit,
        totalOrders: stats.orders,
        newCustomers,
        totalCustomers,
        totalProducts,
      },
      previous: prevStats,
      todo: {
        toPack,
        awaitingPickup,
        needsAttention,
        returnRequests,
        refundsToProcess,
        newEnquiries,
        lowStock,
        lowStockThreshold,
      },
      salesChart: comparisonChart.map(({ date, revenue }) => ({ date, revenue })),
      comparisonChart,
      topProducts,
      recentOrders,
    });
  } catch (error) {
    next(error);
  }
};

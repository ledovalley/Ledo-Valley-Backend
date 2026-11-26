import Order from "../../models/Order.js";

/*
 * GET /admin/insights
 * Who buys, how often they come back, what they start with and where they
 * are. Based on paid orders (refunds taken off; fully refunded orders left out).
 */

const PAID = ["SUCCESS", "REFUND_PENDING", "REFUNDED"];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DAY = 86400000;
const istMonth = (d) => new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 7);

const refundedOf = (o) => {
  const total = Number(o.grandTotal) || 0;
  if (o.payment?.status === "REFUND_PENDING") return total;
  if (o.payment?.status !== "REFUNDED") return 0;
  const notes = (o.creditNotes || []).reduce((s, n) => s + (Number(n.amount) || 0), 0);
  return Math.min(total, notes || Number(o.returnInfo?.refundAmount) || total);
};

const median = (arr) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/* Pure: the figures from a list of paid orders (oldest first). Exported for tests. */
export const computeInsights = (orders, now = new Date()) => {
  const kept = orders
    .map((o) => ({ ...o, net: r2((Number(o.grandTotal) || 0) - refundedOf(o)), at: new Date(o.payment?.paidAt || o.createdAt) }))
    .filter((o) => o.net > 0)
    .sort((a, b) => a.at - b.at);

  /* ---- per customer ---- */
  const byCustomer = new Map();
  for (const o of kept) {
    const id = String(o.customerId);
    const c = byCustomer.get(id) || { id, name: "", email: "", phone: "", orders: [], spend: 0 };
    c.orders.push(o);
    c.spend += o.net;
    c.name = o.customerSnapshot?.name || c.name;
    c.email = o.customerSnapshot?.email || c.email;
    c.phone = o.customerSnapshot?.phone || c.phone;
    byCustomer.set(id, c);
  }
  const customers = [...byCustomer.values()];
  const repeaters = customers.filter((c) => c.orders.length >= 2);
  const gaps = repeaters.map((c) => (c.orders[1].at - c.orders[0].at) / DAY);
  // Only customers whose first order is 60+ days old have had a fair chance to come back.
  const settled = customers.filter((c) => now - c.orders[0].at >= 60 * DAY);
  const settledBack = settled.filter((c) => c.orders.length >= 2 && (c.orders[1].at - c.orders[0].at) / DAY <= 60);

  /* ---- first orders: what people start with ---- */
  const firstTeas = new Map();
  const nextTeas = new Map();
  for (const c of customers) {
    for (const i of c.orders[0].items || []) {
      const t = firstTeas.get(i.productName) || { name: i.productName, customers: 0, cameBack: 0 };
      t.customers += 1;
      if (c.orders.length >= 2) t.cameBack += 1;
      firstTeas.set(i.productName, t);
    }
    if (c.orders[1]) {
      for (const i of c.orders[1].items || []) nextTeas.set(i.productName, (nextTeas.get(i.productName) || 0) + 1);
    }
  }

  /* ---- states ---- */
  const states = new Map();
  for (const o of kept) {
    const name = String(o.shippingAddress?.state || "Unknown").trim() || "Unknown";
    const s = states.get(name) || { state: name, orders: 0, revenue: 0, customers: new Set() };
    s.orders += 1;
    s.revenue += o.net;
    s.customers.add(String(o.customerId));
    states.set(name, s);
  }

  /* ---- last 12 months ---- */
  const months = [];
  const nowIst = new Date(now.getTime() + 5.5 * 3600 * 1000);
  for (let k = 11; k >= 0; k--) {
    const d = new Date(Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth() - k, 1));
    months.push({ month: d.toISOString().slice(0, 7), orders: 0, revenue: 0, newCustomers: 0, returningOrders: 0 });
  }
  const monthIdx = Object.fromEntries(months.map((m, i) => [m.month, i]));
  for (const c of customers) {
    c.orders.forEach((o, n) => {
      const i = monthIdx[istMonth(o.at)];
      if (i === undefined) return;
      months[i].orders += 1;
      months[i].revenue += o.net;
      if (n === 0) months[i].newCustomers += 1;
      else months[i].returningOrders += 1;
    });
  }

  const totalRevenue = kept.reduce((s, o) => s + o.net, 0);
  return {
    summary: {
      customers: customers.length,
      repeatCustomers: repeaters.length,
      repeatRate: customers.length ? r2((repeaters.length / customers.length) * 100) : 0,
      cameBackWithin60Days: settled.length ? r2((settledBack.length / settled.length) * 100) : null,
      medianDaysToSecondOrder: gaps.length ? Math.round(median(gaps)) : null,
      ordersPerCustomer: customers.length ? r2(kept.length / customers.length) : 0,
      averageOrder: kept.length ? r2(totalRevenue / kept.length) : 0,
      revenueFromRepeat: totalRevenue ? r2((repeaters.reduce((s, c) => s + c.orders.slice(1).reduce((t, o) => t + o.net, 0), 0) / totalRevenue) * 100) : 0,
    },
    topCustomers: customers
      .sort((a, b) => b.spend - a.spend)
      .slice(0, 15)
      .map((c) => ({
        id: c.id,
        name: c.name,
        email: c.email,
        phone: c.phone,
        orders: c.orders.length,
        spend: r2(c.spend),
        firstOrder: c.orders[0].at,
        lastOrder: c.orders[c.orders.length - 1].at,
      })),
    firstOrderTeas: [...firstTeas.values()]
      .sort((a, b) => b.customers - a.customers)
      .slice(0, 10)
      .map((t) => ({ ...t, cameBackRate: t.customers ? r2((t.cameBack / t.customers) * 100) : 0 })),
    secondOrderTeas: [...nextTeas.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, customers]) => ({ name, customers })),
    states: [...states.values()]
      .map((s) => ({ state: s.state, orders: s.orders, customers: s.customers.size, revenue: r2(s.revenue), averageOrder: r2(s.revenue / s.orders) }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 15),
    months: months.map((m) => ({ ...m, revenue: r2(m.revenue), averageOrder: m.orders ? r2(m.revenue / m.orders) : 0 })),
  };
};

export const getInsights = async (req, res) => {
  try {
    const orders = await Order.find({ "payment.status": { $in: PAID } })
      .select("customerId customerSnapshot grandTotal payment.status payment.paidAt createdAt creditNotes returnInfo.refundAmount shippingAddress.state items.productName")
      .lean();
    res.json(computeInsights(orders));
  } catch (error) {
    console.error("INSIGHTS ERROR:", error);
    res.status(500).json({ message: "Couldn't load insights." });
  }
};

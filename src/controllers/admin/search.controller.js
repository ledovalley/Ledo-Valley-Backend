import Order from "../../models/Order.js";
import Customer from "../../models/Customer.js";
import Product from "../../models/Product.js";
import { escapeRegex } from "../../utils/orderHelpers.js";

/*
 * GET /admin/search?q=...
 * One box for everything: orders (number, invoice, tracking number, the
 * customer's name / phone / email on the order), customers and teas.
 */
export const globalSearch = async (req, res) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 60) : "";
    if (q.length < 2) return res.json({ orders: [], customers: [], products: [] });

    const rx = { $regex: escapeRegex(q), $options: "i" };
    const digits = q.replace(/\D/g, "");
    // Phone numbers: match on the last digits whatever the formatting (+91, spaces).
    const phoneRx = digits.length >= 4 ? { $regex: escapeRegex(digits.slice(-10)) } : null;

    const orderOr = [
      { orderNumber: rx },
      { "invoice.number": rx },
      { "shipping.awbCode": rx },
      { "customerSnapshot.name": rx },
      { "customerSnapshot.email": rx },
    ];
    if (phoneRx) orderOr.push({ "customerSnapshot.phone": phoneRx }, { "shippingAddress.phone": phoneRx });

    const customerOr = [{ name: rx }, { email: rx }];
    if (phoneRx) customerOr.push({ phone: phoneRx });

    const [orders, customers, products] = await Promise.all([
      Order.find({ $or: orderOr })
        .sort({ createdAt: -1 })
        .limit(8)
        .select("orderNumber createdAt status grandTotal customerSnapshot.name customerSnapshot.phone shipping.awbCode invoice.number")
        .lean(),
      Customer.find({ $or: customerOr }).sort({ createdAt: -1 }).limit(5).select("name email phone").lean(),
      Product.find({ $or: [{ name: rx }, { "variants.variantSku": rx }] })
        .limit(5)
        .select("name status variants.variantSku variants.weight")
        .lean(),
    ]);

    res.json({
      orders: orders.map((o) => ({
        id: o._id,
        orderNumber: o.orderNumber,
        date: o.createdAt,
        status: o.status,
        total: o.grandTotal,
        name: o.customerSnapshot?.name || "",
        phone: o.customerSnapshot?.phone || "",
        awb: o.shipping?.awbCode || "",
        invoice: o.invoice?.number || "",
      })),
      customers: customers.map((c) => ({ id: c._id, name: c.name || "", email: c.email || "", phone: c.phone || "" })),
      products: products.map((p) => ({
        id: p._id,
        name: p.name,
        status: p.status,
        packs: (p.variants || []).map((v) => `${v.weight?.value ?? ""}${v.weight?.unit ?? ""}`).filter(Boolean).join(", "),
      })),
    });
  } catch (error) {
    console.error("ADMIN SEARCH ERROR:", error);
    res.status(500).json({ message: "Search failed. Please try again." });
  }
};

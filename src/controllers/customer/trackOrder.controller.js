import Order from "../../models/Order.js";

/*
 * POST /api/public/track-order  { orderNumber, phone }
 * "Track my order" without logging in. The order number and the phone number
 * on the order must both match. Only what's needed to follow the parcel is
 * returned: status, dates, teas, courier, tracking. No address, email or
 * payment details.
 */
const NOT_FOUND = "We couldn't find an order with that order number and phone number. Please check both and try again.";

const last10 = (v) => String(v || "").replace(/\D/g, "").slice(-10);

export const trackOrder = async (req, res) => {
  try {
    const orderNumber = String(req.body?.orderNumber || "")
      .trim()
      .replace(/^#/, "")
      .toUpperCase()
      .slice(0, 20);
    const phone = last10(req.body?.phone);

    if (!orderNumber || phone.length !== 10) {
      return res.status(400).json({ message: "Please enter your order number and the 10-digit phone number used for the order." });
    }

    const order = await Order.findOne({ orderNumber })
      .select("orderNumber status createdAt items shipping payment.status payment.paidAt shippingAddress.phone shippingAddress.city shippingAddress.pincode customerSnapshot.phone grandTotal")
      .lean();

    const phones = [order?.shippingAddress?.phone, order?.customerSnapshot?.phone].map(last10);
    if (!order || !phones.includes(phone)) {
      return res.status(404).json({ message: NOT_FOUND });
    }

    const s = order.shipping || {};
    res.json({
      orderNumber: order.orderNumber,
      status: order.status,
      createdAt: order.createdAt,
      paid: ["SUCCESS", "REFUND_PENDING", "REFUNDED"].includes(order.payment?.status),
      paidAt: order.payment?.paidAt || null,
      paymentStatus: order.payment?.status || null,
      grandTotal: order.grandTotal,
      deliverTo: [order.shippingAddress?.city, order.shippingAddress?.pincode].filter(Boolean).join(" "),
      items: (order.items || []).map((i) => ({
        productName: i.productName,
        weight: i.weight,
        quantity: i.quantity,
      })),
      shipping: {
        manual: !!s.manual,
        awbCode: s.awbCode || null,
        trackingUrl: s.trackingUrl || null,
        courierName: s.courierName || null,
        status: s.status || null,
        pickupScheduledAt: s.pickupScheduledAt || null,
        shippedAt: s.shippedAt || null,
        deliveredAt: s.deliveredAt || null,
        etd: s.etd || null,
        etdSource: s.etdSource || null,
        events: Array.isArray(s.events) ? s.events.slice(-30) : [],
      },
    });
  } catch (error) {
    console.error("TRACK ORDER ERROR:", error);
    res.status(500).json({ message: "Couldn't look up the order right now. Please try again." });
  }
};

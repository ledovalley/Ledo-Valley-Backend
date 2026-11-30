import mongoose from "mongoose";

/* =====================================================
   ORDER ITEM (SNAPSHOT)
===================================================== */
const orderItemSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },

    productName: {
      type: String,
      required: true,
    },

    productSlug: {
      type: String,
      required: true,
    },

    variantId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },

    variantSku: {
      type: String,
      required: true,
    },

    weight: {
      value: Number,
      unit: String,
    },

    image: {
      type: String,
      required: true,
    },

    dimensions: {
      length: Number,
      breadth: Number,
      height: Number,
      weight: Number,
    },

    quantity: {
      type: Number,
      required: true,
      min: 1,
    },

    price: {
      type: Number, // selling price at time of order
      required: true,
    },

    finalPrice: {
      type: Number, // discounted price at time of order
      required: true,
    },

    costPrice: {
      type: Number, // SNAPSHOT of purchase price for profit calculation
      required: false,
    },

    subtotal: {
      type: Number, // finalPrice * quantity
      required: true,
    },

    productUrl: {
      type: String,
    }
  },
  { _id: false }
);

/* =====================================================
   ADDRESS SNAPSHOT
===================================================== */
const addressSnapshotSchema = new mongoose.Schema(
  {
    name: String,
    phone: String,
    addressLine1: String,
    addressLine2: String,
    city: String,
    state: String,
    pincode: String,
  },
  { _id: false }
);

/* =====================================================
   COUPON SNAPSHOT
===================================================== */
const couponSnapshotSchema = new mongoose.Schema(
  {
    code: String,
    type: {
      type: String,
      enum: ["PERCENT", "FLAT"],
    },
    value: Number,
    discountAmount: Number,
  },
  { _id: false }
);

/* =====================================================
   PAYMENT SECTION
===================================================== */
const paymentSchema = new mongoose.Schema(
  {
    method: {
      type: String,
      default: "PAYU",
    },

    status: {
      type: String,
      enum: [
        "PENDING",
        "SUCCESS",
        "FAILED",
        "REFUND_PENDING",
        "REFUNDED",
      ],
      default: "PENDING",
    },

    transactionId: String,   // internal ID
    payuTxnId: String,
    payuPaymentId: String,

    paidAt: Date,

    failureReason: String,

    lastCheckedAt: Date, // last time the status was checked with PayU

    retryCount: {
      type: Number,
      default: 0,
    },
  },
  { _id: false }
);

/* =====================================================
   SHIPPING SECTION
===================================================== */
const shippingSchema = new mongoose.Schema(
  {
    shiprocketOrderId: String,
    shipmentId: String,
    awbCode: String,
    courierName: String,

    status: {
      type: String,
      default: null,
    },

    pickupScheduledAt: Date,
    shippedAt: Date,
    deliveredAt: Date,

    // Shipped outside Shiprocket (e.g. India Post when no Shiprocket courier serves the pincode).
    manual: { type: Boolean, default: false },
    trackingUrl: String,

    // When the Shiprocket label was last printed (so packing staff can see what's left).
    labelPrintedAt: Date,

    // Pickup date asked for when the pickup was booked again (YYYY-MM-DD).
    pickupDate: String,

    // AWBs replaced by "Change courier" (their late updates are ignored).
    previousAwbs: [String],

    // Expected delivery date: the courier's (from Shiprocket updates), or
    // our estimate when the pickup was booked. Shown to the customer.
    etd: Date,
    etdSource: { type: String, enum: ["courier", "estimate"] },

    // Courier updates for the customer's tracking timeline (latest 30).
    events: [
      {
        _id: false,
        at: Date,
        status: String,
        location: String,
      },
    ],
  },
  { _id: false }
);

/* =====================================================
   MAIN ORDER SCHEMA
===================================================== */
const orderSchema = new mongoose.Schema(
  {
    orderNumber: {
      type: String,
      unique: true,
      index: true,
    },

    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },

    customerSnapshot: {
      name: String,
      phone: String,
      email: String,
    },

    items: [orderItemSchema],

    shippingAddress: addressSnapshotSchema,

returnInfo: {
  requestedAt: Date,
  reason: String,
  status: {
    type: String,
    enum: [
      "NONE",
      "REQUESTED",
      "APPROVED",
      "REJECTED",
      "COMPLETED",
    ],
    default: "NONE",
  },
  refundAmount: Number,
  approvedAt: Date,
  rejectedAt: Date,
  rejectionReason: String,
  refundedAt: Date,
},

    /* ================= PRICE BREAKDOWN ================= */

    itemsTotal: {
      type: Number,
      required: true,
    },

    gstAmount: {
      type: Number,
      required: true,
    },

    shippingAmount: {
      type: Number,
      default: 0,
    },

    codCharge: {
      type: Number,
      default: 0,
    },

    discountAmount: {
      type: Number,
      default: 0,
    },

    grandTotal: {
      type: Number,
      required: true,
    },

    coupon: couponSnapshotSchema,

    cancellationReason: {
      type: String,
    },

    /* ================= STATUS ================= */

    status: {
      type: String,
      enum: [
        "PLACED",
        "PAYMENT_PENDING",
        "PAYMENT_FAILED",
        "PAYMENT_SUCCESS",
        "READY_TO_SHIP",
        "SHIPPED",
        "DELIVERED",
        "CANCELLED",
        "RETURN_REQUESTED",
        "RETURN_APPROVED",
        "RETURN_REJECTED",
        "REFUNDED",
        "RETURNED", // not accepted by the customer, came back to us (RTO)
      ],
      default: "PAYMENT_PENDING",
      index: true,
    },

    payment: paymentSchema,

    shipping: shippingSchema,

    // Who cancelled the order: decides what happens if a payment arrives later.
    cancelledBy: {
      type: String,
      enum: ["CUSTOMER", "ADMIN", "SYSTEM", null],
      default: null,
    },

    // Something staff should look at (late payment, stock shortfall, amount mismatch).
    attentionNote: String,

    // Placed with a friend's referral code: who gets the reward, and what happened to it.
    referral: {
      referrerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer" },
      code: String,
      rewardCouponCode: String,
      rewardIssuedAt: Date,
      rewardSkippedReason: String,
    },

    // Returned to origin (RTO): the customer didn't accept the parcel.
    rto: {
      startedAt: Date, // courier reported the return
      backAt: Date, // parcel reached us (RTO delivered, or marked by staff)
      closedAt: Date, // staff clicked "Returned to us"
      restocked: Boolean,
      refundAmount: Number,
    },

    // When the "How was your tea?" email was sent (once per order).
    reviewRequestSentAt: { type: Date, default: null },

    /* ---------- GST ---------- */
    // Tax worked out at checkout (all prices include GST). See utils/gst.js.
    tax: {
      goodsRate: Number,
      goodsTaxable: Number,
      goodsGst: Number,
      shippingRate: Number,
      shippingTaxable: Number,
      shippingGst: Number,
      totalTaxable: Number,
      totalGst: Number,
      intraState: Boolean,
    },

    // GST invoice number, given when the payment succeeds (LV000813: continues the old series).
    invoice: {
      number: String,
      date: Date,
      financialYear: String,
    },

    // One per refund of an invoiced order (CN/2026-27/00001).
    creditNotes: [
      {
        _id: false,
        number: String,
        date: Date,
        amount: Number,
        taxable: Number,
        gst: Number,
        reason: String,
      },
    ],

    /* ---------- Staff only (never sent to customers) ---------- */
    // Notes staff leave on the order ("customer called, wants it by Friday").
    notes: [
      {
        text: { type: String, maxlength: 1000 },
        at: { type: Date, default: Date.now },
        by: String,
      },
    ],

    // What happened to the order and who did it, oldest first (last 200 events).
    history: [
      {
        _id: false,
        at: { type: Date, default: Date.now },
        event: String,
        detail: String,
        by: String,
      },
    ],
  },
  {
    timestamps: true,
  }
);

import Counter from "./Counter.js";
/* =====================================================
   AUTO ORDER NUMBER GENERATION (SEQUENTIAL)
===================================================== */
orderSchema.pre("save", async function (next) {
  if (this.isNew) {
    try {
      // Order numbers: ORD100001, ORD100002, ...
      // The old "LV000..." numbers (counter "orderNumber") are now used only
      // for GST invoices, which continue that series without gaps (see
      // services/invoiceNumber.service.js). That counter must stay untouched.
      // No letter "A" in the prefix: PayU transaction ids are <order no>A<try>.
      const counter = await Counter.findOneAndUpdate(
        { id: "orderNumberORD" },
        { $inc: { seq: 1 } },
        { new: true, upsert: true }
      );
      this.orderNumber = `ORD${100000 + counter.seq}`;
    } catch (error) {
      next(error);
    }
  }
});

/* =====================================================
   INDEXES FOR PERFORMANCE
===================================================== */
orderSchema.index({ "customerSnapshot.email": 1 });
orderSchema.index({ createdAt: -1 });
orderSchema.index({ "payment.status": 1 });
// Shiprocket status updates look an order up by these (all parts of an $or
// need an index, or every update scans the whole orders collection).
orderSchema.index({ "shipping.shiprocketOrderId": 1 }, { sparse: true });
orderSchema.index({ "shipping.awbCode": 1 }, { sparse: true });
orderSchema.index({ "invoice.number": 1 }, { unique: true, partialFilterExpression: { "invoice.number": { $type: "string" } } });

export default mongoose.model("Order", orderSchema);

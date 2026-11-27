import mongoose from "mongoose";
import crypto from "crypto";
import Customer from "../../models/Customer.js";
import Product from "../../models/Product.js";
import Coupon from "../../models/Coupon.js";
import { customerCouponProblem } from "../../services/couponRules.service.js";
import { checkReferralCode } from "../../services/referral.service.js";
import { computeOrderTax } from "../../utils/gst.js";
import Order from "../../models/Order.js";
import Settings from "../../models/Settings.js";
import { historyEntry, logEvent } from "../../utils/orderHelpers.js";
import { env } from "../../config/env.js";
import { sendOrderConfirmationEmail } from "../../services/email.service.js";

/* ======================================================
   CREATE ORDER & INITIATE PAYMENT
====================================================== */
export const createCheckout = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const { addressId, couponCode } = req.body;
    const paymentMethod = "PAYU";

    const customer = await Customer.findById(req.customer.id).session(session);

    if (!customer) throw new Error("Customer not found");
    if (!customer.cart.length) throw new Error("Cart is empty");

    let appSettings = await Settings.findOne().session(session);
    if (!appSettings) {
      appSettings = new Settings(); // Default if empty
    }

    /* ============================
       ADDRESS VALIDATION
    ============================ */

    const address = customer.addresses.id(addressId);
    if (!address) throw new Error("Invalid address");

    /* ============================
       VALIDATE CART ITEMS
    ============================ */

    let itemsTotal = 0;
    const orderItems = [];
    const validCartItems = [];

    for (const cartItem of customer.cart) {
      const product = await Product.findById(cartItem.product).session(session);
      const variant = product?.variants.id(cartItem.variantId);

      if (
        !product ||
        product.status !== "ACTIVE" ||
        !variant ||
        variant.status !== "ACTIVE" ||
        !variant.availability
      ) {
        continue;
      }

      validCartItems.push({ cartItem, product, variant });
    }

    if (validCartItems.length !== customer.cart.length) {
      customer.cart = validCartItems.map(({ cartItem }) => ({
        product: cartItem.product,
        variantId: cartItem.variantId,
        quantity: cartItem.quantity,
        priceAtAdd: cartItem.priceAtAdd,
      }));

      await customer.save({ session });
      await session.commitTransaction();
      session.endSession();

      return res.status(400).json({
        message:
          validCartItems.length > 0
            ? "Some unavailable items were removed from your cart. Please try checkout again."
            : "Cart is empty. Unavailable items were removed.",
        cartUpdated: true,
      });
    }

    for (const { cartItem, product, variant } of validCartItems) {

      if (variant.stock < cartItem.quantity) {
        throw new Error(`Insufficient stock for ${product.name}`);
      }

      const subtotal = variant.finalPrice * cartItem.quantity;
      itemsTotal += subtotal;

      orderItems.push({
        productId: product._id,
        productName: product.name,
        productSlug: product.slug,
        variantId: variant._id,
        variantSku: variant.variantSku,
        image: variant.images?.[0]?.url || "",
        weight: variant.weight,
        dimensions: variant.dimensions,
        quantity: cartItem.quantity,
        price: variant.sellingPrice,
        costPrice: variant.costPrice,
        finalPrice: variant.finalPrice,
        subtotal,
      });
    }

    /* ============================
       COUPON VALIDATION
    ============================ */

    let discountAmount = 0;
    let couponSnapshot = null;
    let referral = null;

    const couponCodeText = typeof couponCode === "string" ? couponCode.trim().toUpperCase().slice(0, 40) : "";
    const coupon = couponCodeText ? await Coupon.findOne({ code: couponCodeText }).session(session) : null;

    if (couponCodeText && !coupon) {
      // Not a coupon: maybe a friend's referral code.
      const r = await checkReferralCode({
        code: couponCodeText,
        customerId: customer._id,
        itemsTotal,
        address,
        session,
      });
      if (r.problem) throw new Error(r.problem);
      discountAmount = r.discount;
      couponSnapshot = { code: couponCodeText, type: r.type, value: r.value, discountAmount };
      referral = { referrerId: r.referrer._id, code: couponCodeText };
    } else if (coupon) {
      if (coupon.status !== "ACTIVE") throw new Error("Coupon inactive");
      if (coupon.expiresAt < new Date()) throw new Error("Coupon expired");

      if (
        coupon.usageLimit !== null &&
        coupon.usedCount >= coupon.usageLimit
      ) {
        throw new Error("Coupon usage limit reached");
      }

      if (itemsTotal < coupon.minOrderAmount) {
        throw new Error(
          `Your item total needs to be ₹${coupon.minOrderAmount} or more for this coupon.`
        );
      }

      const ruleProblem = await customerCouponProblem(coupon, customer._id, session);
      if (ruleProblem) throw new Error(ruleProblem);

      if (coupon.type === "PERCENT") {
        discountAmount = (itemsTotal * coupon.value) / 100;
        if (coupon.maxDiscount) {
          discountAmount = Math.min(discountAmount, coupon.maxDiscount);
        }
      } else {
        discountAmount = coupon.value;
      }

      // Whole paise, never more than the tea total.
      discountAmount = Math.round(Math.min(discountAmount, itemsTotal) * 100) / 100;

      couponSnapshot = {
        code: coupon.code,
        type: coupon.type,
        value: coupon.value,
        discountAmount,
      };
    }

    /* ============================
       GST-INCLUSIVE TOTAL
    ============================ */

    const taxableAmount = itemsTotal - discountAmount;

    const shippingAmount = itemsTotal >= appSettings.freeShippingThreshold ? 0 : appSettings.flatShippingCharge;

    // GST on the tea and on the shipping charge (both included in the prices).
    const tax = computeOrderTax({
      itemsTotal,
      discountAmount,
      shippingAmount,
      goodsRate: appSettings.gstPercent,
      state: address.state,
    });
    const gstAmount = tax.totalGst;

    const grandTotal = Number(
      (taxableAmount + shippingAmount).toFixed(2)
    );

    if (grandTotal <= 0) {
      throw new Error("Invalid order total");
    }

    const existingPendingOrder = await Order.findOne({
      customerId: customer._id,
      status: "PAYMENT_PENDING",
    });

    if (existingPendingOrder) {
      // Auto-cancel the stale pending order. If its payment later turns out
      // to have succeeded, the PayU check restores it (cancelledBy SYSTEM).
      // Stock is only taken when a payment succeeds, so there is none to restore.
      existingPendingOrder.status = "CANCELLED";
      existingPendingOrder.cancelledBy = "SYSTEM";
      existingPendingOrder.payment.status = "FAILED";
      existingPendingOrder.payment.failureReason = "Superseded by new checkout attempt";
      logEvent(existingPendingOrder, "Order cancelled automatically", "The customer started a new checkout", "System");
      await existingPendingOrder.save({ session });
    }

    /* ============================
       CREATE NEW ORDER
    ============================ */

    const order = await Order.create(
      [
        {
          customerId: customer._id,
          customerSnapshot: {
            name: String(address.name || "").trim(),
            phone: address.phone,
            email: String(customer.email || "").trim(),
          },
          items: orderItems,
          shippingAddress: address.toObject(),
          itemsTotal,
          gstAmount,
          tax,
          shippingAmount,
          codCharge: 0,
          discountAmount,
          grandTotal,
          coupon: couponSnapshot,
          ...(referral ? { referral } : {}),
          status: "PAYMENT_PENDING",
          payment: { 
            status: "PENDING",
            method: paymentMethod
          },
          history: [
            historyEntry(
              "Order placed",
              `₹${Number(grandTotal).toFixed(2)}${couponSnapshot?.code ? `, coupon ${couponSnapshot.code}` : ""}`,
              "Customer"
            ),
          ],
        },
      ],
      { session }
    );

    /* ============================
       PAYU HASH (EXACT FORMAT)
    ============================ */

    const txnid = `${order[0].orderNumber}A0`;
    const PAYU_KEY = env.PAYU_KEY.trim();
    const PAYU_SALT = env.PAYU_SALT.trim();

    const amount = Number(grandTotal).toFixed(2);
    const firstname = String(
      address.name || customer.name || "Customer"
    ).trim();
    const email = String(customer.email || "").trim();

    if (!email || !customer.emailVerified) {
      throw new Error("A verified customer email is required for payment");
    }

    const hashString =
      PAYU_KEY +
      "|" +
      txnid +
      "|" +
      amount +
      "|Ledo Valley Order|" +
      firstname +
      "|" +
      email +
      "|||||||||||" + // 🔥 EXACT 11 pipes
      PAYU_SALT;

    const hash = crypto
      .createHash("sha512")
      .update(hashString)
      .digest("hex");

    await session.commitTransaction();
    session.endSession();

    return res.json({
      key: PAYU_KEY,
      txnid,
      amount,
      productinfo: "Ledo Valley Order",
      firstname,
      email,
      phone: address.phone,
      surl: `${env.BASE_URL}/api/payment/success`,
      furl: `${env.BASE_URL}/api/payment/failure`,
      hash,
    });

  } catch (error) {
    await session.abortTransaction();
    session.endSession();

    return res.status(400).json({
      message: error.message || "Checkout failed",
    });
  }
};

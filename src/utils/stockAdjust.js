import mongoose from "mongoose";
import Product from "../models/Product.js";

/*
 * Change one pack size's stock by `delta` (negative = sold, positive = put
 * back) in a single database step, so two orders paid at the same moment
 * can't both read "10" and both write "9". Stock never goes below 0, and the
 * pack's "available" flag is kept in step.
 *
 * Returns { before, after, product } or null if the product/pack is gone.
 */
export const adjustStock = async (productId, variantId, delta, session) => {
  const vid = new mongoose.Types.ObjectId(String(variantId));
  const opts = { arrayFilters: [{ "v._id": vid }], session };

  const product = await Product.findOneAndUpdate(
    { _id: productId, "variants._id": vid },
    { $inc: { "variants.$[v].stock": delta } },
    { ...opts, new: true, timestamps: false }
  );
  if (!product) return null;

  let variant = product.variants.id(vid);
  const before = variant.stock - delta;

  if (variant.stock < 0) {
    // Oversold: hold at 0 ($max only raises it, so a refill in between is kept).
    await Product.updateOne(
      { _id: productId },
      { $max: { "variants.$[v].stock": 0 } },
      { ...opts, timestamps: false }
    );
    variant.stock = 0;
  }

  const available = variant.stock > 0 && variant.status === "ACTIVE" && product.status === "ACTIVE";
  if (variant.availability !== available) {
    await Product.updateOne(
      { _id: productId },
      { $set: { "variants.$[v].availability": available } },
      { ...opts, timestamps: false }
    );
  }

  return { before, after: variant.stock, product };
};

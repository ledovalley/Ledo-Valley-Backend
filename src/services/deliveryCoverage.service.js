import Order from "../models/Order.js";
import { checkServiceability, itemsWeightKg } from "./shiprocket.service.js";
import { historyPush } from "../utils/orderHelpers.js";

/*
 * After an order is paid, check whether any Shiprocket courier delivers to
 * its pincode. If none does, leave a note on the order (shown in the admin,
 * the new-order email and the daily summary) so staff ship it by India Post
 * instead of finding out when "Book pickup" fails.
 *
 * Never blocks or fails anything: if Shiprocket can't be asked, nothing is noted.
 */
export const noteIfNoCourier = async (order) => {
  const pincode = order?.shippingAddress?.pincode;
  if (!pincode) return null;

  const result = await checkServiceability(pincode, itemsWeightKg(order.items));
  if (result.serviceable !== false || result.reason !== "no_courier") return null;

  const note = `No Shiprocket courier delivers to pincode ${pincode}. Send it by India Post: click "Ship this order" and choose another way.`;
  const combined = [order.attentionNote, note].filter(Boolean).join(" ");

  await Order.updateOne(
    { _id: order._id },
    { $set: { attentionNote: combined }, $push: historyPush("Needs attention", note, "System") }
  );
  order.attentionNote = combined;
  return note;
};

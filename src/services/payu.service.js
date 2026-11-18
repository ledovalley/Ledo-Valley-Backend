import axios from "axios";
import crypto from "crypto";

/*
 * Refund a PayU payment in full.
 * PayU's postservice API expects form-encoded fields, not JSON.
 * Returns PayU's response; status 1 means the refund was accepted/queued.
 */
export const refundPayU = async (order) => {
  const key = process.env.PAYU_KEY;
  const salt = process.env.PAYU_SALT;

  if (!key || !salt) {
    throw new Error("PayU credentials missing in env");
  }

  const command = "cancel_refund_transaction";
  const var1 = order.payment?.payuPaymentId; // mihpayid
  const var2 = `REF${order.orderNumber || ""}${Date.now()}`; // unique refund token
  const var3 = Number(order.grandTotal).toFixed(2); // refund amount

  if (!var1) {
    throw new Error("This order has no PayU payment ID, so it can't be refunded automatically");
  }

  const hash = crypto
    .createHash("sha512")
    .update(`${key}|${command}|${var1}|${salt}`)
    .digest("hex");

  const body = new URLSearchParams({ key, command, var1, var2, var3, hash });

  const response = await axios.post(
    "https://info.payu.in/merchant/postservice?form=2",
    body.toString(),
    { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
  );

  return response.data;
};

/* True when PayU accepted the refund request. */
export const refundAccepted = (payuResponse) =>
  String(payuResponse?.status) === "1";

/* PayU's message, for showing to staff when a refund is refused. */
export const refundMessage = (payuResponse) =>
  payuResponse?.msg || payuResponse?.message || "PayU did not accept the refund";

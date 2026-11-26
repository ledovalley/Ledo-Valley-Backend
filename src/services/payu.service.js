import axios from "axios";
import crypto from "crypto";

/*
 * Refund a PayU payment in full.
 * PayU's postservice API expects form-encoded fields, not JSON.
 * Returns PayU's response; status 1 means the refund was accepted/queued.
 */
/* amount: optional, for part refunds (defaults to the order total). */
export const refundPayU = async (order, amount) => {
  const key = process.env.PAYU_KEY;
  const salt = process.env.PAYU_SALT;

  if (!key || !salt) {
    throw new Error("PayU credentials missing in env");
  }

  const command = "cancel_refund_transaction";
  const var1 = order.payment?.payuPaymentId; // mihpayid
  const var2 = `REF${order.orderNumber || ""}${Date.now()}`; // unique refund token
  const var3 = Number(amount ?? order.grandTotal).toFixed(2); // refund amount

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

/*
 * Ask PayU for the real status of one or more transactions.
 * This is the source of truth: it works even when the customer's browser
 * never came back to the site (closed tab, UPI approved later, bank page error).
 * Returns { [txnid]: { status: "success" | "failure" | "pending" | "not found", mihpayid, amount } }.
 */
export const verifyPayUPayments = async (txnids = []) => {
  const key = process.env.PAYU_KEY;
  const salt = process.env.PAYU_SALT;

  if (!key || !salt) throw new Error("PayU credentials missing in env");

  const ids = [...new Set(txnids.filter(Boolean))];
  if (!ids.length) return {};

  const command = "verify_payment";
  const result = {};

  // PayU accepts several txnids separated by "|"; keep batches small.
  for (let i = 0; i < ids.length; i += 25) {
    const var1 = ids.slice(i, i + 25).join("|");
    const hash = crypto
      .createHash("sha512")
      .update(`${key}|${command}|${var1}|${salt}`)
      .digest("hex");

    const response = await axios.post(
      "https://info.payu.in/merchant/postservice?form=2",
      new URLSearchParams({ key, command, var1, hash }).toString(),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 20000 }
    );

    const details = response.data?.transaction_details || {};
    for (const [txnid, d] of Object.entries(details)) {
      result[txnid] = {
        status: String(d?.status || "not found").toLowerCase(),
        mihpayid: d?.mihpayid && d.mihpayid !== "Not Found" ? String(d.mihpayid) : null,
        amount: d?.amt !== undefined ? Number(d.amt) : d?.transaction_amount !== undefined ? Number(d.transaction_amount) : null,
        unmappedStatus: d?.unmappedstatus || null,
        errorMessage: d?.error_Message || d?.field9 || null,
      };
    }
  }

  return result;
};

import axios from "axios";

/* ======================================================
   ERROR DETAIL
   Keep Shiprocket's own message (e.g. "Insufficient wallet
   balance", "Pincode not serviceable") so staff can act on it.
====================================================== */
const shiprocketDetail = (error) => {
  const d = error?.response?.data;
  if (!d) return error?.message || "";
  if (typeof d === "string") return d;
  const fieldErrors = d.errors
    ? Object.values(d.errors).flat().join(", ")
    : "";
  return [d.message, fieldErrors].filter(Boolean).join(" — ") || JSON.stringify(d);
};

/* ======================================================
   TOKEN CACHE
====================================================== */
let cachedToken = null;
let tokenExpiry = null;

/* ======================================================
   VALIDATE ENV
====================================================== */
const validateEnv = () => {
  if (!process.env.SHIPROCKET_EMAIL || !process.env.SHIPROCKET_PASSWORD) {
    throw new Error("Shiprocket credentials missing in env");
  }
};

/* ======================================================
   GET SHIPROCKET TOKEN
====================================================== */
export const getShiprocketToken = async () => {
  try {
    validateEnv();

    if (
      cachedToken &&
      tokenExpiry &&
      tokenExpiry > Date.now() + 2 * 60 * 1000
    ) {
      return cachedToken;
    }

    const response = await axios.post(
      "https://apiv2.shiprocket.in/v1/external/auth/login",
      {
        email: process.env.SHIPROCKET_EMAIL,
        password: process.env.SHIPROCKET_PASSWORD,
      }
    );

    if (!response.data?.token) {
      throw new Error("Shiprocket token missing");
    }

    cachedToken = response.data.token;
    tokenExpiry = Date.now() + 220 * 60 * 1000;

    return cachedToken;
  } catch (error) {
    console.error("SHIPROCKET AUTH ERROR:", error.response?.data || error.message);
    throw new Error("Shiprocket authentication failed");
  }
};

/* ======================================================
   PARCEL WEIGHT (kg) from order or cart items
   Same rule as the shipment: item weight × quantity, 0.5 kg if unknown.
====================================================== */
export const itemsWeightKg = (items = []) => {
  let grams = 0;
  for (const item of items) {
    const value = Number(item.weight?.value) || 0;
    const unit = String(item.weight?.unit || "g").toLowerCase();
    grams += (unit === "kg" ? value * 1000 : value) * (Number(item.quantity) || 1);
  }
  return Number((grams / 1000).toFixed(3)) || 0.5;
};

/* ======================================================
   PICKUP LOCATION
   Shiprocket only accepts the exact nickname of a pickup address
   saved in Shiprocket → Settings → Pickup Addresses. A wrong name
   gives "Wrong Pickup location entered".

   So the name is checked against the account's real list:
   - SHIPROCKET_PICKUP_LOCATION matches (ignoring case/spaces) → that one
   - not set or not found, and the account has a primary / only
     location → that one (a warning is logged)
   - otherwise → a clear error listing the names to choose from
   The list is cached for an hour. If Shiprocket can't be asked, the
   configured name is used as before.
====================================================== */
let pickupListCache = { list: null, at: 0 };

const getPickupLocations = async () => {
  if (pickupListCache.list && Date.now() - pickupListCache.at < 60 * 60 * 1000) {
    return pickupListCache.list;
  }
  const token = await getShiprocketToken();
  const response = await axios.get(
    "https://apiv2.shiprocket.in/v1/external/settings/company/pickup",
    { headers: { Authorization: `Bearer ${token}` }, timeout: 8000 }
  );
  const list = response.data?.data?.shipping_address || [];
  pickupListCache = { list, at: Date.now() };
  return list;
};

const norm = (v) => String(v || "").trim().replace(/\s+/g, " ").toLowerCase();

export const resolvePickupLocation = async () => {
  const configured = String(process.env.SHIPROCKET_PICKUP_LOCATION || "").trim();

  let locations;
  try {
    locations = await getPickupLocations();
  } catch (error) {
    console.error("SHIPROCKET PICKUP LIST FAILED:", shiprocketDetail(error));
    return { name: configured || "Home", pin_code: null };
  }

  if (!locations.length) {
    throw new Error(
      "Your Shiprocket account has no pickup address. Add one in Shiprocket → Settings → Pickup Addresses"
    );
  }

  const wanted = norm(configured || "Home");
  const exact = locations.find((l) => norm(l.pickup_location) === wanted);
  if (exact) return { name: exact.pickup_location, pin_code: exact.pin_code };

  const primary =
    locations.find((l) => l.is_primary_location === 1 || l.is_primary_location === true) ||
    (locations.length === 1 ? locations[0] : null);

  if (primary) {
    console.warn(
      `SHIPROCKET: pickup location "${configured || "Home"}" not found; using "${primary.pickup_location}". ` +
        `Set SHIPROCKET_PICKUP_LOCATION="${primary.pickup_location}" to silence this.`
    );
    return { name: primary.pickup_location, pin_code: primary.pin_code };
  }

  const names = locations.map((l) => `"${l.pickup_location}"`).join(", ");
  throw new Error(
    `Pickup location "${configured || "Home"}" isn't in Shiprocket. Your pickup locations are ${names}. ` +
      `Set SHIPROCKET_PICKUP_LOCATION on the server to one of them`
  );
};

/* ======================================================
   PICKUP PINCODE (for courier coverage checks)
   SHIPROCKET_PICKUP_PINCODE overrides the lookup.
====================================================== */
export const getPickupPincode = async () => {
  const fromEnv = String(process.env.SHIPROCKET_PICKUP_PINCODE || "").trim();
  if (/^\d{6}$/.test(fromEnv)) return fromEnv;

  const { pin_code } = await resolvePickupLocation();
  const pin = String(pin_code || "").trim();
  if (!/^\d{6}$/.test(pin)) throw new Error("Shiprocket pickup pincode not found");
  return pin;
};

/* ======================================================
   CAN WE DELIVER TO THIS PINCODE?
   Asks Shiprocket which couriers serve pickup → pincode.
   Returns serviceable: true / false, or null when Shiprocket
   couldn't be asked (then callers should NOT block the customer).
   Answers are cached for 6 hours.
====================================================== */
const serviceabilityCache = new Map();
const SERVICEABILITY_TTL = 6 * 60 * 60 * 1000;

const weightBucket = (kg) => (kg <= 0.5 ? 0.5 : Math.ceil(kg));

export const checkServiceability = async (pincode, weightKg = 0.5) => {
  const pin = String(pincode || "").trim();
  if (!/^[1-9]\d{5}$/.test(pin)) return { pincode: pin, serviceable: false, reason: "invalid" };

  const weight = weightBucket(Number(weightKg) || 0.5);
  const key = `${pin}:${weight}`;
  const hit = serviceabilityCache.get(key);
  if (hit && Date.now() - hit.at < SERVICEABILITY_TTL) return hit.result;

  try {
    const pickup = await getPickupPincode();
    const token = await getShiprocketToken();
    const response = await axios.get(
      "https://apiv2.shiprocket.in/v1/external/courier/serviceability/",
      {
        params: { pickup_postcode: pickup, delivery_postcode: pin, weight, cod: 0 },
        headers: { Authorization: `Bearer ${token}` },
        timeout: 8000,
        validateStatus: (s) => s < 500,
      }
    );

    const data = response.data || {};
    const couriers = data.data?.available_courier_companies || [];
    let result;

    if (couriers.length) {
      const recommendedId = data.data?.shiprocket_recommended_courier_id || data.data?.recommended_courier_company_id;
      const recommended = couriers.find((c) => c.courier_company_id === recommendedId);
      const days = couriers
        .map((c) => Number(c.estimated_delivery_days))
        .filter((d) => Number.isFinite(d) && d > 0);
      const fastest = days.length ? Math.min(...days) : null;
      const etaDays = Number(recommended?.estimated_delivery_days) || fastest;
      result = {
        pincode: pin,
        serviceable: true,
        etaDays: etaDays || null,
      };
    } else if (response.status === 404 || data.status === 404 || Array.isArray(data.data?.available_courier_companies)) {
      result = { pincode: pin, serviceable: false, reason: "no_courier" };
    } else {
      // 401/422 or an unexpected reply: don't guess.
      console.error("SHIPROCKET SERVICEABILITY: unexpected reply", response.status, data?.message || "");
      return { pincode: pin, serviceable: null };
    }

    if (serviceabilityCache.size > 5000) serviceabilityCache.clear();
    serviceabilityCache.set(key, { at: Date.now(), result });
    return result;
  } catch (error) {
    console.error("SHIPROCKET SERVICEABILITY FAILED:", shiprocketDetail(error));
    return { pincode: pin, serviceable: null };
  }
};

/* ======================================================
   CREATE SHIPROCKET ORDER
====================================================== */
export const createShiprocketOrder = async (order) => {
  try {
    const token = await getShiprocketToken();

    /* =========================================
       SPLIT NAME (Shiprocket Requires Last Name)
    ========================================== */

    const fullName = (order.shippingAddress?.name || "").trim();

    let firstName = "Customer";
    let lastName = "User";

    if (fullName) {
      const parts = fullName.split(" ");
      firstName = parts[0];

      if (parts.length > 1) {
        lastName = parts.slice(1).join(" ");
      }
    }

    /* =========================================
       CALCULATE PACKAGE DIMENSIONS
    ========================================== */

    let totalWeightGrams = 0;
    let maxLength = 10;
    let maxBreadth = 10;
    let totalHeight = 5;

    order.items.forEach((item) => {
      const weightValue = item.weight?.value || 0;
      const weightUnit = item.weight?.unit || "g";

      const weightInGrams =
        weightUnit === "kg" ? weightValue * 1000 : weightValue;

      totalWeightGrams += weightInGrams * item.quantity;

      const dims = item.dimensions || {};

      maxLength = Math.max(maxLength, dims.length || 10);
      maxBreadth = Math.max(maxBreadth, dims.breadth || 10);
      totalHeight += (dims.height || 2) * item.quantity;
    });

    const finalWeight =
      Number((totalWeightGrams / 1000).toFixed(3)) || 0.5;

    /* =========================================
       PREPARE ORDER ITEMS
    ========================================== */

    const items = order.items.map((item) => ({
      name: item.productName,
      sku: item.variantSku,
      units: item.quantity,
      selling_price: item.finalPrice,
    }));

    /* =========================================
       FINAL PAYLOAD
    ========================================== */

    const { name: pickupLocation } = await resolvePickupLocation();

    const payload = {
      order_id: order.orderNumber,
      order_date: new Date().toISOString().split("T")[0],
      pickup_location: pickupLocation,

      billing_customer_name: firstName,
      billing_last_name: lastName, // 🔥 REQUIRED FIX

      billing_address: order.shippingAddress.addressLine1,
      billing_address_2:
        order.shippingAddress.addressLine2 || "",
      billing_city: order.shippingAddress.city,
      billing_pincode: order.shippingAddress.pincode,
      billing_state: order.shippingAddress.state,
      billing_country: "India",
      billing_email: order.customerSnapshot.email,
      billing_phone: order.shippingAddress.phone || order.customerSnapshot?.phone,

      shipping_is_billing: true,
      order_items: items,
      payment_method: order.payment?.method === "COD" ? "COD" : "Prepaid",
      sub_total: order.grandTotal,

      length: maxLength,
      breadth: maxBreadth,
      height: totalHeight,
      weight: finalWeight,
    };

    const response = await axios.post(
      "https://apiv2.shiprocket.in/v1/external/orders/create/adhoc",
      payload,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
      }
    );

    const data = response.data;

    if (!data || !data.shipment_id) {
      throw new Error(data?.message || "Order creation failed");
    }

    return data;
  } catch (error) {
    console.error(
      "SHIPROCKET ORDER ERROR:",
      error.response?.data || error.message
    );
    throw new Error(`Shiprocket order creation failed: ${shiprocketDetail(error)}`);
  }
};


/* ======================================================
   ASSIGN COURIER (GENERATE AWB)
====================================================== */
export const assignCourier = async (shipmentId, { courierId, allowExisting = true } = {}) => {
  try {
    const token = await getShiprocketToken();

    const response = await axios.post(
      "https://apiv2.shiprocket.in/v1/external/courier/assign/awb",
      courierId ? { shipment_id: shipmentId, courier_id: Number(courierId) } : { shipment_id: shipmentId },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
      }
    );

    const data = response.data;

    console.log("AWB RAW RESPONSE:", data);

    // ✅ SUCCESS CASE
    if (data.awb_assign_status === 1) {
      return data;
    }

    // ✅ ALREADY ASSIGNED CASE (TREAT AS SUCCESS)
    const awbError =
      data?.response?.data?.awb_assign_error || "";

    if (allowExisting && awbError.includes("AWB is already assigned")) {

      const match = awbError.match(/awb - (\d+)/i);
      const existingAwb = match ? match[1] : null;

      return {
        awb_assign_status: 1,
        response: {
          awb_code: existingAwb,
          courier_name: null, // unknown here; the webhook fills it in
        },
      };
    }

    // ❌ REAL FAILURE
    throw new Error(
      data?.response?.data?.awb_assign_error ||
      data?.message ||
      "AWB assignment failed"
    );

  } catch (error) {
    console.error(
      "SHIPROCKET AWB ERROR:",
      error.response?.data || error.message
    );
    throw new Error(`Courier/AWB assignment failed: ${shiprocketDetail(error)}`);
  }
};

/* ======================================================
   REQUEST PICKUP
====================================================== */
export const requestPickup = async (shipmentId, { date, strict = false } = {}) => {
  try {
    const token = await getShiprocketToken();

    const response = await axios.post(
      "https://apiv2.shiprocket.in/v1/external/courier/generate/pickup",
      date ? { shipment_id: [Number(shipmentId) || shipmentId], pickup_date: [date] } : { shipment_id: shipmentId },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
      }
    );

    const data = response.data;

    console.log("PICKUP RAW RESPONSE:", data);

    // ✅ SUCCESS CASE (THIS IS THE REAL CONDITION)
    if (data?.pickup_status === 1) {
      return data;
    }

    const message =
      data?.response?.data ||
      data?.message ||
      "";

    // ✅ Already scheduled → treat as success
    if (
      !strict &&
      typeof message === "string" &&
      message.toLowerCase().includes("already")
    ) {
      return {
        pickup_status: 1,
        message: "Pickup already scheduled",
      };
    }

    throw new Error(message || "Pickup scheduling failed");

  } catch (error) {
    console.error(
      "SHIPROCKET PICKUP ERROR:",
      error.response?.data || error.message
    );
    throw new Error(`Pickup request failed: ${shiprocketDetail(error)}`);
  }
};

/* ======================================================
   CANCEL SHIPROCKET ORDER
   Used when an order is cancelled after pickup was booked,
   so the courier doesn't still collect the parcel.
====================================================== */
export const cancelShiprocketOrder = async (shiprocketOrderId) => {
  try {
    const token = await getShiprocketToken();

    const response = await axios.post(
      "https://apiv2.shiprocket.in/v1/external/orders/cancel",
      { ids: [Number(shiprocketOrderId) || shiprocketOrderId] },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
      }
    );

    return response.data;
  } catch (error) {
    const detail = shiprocketDetail(error);

    // Already cancelled in Shiprocket → nothing left to do.
    if (/already\s+cancel/i.test(detail)) {
      return { message: "Already cancelled" };
    }

    console.error("SHIPROCKET CANCEL ERROR:", error.response?.data || error.message);
    throw new Error(`Couldn't cancel the Shiprocket shipment: ${detail}`);
  }
};

/* ======================================================
   SHIPPING LABELS
   One PDF with a label for each shipment (courier must be assigned).
====================================================== */
const asIds = (ids) => ids.map((id) => Number(id) || id);

export const generateLabels = async (shipmentIds) => {
  try {
    const token = await getShiprocketToken();
    const { data } = await axios.post(
      "https://apiv2.shiprocket.in/v1/external/courier/generate/label",
      { shipment_id: asIds(shipmentIds) },
      { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
    );

    if (!data?.label_url) {
      throw new Error(data?.response || data?.message || "Shiprocket didn't return a label");
    }
    return {
      url: data.label_url,
      notCreated: (data.not_created || []).map(String),
    };
  } catch (error) {
    console.error("SHIPROCKET LABEL ERROR:", error.response?.data || error.message);
    throw new Error(`Couldn't get the shipping label: ${shiprocketDetail(error)}`);
  }
};

/* ======================================================
   PICKUP MANIFEST
   Generated once per batch; if it already exists, print it again.
====================================================== */
export const generateManifest = async (shipmentIds, shiprocketOrderIds) => {
  const token = await getShiprocketToken();
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  try {
    const { data } = await axios.post(
      "https://apiv2.shiprocket.in/v1/external/manifests/generate",
      { shipment_id: asIds(shipmentIds) },
      { headers }
    );
    if (data?.manifest_url) return data.manifest_url;
  } catch (error) {
    const detail = shiprocketDetail(error);
    if (!/already/i.test(detail)) {
      console.error("SHIPROCKET MANIFEST ERROR:", error.response?.data || error.message);
      throw new Error(`Couldn't create the manifest: ${detail}`);
    }
  }

  // Already generated → print the existing one.
  try {
    const { data } = await axios.post(
      "https://apiv2.shiprocket.in/v1/external/manifests/print",
      { order_ids: asIds(shiprocketOrderIds.filter(Boolean)) },
      { headers }
    );
    if (!data?.manifest_url) throw new Error(data?.message || "Shiprocket didn't return a manifest");
    return data.manifest_url;
  } catch (error) {
    console.error("SHIPROCKET MANIFEST PRINT ERROR:", error.response?.data || error.message);
    throw new Error(`Couldn't print the manifest: ${shiprocketDetail(error)}`);
  }
};

/* ======================================================
   COURIERS FOR ONE PARCEL (live, not cached)
   Used to pick a different Shiprocket courier.
====================================================== */
export const listCouriers = async (pincode, weightKg = 0.5) => {
  const pin = String(pincode || "").trim();
  if (!/^[1-9]\d{5}$/.test(pin)) throw new Error("The delivery pincode doesn't look right.");
  try {
    const pickup = await getPickupPincode();
    const token = await getShiprocketToken();
    const { data } = await axios.get("https://apiv2.shiprocket.in/v1/external/courier/serviceability/", {
      params: { pickup_postcode: pickup, delivery_postcode: pin, weight: weightBucket(Number(weightKg) || 0.5), cod: 0 },
      headers: { Authorization: `Bearer ${token}` },
      timeout: 10000,
    });
    const recommendedId = data?.data?.shiprocket_recommended_courier_id || data?.data?.recommended_courier_company_id;
    return (data?.data?.available_courier_companies || [])
      .map((c) => ({
        id: c.courier_company_id,
        name: c.courier_name,
        rate: Number(c.rate ?? c.freight_charge) || null,
        etaDays: Number(c.estimated_delivery_days) || null,
        etd: c.etd || null,
        rating: Number(c.rating) || null,
        pickupAvailability: c.pickup_availability ?? null,
        recommended: c.courier_company_id === recommendedId,
      }))
      .sort((a, b) => (a.rate ?? 1e9) - (b.rate ?? 1e9));
  } catch (error) {
    if (error.response?.status === 404) return [];
    console.error("SHIPROCKET COURIER LIST ERROR:", error.response?.data || error.message);
    throw new Error(`Couldn't get couriers from Shiprocket: ${shiprocketDetail(error)}`);
  }
};

/* ======================================================
   CHANGE COURIER
   Cancel the current AWB, then assign the chosen courier.
====================================================== */
export const cancelAwb = async (awb) => {
  try {
    const token = await getShiprocketToken();
    await axios.post(
      "https://apiv2.shiprocket.in/v1/external/orders/cancel/shipment/awbs",
      { awbs: [String(awb)] },
      { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
    );
  } catch (error) {
    console.error("SHIPROCKET CANCEL AWB ERROR:", error.response?.data || error.message);
    throw new Error(`Couldn't cancel the current AWB: ${shiprocketDetail(error)}`);
  }
};

export const reassignCourier = async (shipmentId, currentAwb, courierId) => {
  if (currentAwb) await cancelAwb(currentAwb);
  return assignCourier(shipmentId, { courierId, allowExisting: false });
};

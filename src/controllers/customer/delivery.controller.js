import { checkServiceability } from "../../services/shiprocket.service.js";

/*
 * GET /api/public/delivery-check/:pincode
 * For the "Check delivery" box on product pages and at checkout.
 *   { pincode, serviceable: true,  etaDays }   → courier delivers, ~N days
 *   { pincode, serviceable: false, reason }    → no courier: we send by India Post
 *   { pincode, serviceable: null }             → couldn't check right now
 * Results are cached for a few hours (see checkServiceability).
 */
export const deliveryCheck = async (req, res) => {
  const pincode = String(req.params.pincode || "").trim();
  if (!/^[1-9]\d{5}$/.test(pincode)) {
    return res.status(400).json({ message: "Please enter a 6-digit pincode." });
  }
  try {
    const result = await checkServiceability(pincode, 0.5);
    res.set("Cache-Control", "public, max-age=3600");
    res.json({
      pincode,
      serviceable: result.serviceable ?? null,
      etaDays: result.etaDays ?? null,
      ...(result.reason ? { reason: result.reason } : {}),
    });
  } catch (error) {
    console.error("DELIVERY CHECK ERROR:", error?.message || error);
    res.json({ pincode, serviceable: null });
  }
};

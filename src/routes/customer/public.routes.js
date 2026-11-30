import express from "express";
import { getSettingsPublic } from "../../controllers/customer/settings.controller.js";
import { deliveryCheck } from "../../controllers/customer/delivery.controller.js";
import { deliveryCheckLimiter, trackOrderLimiter } from "../../middlewares/rateLimiter.js";
import { trackOrder } from "../../controllers/customer/trackOrder.controller.js";

const router = express.Router();

router.get("/settings", getSettingsPublic);
router.get("/delivery-check/:pincode", deliveryCheckLimiter, deliveryCheck);
router.post("/track-order", trackOrderLimiter, trackOrder); // "Track my order" without logging in

export default router;

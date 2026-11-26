import express from "express";
import { getSettingsPublic } from "../../controllers/customer/settings.controller.js";
import { deliveryCheck } from "../../controllers/customer/delivery.controller.js";
import { deliveryCheckLimiter } from "../../middlewares/rateLimiter.js";

const router = express.Router();

router.get("/settings", getSettingsPublic);
router.get("/delivery-check/:pincode", deliveryCheckLimiter, deliveryCheck);

export default router;

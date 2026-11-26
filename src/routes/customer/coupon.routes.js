import express from "express";
import {
  listActiveCoupons,
  getMyReferral,
  validateCoupon,
} from "../../controllers/customer/coupon.controller.js";

import { authenticateCustomer } from "../../middlewares/authenticateCustomer.js";

const router = express.Router();

router.get("/coupons", listActiveCoupons);
router.post("/coupons/validate", validateCoupon);
router.get("/referral", authenticateCustomer, getMyReferral);

export default router;

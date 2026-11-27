import express from "express";
import {
  subscribeNewsletter,
  verifyNewsletter,
  unsubscribeNewsletter,
  oneClickUnsubscribe,
} from "../../controllers/customer/newsletter.controller.js";
import { publicFormLimiter } from "../../middlewares/rateLimiter.js";

const router = express.Router();

/* ======================================================
   PUBLIC NEWSLETTER ROUTES
   Mounted at: /api/newsletter
====================================================== */

router.post("/subscribe", publicFormLimiter, subscribeNewsletter);
router.get("/verify", verifyNewsletter);
router.get("/unsubscribe", unsubscribeNewsletter);
router.post("/unsubscribe", oneClickUnsubscribe); // mail app's one-click Unsubscribe button

export default router;

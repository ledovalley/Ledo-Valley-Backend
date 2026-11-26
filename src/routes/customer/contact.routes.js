import express from "express";
import { createInquiry } from "../../controllers/customer/contact.controller.js";
import { publicFormLimiter } from "../../middlewares/rateLimiter.js";

const router = express.Router();

router.post("/contact", publicFormLimiter, createInquiry);

export default router;

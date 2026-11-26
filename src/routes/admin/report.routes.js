import express from "express";
import { gstSummary } from "../../controllers/admin/gstReport.controller.js";
import { listReferrals } from "../../controllers/admin/referral.controller.js";
import { globalSearch } from "../../controllers/admin/search.controller.js";
import { getInsights } from "../../controllers/admin/insights.controller.js";
import { authenticateAdmin } from "../../middlewares/authenticateAdmin.js";

const router = express.Router();

router.get("/reports/gst-summary", authenticateAdmin, gstSummary);
router.get("/referrals", authenticateAdmin, listReferrals);
router.get("/search", authenticateAdmin, globalSearch);
router.get("/insights", authenticateAdmin, getInsights);

export default router;

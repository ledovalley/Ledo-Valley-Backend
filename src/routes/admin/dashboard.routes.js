import express from "express";
import { getDashboardStats } from "../../controllers/admin/dashboard.controller.js";
import { authenticateAdmin } from "../../middlewares/authenticateAdmin.js";

const router = express.Router();

// Revenue, profit and recent customers: admins only.
router.get("/stats", authenticateAdmin, getDashboardStats);

export default router;

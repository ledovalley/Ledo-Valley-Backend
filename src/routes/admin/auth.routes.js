import express from "express";
import { adminLogin, refreshAdminToken } from "../../controllers/admin/auth.controller.js";
import { authenticateAdmin } from "../../middlewares/authenticateAdmin.js";

const router = express.Router();

router.post("/login", adminLogin);
router.post("/refresh", authenticateAdmin, refreshAdminToken);

export default router;

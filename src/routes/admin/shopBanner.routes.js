import express from "express";
import {
    getAllBanners,
    createBanner,
    deleteBanner,
    toggleBanner,
    updateBanner,
    reorderBanners,
} from "../../controllers/admin/shopBanner.controller.js";

import { authenticateAdmin } from "../../middlewares/authenticateAdmin.js";
import { uploadShopBannerImage } from "../../middlewares/uploadImage.js";

const router = express.Router();

router.get("/", authenticateAdmin, getAllBanners);

router.post(
    "/",
    authenticateAdmin,
    uploadShopBannerImage.fields([
        { name: "image", maxCount: 1 },
        { name: "mobileImage", maxCount: 1 },
    ]),
    createBanner
);

router.patch("/reorder", authenticateAdmin, reorderBanners);
router.put(
    "/:id",
    authenticateAdmin,
    uploadShopBannerImage.fields([
        { name: "image", maxCount: 1 },
        { name: "mobileImage", maxCount: 1 },
    ]),
    updateBanner
);

router.delete(
    "/:id",
    authenticateAdmin,
    deleteBanner
);

router.patch(
    "/:id/toggle",
    authenticateAdmin,
    toggleBanner
);

export default router;

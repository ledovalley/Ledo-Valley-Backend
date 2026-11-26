import multer from "multer";
import { CloudinaryStorage } from "multer-storage-cloudinary";
import cloudinary from "../services/cloudinary.service.js";

/* ======================================================
   FACTORY FUNCTION (Dynamic Folder Support)
====================================================== */
const createCloudinaryUploader = (folderName) => {
  const storage = new CloudinaryStorage({
    cloudinary,
    params: {
      folder: folderName,
      resource_type: "image",
      allowed_formats: ["jpg", "jpeg", "png", "webp"],
    },
  });

  // 5 MB per photo, a few files per request: plenty for product and review photos.
  return multer({ storage, limits: { fileSize: 5 * 1024 * 1024, files: 6 } });
};

/* ======================================================
   EXPORTS
====================================================== */

export const uploadProductImage =
  createCloudinaryUploader("products");

export const uploadShopBannerImage =
  createCloudinaryUploader("shop-banners");

export const uploadReviewImage =
  createCloudinaryUploader("reviews");

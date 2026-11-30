import cloudinary from "../../services/cloudinary.service.js";

/*
 * Editing and ordering banners (home page and shop page share this).
 * Before, banners could only be added, switched on/off or deleted: changing
 * a word, the link or adding the mobile picture meant deleting and
 * re-uploading, and the order they showed in wasn't controlled.
 */

const TEXT_FIELDS = ["title", "subtitle", "buttonText", "buttonLink"];
const TEA_TYPES = ["Black Tea", "Green Tea", "Organic Tea", "Speciality Tea"];

const removeFromCloudinary = async (publicId) => {
  if (!publicId) return;
  try {
    await cloudinary.uploader.destroy(publicId);
  } catch (error) {
    console.error("CLOUDINARY DELETE FAILED:", publicId, error?.message || error);
  }
};

/* New banners go to the end of the list. */
export const nextBannerOrder = async (Model) => {
  const last = await Model.findOne().sort({ order: -1 }).select("order").lean();
  return (Number(last?.order) || 0) + 1;
};

/*
 * PUT /:id (multipart): any of title, subtitle, buttonText, buttonLink
 * (and teaType for shop banners); optional new "image" / "mobileImage";
 * removeMobileImage=true drops the mobile picture.
 */
export const makeUpdateBanner = (Model, { withTeaType = false } = {}) => async (req, res) => {
  try {
    const banner = await Model.findById(req.params.id);
    if (!banner) return res.status(404).json({ message: "Banner not found" });

    for (const f of TEXT_FIELDS) {
      if (req.body[f] !== undefined) banner[f] = String(req.body[f]).trim().slice(0, 300);
    }
    if (withTeaType && req.body.teaType !== undefined) {
      banner.teaType = TEA_TYPES.includes(req.body.teaType) ? req.body.teaType : null;
    }

    const oldIds = [];
    const image = req.files?.image?.[0];
    if (image) {
      oldIds.push(banner.image?.publicId);
      banner.image = { url: image.path, publicId: image.filename };
    }
    const mobile = req.files?.mobileImage?.[0];
    if (mobile) {
      oldIds.push(banner.mobileImage?.publicId);
      banner.mobileImage = { url: mobile.path, publicId: mobile.filename };
    } else if (String(req.body.removeMobileImage) === "true" && banner.mobileImage?.url) {
      oldIds.push(banner.mobileImage.publicId);
      banner.mobileImage = undefined;
    }

    await banner.save();
    // Old pictures are deleted only after the banner is saved with the new ones.
    for (const id of oldIds) await removeFromCloudinary(id);

    res.json(banner);
  } catch (error) {
    console.error("UPDATE BANNER ERROR:", error);
    res.status(500).json({ message: "Failed to update the banner" });
  }
};

/* PATCH /reorder  { ids: [first, second, ...] } — sets the order shown on the site. */
export const makeReorderBanners = (Model) => async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 100) : [];
    if (!ids.length) return res.status(400).json({ message: "No banners to order" });
    await Model.bulkWrite(
      ids.map((id, i) => ({ updateOne: { filter: { _id: id }, update: { $set: { order: i + 1 } } } }))
    );
    res.json({ message: "Order saved" });
  } catch (error) {
    console.error("REORDER BANNERS ERROR:", error);
    res.status(500).json({ message: "Failed to save the order" });
  }
};

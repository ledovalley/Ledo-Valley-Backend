import Product from "../../models/Product.js";

const TEA_TYPE_ALIASES = {
  "Black Tea": ["Black Tea", "Black", "CTC Tea"],
  "Green Tea": ["Green Tea", "Green"],
  "Organic Tea": ["Organic Tea", "Organic", "organic"],
  "Speciality Tea": [
    "Speciality Tea",
    "Speciality",
    "Specialty Tea",
    "Specialty",
    "Exotic Tea",
  ],
};

/* ======================================================
   LIST PRODUCTS (Shop Page)
====================================================== */
export const listProducts = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 9,
      search,
      sort = "newest",
      tag,
      minPrice,
      maxPrice,
      available,
      weight,
      unit,
    } = req.query;

    const selectedTeaTypes = []
      .concat(req.query.teaType || req.query["teaType[]"] || [])
      .filter(Boolean);
    const teaTypeMatches = selectedTeaTypes.flatMap(
      (teaType) => TEA_TYPE_ALIASES[teaType] || [teaType]
    );

    const safeLimit = Math.min(parseInt(limit) || 9, 50);
    const safePage = Math.max(parseInt(page) || 1, 1);
    const skip = (safePage - 1) * safeLimit;

    /* =====================
       BASE PRODUCT MATCH
    ===================== */
    const productMatch = {
      status: "ACTIVE",
    };

    const filterPipeline = [];

    /* =====================
       SEARCH
    ===================== */
    const searchText = typeof search === "string" ? search.trim().slice(0, 60) : "";
    if (searchText) {
      const escaped = searchText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filterPipeline.push({
        $or: [
          { name: { $regex: escaped, $options: "i" } },
          { teaType: { $regex: escaped, $options: "i" } },
          { bestFor: { $regex: escaped, $options: "i" } },
          { description: { $regex: escaped, $options: "i" } },
          { tags: escaped.toUpperCase() },
        ],
      });
    }

    /* =====================
       TAG
    ===================== */
    if (tag) {
      productMatch.tags = tag.toUpperCase();
    }

    /* =====================
       TEA TYPE (With Organic Logic)
    ===================== */
    if (teaTypeMatches.length) {
      if (selectedTeaTypes.includes("Organic Tea")) {
        // If "Organic Tea" is filtered, match either type OR tag
        filterPipeline.push({
          $or: [
            { teaType: { $in: teaTypeMatches } },
            { tags: "ORGANIC" },
          ],
        });
      } else {
        productMatch.teaType = { $in: teaTypeMatches };
      }
    }

    // Merge complex filters into productMatch using $and
    if (filterPipeline.length > 0) {
      productMatch.$and = filterPipeline;
    }

    /* =====================
       VARIANT FILTER
       Used for both the product list and the total, so the total
       (and page count) matches the filtered list.
       Weight is compared in grams, so "1000 g" also matches a
       variant saved as "1 kg".
    ===================== */
    const weightInGrams =
      weight !== undefined && weight !== ""
        ? Number(weight) * (String(unit || "g").toLowerCase() === "kg" ? 1000 : 1)
        : null;

    const variantCond = {
      $and: [
        { $eq: ["$$variant.status", "ACTIVE"] },

        available === "true"
          ? { $eq: ["$$variant.availability", true] }
          : true,

        available === "true"
          ? { $gt: ["$$variant.stock", 0] }
          : true,

        minPrice
          ? { $gte: ["$$variant.finalPrice", Number(minPrice)] }
          : true,

        maxPrice
          ? { $lte: ["$$variant.finalPrice", Number(maxPrice)] }
          : true,

        weightInGrams !== null && Number.isFinite(weightInGrams)
          ? {
              $eq: [
                {
                  $round: [
                    {
                      $multiply: [
                        "$$variant.weight.value",
                        { $cond: [{ $eq: ["$$variant.weight.unit", "kg"] }, 1000, 1] },
                      ],
                    },
                    3,
                  ],
                },
                Math.round(weightInGrams * 1000) / 1000,
              ],
            }
          : true,
      ],
    };

    const filterVariantsStage = {
      $addFields: {
        filteredVariants: {
          $filter: {
            input: "$variants",
            as: "variant",
            cond: variantCond,
          },
        },
      },
    };

    /* ======================================================
       AGGREGATION PIPELINE
    ====================================================== */
    const pipeline = [
      { $match: productMatch },

      /* ---------- Filter Variants ---------- */
      filterVariantsStage,

      /* ---------- Remove products with no variants ---------- */
      {
        $match: {
          "filteredVariants.0": { $exists: true },
        },
      },

      /* ---------- Cheapest Variant Price ---------- */
      {
        $addFields: {
          sortPrice: { $min: "$filteredVariants.finalPrice" },
        },
      },

      /* ---------- Sorting ---------- */
      {
        $sort:
          sort === "price_asc"
            ? { sortPrice: 1 }
            : sort === "price_desc"
            ? { sortPrice: -1 }
            : sort === "popular"
            ? { rating: -1 }
            : { createdAt: -1 },
      },

      /* ---------- Pagination ---------- */
      { $skip: skip },
      { $limit: safeLimit },

      /* ---------- Clean Response ---------- */
      {
        $project: {
          reviews: 0,
          filteredVariants: 0,
          sortPrice: 0,
          // Purchase prices are private.
          "variants.costPrice": 0,
        },
      },
    ];

    /* ======================================================
       EXECUTION
    ====================================================== */

    const products = await Product.aggregate(pipeline);

    /* ---------- Correct Total Count (after filters) ---------- */
    const countPipeline = [
      { $match: productMatch },
      filterVariantsStage,
      {
        $match: {
          "filteredVariants.0": { $exists: true },
        },
      },
      { $count: "total" },
    ];

    const countResult = await Product.aggregate(countPipeline);
    const total = countResult[0]?.total || 0;

    res.json({
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.ceil(total / safeLimit),
      products,
    });
  } catch (error) {
    console.error("listProducts error:", error);
    res.status(500).json({
      message: "Failed to fetch products",
    });
  }
};

/* ======================================================
   GET SINGLE PRODUCT (Slug Based)
====================================================== */
export const getSingleProduct = async (req, res) => {
  try {
    const { slug } = req.params;

    const product = await Product.findOne({
      slug,
      status: "ACTIVE",
    }).lean();

    if (!product) {
      return res.status(404).json({
        message: "Product not found",
      });
    }

    const variants = product.variants.filter(
      (v) =>
        v.status === "ACTIVE" &&
        v.availability === true &&
        v.stock > 0
    );

    if (!variants.length) {
      return res.status(404).json({
        message: "Product currently unavailable",
      });
    }

    res.json({
      _id: product._id,
      name: product.name,
      slug: product.slug,
      description: product.description,
      teaType: product.teaType,
      bestFor: product.bestFor,
      tags: product.tags,
      featured: product.featured,
      rating: product.rating,
      reviewCount: product.reviewCount,
      // Reviewers' email and phone are private.
      reviews: product.reviews
        .filter((r) => r.status === "VISIBLE")
        .map(({ email, phone, customerId, orderId, ...publicFields }) => publicFields),

      variants: variants.map((v) => ({
        _id: v._id,
        variantSku: v.variantSku,
        weight: v.weight,
        sellingPrice: v.sellingPrice,
        finalPrice: v.finalPrice,
        discount: v.discount,
        images: v.images,
        stock: v.stock,
        availability: v.availability,
      })),
    });
  } catch (error) {
    console.error("getSingleProduct error:", error);
    res.status(500).json({
      message: "Failed to fetch product",
    });
  }
};

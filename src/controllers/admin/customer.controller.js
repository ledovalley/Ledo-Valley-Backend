import Customer from "../../models/Customer.js";
import Order from "../../models/Order.js";

/* ======================================================
   LIST CUSTOMERS (ADMIN)
====================================================== */
/*
 * Orders and spend count only PAID orders, minus refunds. Unpaid
 * checkouts, failed payments and pending refunds don't count.
 */
const PAID_LOOKUP_STATES = ["SUCCESS", "REFUNDED"];

/* Net amount kept from one order (aggregation expression; "$" = the order itself). */
const netOf = (o) => {
  const f = (name) => (o === "$" ? `$${name}` : `${o}.${name}`);
  return {
  $max: [
    0,
    {
      $subtract: [
        f("grandTotal"),
        {
          $cond: [
            { $eq: [f("payment.status"), "REFUNDED"] },
            {
              $min: [
                f("grandTotal"),
                {
                  $cond: [
                    { $gt: [{ $size: { $ifNull: [f("creditNotes"), []] } }, 0] },
                    { $sum: f("creditNotes.amount") },
                    { $ifNull: [f("returnInfo.refundAmount"), f("grandTotal")] },
                  ],
                },
              ],
            },
            0,
          ],
        },
      ],
    },
  ],
};
};

/* Never send password hashes, codes or tokens to the admin screen. */
const PRIVATE_FIELDS = {
  password: 0,
  emailVerificationToken: 0,
  emailVerificationTokenExpires: 0,
  emailVerificationOtp: 0,
  emailVerificationOtpExpires: 0,
  resetPasswordOtp: 0,
  resetPasswordOtpExpires: 0,
  emailOtpAttempts: 0,
  resetOtpAttempts: 0,
};

export const listCustomers = async (req, res) => {
    try {
        const {
            page = 1,
            limit = 20,
            search,
            minSpend,
            maxSpend,
            minOrders,
            maxOrders,
            emailVerified,
            startDate,
            endDate,
            sort = "newest",
        } = req.query;

        const skip = (Number(page) - 1) * Number(limit);

        const pipeline = [];

        /* ================= BASE MATCH ================= */

        const matchStage = {};

        if (search) {
            const cleanSearch = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            matchStage.$or = [
                { name: { $regex: cleanSearch, $options: "i" } },
                { email: { $regex: cleanSearch, $options: "i" } },
                { phone: { $regex: cleanSearch, $options: "i" } },
            ];
        }

        if (emailVerified === "true" || emailVerified === "false") {
            matchStage.emailVerified = emailVerified === "true";
        }

        if (startDate || endDate) {
            matchStage.createdAt = {};
            if (startDate) matchStage.createdAt.$gte = new Date(startDate);
            if (endDate) matchStage.createdAt.$lte = new Date(endDate);
        }

        pipeline.push({ $match: matchStage });

        /* ================= JOIN ORDERS ================= */

        pipeline.push({
            $lookup: {
                from: "orders",
                localField: "_id",
                foreignField: "customerId",
                pipeline: [
                    { $match: { "payment.status": { $in: PAID_LOOKUP_STATES } } },
                    { $project: { createdAt: 1, net: netOf("$") } },
                    { $match: { net: { $gt: 0 } } },
                ],
                as: "orders",
            },
        });

        /* ================= CALCULATE STATS ================= */

        pipeline.push({
            $addFields: {
                totalOrders: { $size: "$orders" },
                totalSpend: { $round: [{ $sum: "$orders.net" }, 2] },
                lastOrderDate: { $max: "$orders.createdAt" },
            },
        });

        /* ================= FILTERS AFTER CALC ================= */

        const statsMatch = {};

        if (minSpend) statsMatch.totalSpend = { $gte: Number(minSpend) };
        if (maxSpend)
            statsMatch.totalSpend = {
                ...statsMatch.totalSpend,
                $lte: Number(maxSpend),
            };

        if (minOrders) statsMatch.totalOrders = { $gte: Number(minOrders) };
        if (maxOrders)
            statsMatch.totalOrders = {
                ...statsMatch.totalOrders,
                $lte: Number(maxOrders),
            };

        if (Object.keys(statsMatch).length) {
            pipeline.push({ $match: statsMatch });
        }

        /* ================= REMOVE HEAVY DATA ================= */

        pipeline.push({
            $project: {
                orders: 0,
                cart: 0,
                ...PRIVATE_FIELDS,
            },
        });

        /* ================= SORT ================= */

        let sortOption = { createdAt: -1 };

        if (sort === "oldest") sortOption = { createdAt: 1 };
        if (sort === "highSpend") sortOption = { totalSpend: -1 };
        if (sort === "mostOrders") sortOption = { totalOrders: -1 };

        pipeline.push({ $sort: sortOption });

        /* ================= PAGINATION ================= */

        pipeline.push({ $skip: skip });
        pipeline.push({ $limit: Number(limit) });

        const customers = await Customer.aggregate(pipeline);

        const total = await Customer.countDocuments(matchStage);

        res.json({
            customers,
            total,
            page: Number(page),
            pages: Math.ceil(total / Number(limit)),
        });

    } catch (error) {
        console.error("LIST CUSTOMERS ERROR:", error);
        res.status(500).json({ message: "Failed to fetch customers" });
    }
};


/* ======================================================
   GET CUSTOMER PROFILE (ADMIN)
====================================================== */
export const getCustomerProfile = async (req, res) => {
    try {
        const { id } = req.params;
        const { orderPage = 1, orderLimit = 10 } = req.query;

        const skip = (Number(orderPage) - 1) * Number(orderLimit);

        const customer = await Customer.findById(id).select(
            Object.keys(PRIVATE_FIELDS).map((f) => `-${f}`).join(" ")
        );

        if (!customer) {
            return res.status(404).json({ message: "Customer not found" });
        }

        const [orders, totalOrdersCount] = await Promise.all([
            Order.find({ customerId: id })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(Number(orderLimit))
                .lean(),

            Order.countDocuments({ customerId: id }),
        ]);

        // Paid orders only, minus refunds (the order list below still shows every order).
        const totalSpendAgg = await Order.aggregate([
            { $match: { customerId: customer._id, "payment.status": { $in: PAID_LOOKUP_STATES } } },
            { $project: { createdAt: 1, net: netOf("$") } },
            { $match: { net: { $gt: 0 } } },
            {
                $group: {
                    _id: null,
                    totalSpend: { $sum: "$net" },
                    paidOrders: { $sum: 1 },
                    lastOrderDate: { $max: "$createdAt" },
                },
            },
        ]);

        const totalSpend = Math.round((totalSpendAgg[0]?.totalSpend || 0) * 100) / 100;
        const paidOrders = totalSpendAgg[0]?.paidOrders || 0;
        const lastOrderDate = totalSpendAgg[0]?.lastOrderDate || null;

        const stats = {
            totalOrders: paidOrders,
            allOrders: totalOrdersCount,
            totalSpend,
            lastOrderDate,
            averageOrderValue: paidOrders > 0 ? Math.round((totalSpend / paidOrders) * 100) / 100 : 0,
        };

        res.json({
            customer,
            stats,
            orders,
            orderPage: Number(orderPage),
            orderPages: Math.ceil(totalOrdersCount / Number(orderLimit)),
        });

    } catch (error) {
        console.error("CUSTOMER PROFILE ERROR:", error);
        res.status(500).json({ message: "Failed to fetch profile" });
    }
};

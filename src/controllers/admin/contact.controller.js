import ContactInquiry from "../../models/ContactInquiry.js";

/* =========================================
   LIST ALL INQUIRIES
========================================= */
export const listInquiries = async (req, res) => {
    try {
        const {
            page = 1,
            limit = 20,
            status,
            search,
        } = req.query;

        // Spam is listed only in its own tab (?spam=true).
        const query = { spam: req.query.spam === "true" ? true : { $ne: true } };

        if (status) query.status = status;

        if (search) {
            const safe = String(search).slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            query.$or = [
                { fullName: { $regex: safe, $options: "i" } },
                { email: { $regex: safe, $options: "i" } },
                { subject: { $regex: safe, $options: "i" } },
            ];
        }

        const skip = (Number(page) - 1) * Number(limit);

        const [inquiries, total] = await Promise.all([
            ContactInquiry.find(query)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(Number(limit))
                .lean(),

            ContactInquiry.countDocuments(query),
        ]);

        const spamCount = await ContactInquiry.countDocuments({ spam: true });

        res.json({
            inquiries,
            total,
            spamCount,
            page: Number(page),
            pages: Math.ceil(total / Number(limit)),
        });

    } catch (error) {
        console.error("LIST INQUIRIES ERROR:", error);
        res.status(500).json({
            message: "Failed to fetch inquiries",
        });
    }
};

/* =========================================
   UPDATE STATUS
========================================= */
export const updateInquiryStatus = async (req, res) => {
    try {
        const { inquiryId } = req.params;
        const { status, adminNote } = req.body;

        const allowed = ["PENDING", "IN_PROGRESS", "RESPONDED", "CLOSED"];

        if (!allowed.includes(status)) {
            return res.status(400).json({
                message: "Invalid status",
            });
        }

        const inquiry = await ContactInquiry.findById(inquiryId);

        if (!inquiry) {
            return res.status(404).json({
                message: "Inquiry not found",
            });
        }

        inquiry.status = status;

        if (adminNote) {
            inquiry.adminNote = adminNote;
        }

        if (status === "RESPONDED") {
            inquiry.respondedAt = new Date();
        }

        await inquiry.save();

        res.json({
            message: "Inquiry updated",
            inquiry,
        });

    } catch (error) {
        console.error("UPDATE INQUIRY ERROR:", error);
        res.status(500).json({
            message: "Failed to update inquiry",
        });
    }
};

/* =========================================
   SPAM / NOT SPAM
   PATCH /contact/:inquiryId/spam  { spam: true | false }
========================================= */
export const setInquirySpam = async (req, res) => {
    try {
        const spam = req.body?.spam === true;
        const inquiry = await ContactInquiry.findByIdAndUpdate(
            req.params.inquiryId,
            { $set: { spam, ...(spam ? { spamReason: "Marked as spam by staff" } : {}) }, ...(spam ? {} : { $unset: { spamReason: 1 } }) },
            { new: true }
        );
        if (!inquiry) return res.status(404).json({ message: "Inquiry not found" });
        res.json({ message: spam ? "Moved to Spam" : "Moved back to enquiries", inquiry });
    } catch (error) {
        console.error("SET INQUIRY SPAM ERROR:", error);
        res.status(500).json({ message: "Failed to update inquiry" });
    }
};

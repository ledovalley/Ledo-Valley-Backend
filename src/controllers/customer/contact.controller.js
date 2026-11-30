import ContactInquiry from "../../models/ContactInquiry.js";
import { sendNewInquiryAlert } from "../../services/ownerAlerts.service.js";
import { spamReason } from "../../utils/spamCheck.js";

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/*
 * Contact and distributor forms.
 * Junk (bots, random letters) is kept out of your inbox: it's saved in the
 * admin's Spam tab without an email to you. The visitor always sees
 * "submitted", so bots learn nothing.
 */
export const createInquiry = async (req, res) => {
    try {
        const fullName = str(req.body.fullName, 100);
        const companyName = str(req.body.companyName, 150);
        const email = str(req.body.email, 150).toLowerCase();
        const phone = str(req.body.phone, 20);
        const subject = str(req.body.subject, 200);
        const message = str(req.body.message, 5000);

        if (!fullName || !email || !subject || !message) {
            return res.status(400).json({
                message: "Required fields missing",
            });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
            return res.status(400).json({ message: "Please enter a valid email address." });
        }
        if (phone && !/^(\+?91|0)?[6-9]\d{9}$/.test(phone.replace(/[\s-]/g, ""))) {
            return res.status(400).json({ message: "Please enter a valid 10-digit mobile number." });
        }

        const reason = spamReason({ ...req.body, fullName, companyName, subject, message });

        const inquiry = await ContactInquiry.create({
            fullName,
            companyName,
            email,
            phone,
            subject,
            message,
            spam: !!reason,
            spamReason: reason || undefined,
        });

        // Email the owner (never blocks or fails the form). Not for spam.
        if (!reason) sendNewInquiryAlert(inquiry).catch(() => {});

        res.status(201).json({
            message: "Inquiry submitted successfully",
            inquiryId: inquiry._id,
        });

    } catch (error) {
        console.error("CREATE INQUIRY ERROR:", error);
        res.status(500).json({
            message: "Failed to submit inquiry",
        });
    }
};

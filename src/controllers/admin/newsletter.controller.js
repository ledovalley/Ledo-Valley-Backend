import fs from "fs";
import path from "path";

import NewsletterSubscriber from "../../models/NewsletterSubscriber.js";
import NewsletterCampaign from "../../models/NewsletterCampaign.js";
import { sendBulkNewsletter } from "../../services/email.service.js";

/* ======================================================
   SEND NEWSLETTER
   - Answers straight away and sends in the background: a big list can take
     minutes, longer than a web request (or a database transaction) may last.
   - A campaign can only be sent once: it is claimed (status SENDING) in one
     step before anything goes out, and no new send starts while another one
     is still going, so a double click or a retry never emails people twice.
   - The campaign list shows progress (sent / failed) while it runs.
====================================================== */
const STUCK_AFTER_MS = 60 * 60 * 1000; // a send that stopped (server restart) can be retried after an hour

const unsubscribeUrlFor = (token) =>
    `${process.env.BASE_URL}/api/customer/newsletter/unsubscribe?token=${encodeURIComponent(token)}`;

export const sendNewsletter = async (req, res) => {
    try {
        const { subject, htmlContent, campaignId } = req.body;

        if (!subject || !htmlContent) {
            return res.status(400).json({ message: "Subject and content required" });
        }

        const subscribers = await NewsletterSubscriber.find({
            status: "ACTIVE",
            unsubscribeToken: { $ne: null },
        }).select("email unsubscribeToken");

        if (!subscribers.length) {
            return res.status(400).json({ message: "No active subscribers" });
        }

        // Another newsletter still going out?
        const busy = await NewsletterCampaign.exists({
            status: "SENDING",
            updatedAt: { $gt: new Date(Date.now() - STUCK_AFTER_MS) },
            ...(campaignId ? { _id: { $ne: campaignId } } : {}),
        });
        if (busy) {
            return res.status(409).json({ message: "A newsletter is still being sent. Please wait until it has finished." });
        }

        const claim = {
            status: "SENDING",
            subject,
            htmlContent,
            totalRecipients: subscribers.length,
            successCount: 0,
            failureCount: 0,
            errorMessage: null,
            sentBy: req.admin?.id,
        };

        let campaign;
        if (campaignId) {
            // Claim it in one step: only a campaign that isn't sent / being sent.
            campaign = await NewsletterCampaign.findOneAndUpdate(
                {
                    _id: campaignId,
                    $or: [
                        { status: { $in: ["DRAFT", "SCHEDULED", "FAILED"] } },
                        { status: "SENDING", updatedAt: { $lte: new Date(Date.now() - STUCK_AFTER_MS) } },
                    ],
                },
                { $set: claim },
                { new: true }
            );
            if (!campaign) {
                const exists = await NewsletterCampaign.exists({ _id: campaignId });
                return res.status(exists ? 400 : 404).json({
                    message: exists ? "This campaign has already been sent (or is being sent)." : "Campaign not found",
                });
            }
        } else {
            campaign = await NewsletterCampaign.create(claim);
        }

        const layout = fs.readFileSync(path.join(process.cwd(), "emails", "newsletter-layout.html"), "utf8");

        const emailPayloads = subscribers.map((subscriber) => {
            const unsubscribeUrl = unsubscribeUrlFor(subscriber.unsubscribeToken);
            return {
                email: subscriber.email,
                unsubscribeUrl,
                html: layout
                    .replace(/{{CONTENT}}/g, htmlContent)
                    .replace(/{{UNSUBSCRIBE_LINK}}/g, unsubscribeUrl),
            };
        });

        res.status(202).json({
            message: `Sending to ${emailPayloads.length} subscriber${emailPayloads.length === 1 ? "" : "s"}. The campaign list shows the progress.`,
            total: emailPayloads.length,
            campaignId: campaign._id,
        });

        // In the background, after answering.
        const campaignRef = campaign._id;
        sendBulkNewsletter(emailPayloads, subject, async ({ success, failure }) => {
            await NewsletterCampaign.updateOne(
                { _id: campaignRef },
                { $set: { successCount: success, failureCount: failure } }
            ).catch(() => {});
        })
            .then(({ success, failure }) =>
                NewsletterCampaign.updateOne(
                    { _id: campaignRef },
                    {
                        $set: {
                            status: success === 0 && failure > 0 ? "FAILED" : "SENT",
                            sentAt: new Date(),
                            successCount: success,
                            failureCount: failure,
                            ...(success === 0 && failure > 0 ? { errorMessage: "No email could be sent (check Brevo)." } : {}),
                        },
                    }
                )
            )
            .catch(async (error) => {
                console.error("NEWSLETTER SEND ERROR:", error);
                await NewsletterCampaign.updateOne(
                    { _id: campaignRef },
                    { $set: { status: "FAILED", errorMessage: String(error?.message || error).slice(0, 300) } }
                ).catch(() => {});
            });
    } catch (error) {
        console.error("NEWSLETTER SEND ERROR:", error);
        if (!res.headersSent) {
            return res.status(500).json({ message: "Failed to send newsletter" });
        }
    }
};

export const listSubscribers = async (req, res) => {
    try {
        const { page = 1, limit = 20, status } = req.query;

        const query = {};
        if (status && ["PENDING", "ACTIVE", "UNSUBSCRIBED"].includes(status)) {
            query.status = status;
        }

        const skip = (Number(page) - 1) * Number(limit);

        const [subscribers, total] = await Promise.all([
            NewsletterSubscriber.find(query)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(Number(limit))
                .lean(),
            NewsletterSubscriber.countDocuments(query),
        ]);

        res.json({
            subscribers,
            total,
            page: Number(page),
            pages: Math.ceil(total / Number(limit)),
        });
    } catch (error) {
        console.error("LIST SUBSCRIBERS ERROR:", error);
        res.status(500).json({ message: "Failed to fetch subscribers" });
    }
};

export const listCampaigns = async (req, res) => {
    try {
        const { page = 1, limit = 20 } = req.query;

        const skip = (Number(page) - 1) * Number(limit);

        const [campaigns, total] = await Promise.all([
            NewsletterCampaign.find()
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(Number(limit))
                .lean(),
            NewsletterCampaign.countDocuments(),
        ]);

        res.json({
            campaigns,
            total,
            page: Number(page),
            pages: Math.ceil(total / Number(limit)),
        });
    } catch (error) {
        console.error("LIST CAMPAIGNS ERROR:", error);
        res.status(500).json({ message: "Failed to fetch campaigns" });
    }
};

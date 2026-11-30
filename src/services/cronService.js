import cron from "node-cron";
import Order from "../models/Order.js";
import { reconcileRecentPayments } from "./paymentReconciliation.service.js";
import { historyPush } from "../utils/orderHelpers.js";
import { sendDailySummary } from "./ownerAlerts.service.js";
import { sendCartReminders } from "./cartReminder.service.js";
import { sendReviewRequests } from "./reviewRequest.service.js";
import { issueReferralRewards, cleanupExpiredRewards } from "./referral.service.js";
import ContactInquiry from "../models/ContactInquiry.js";

/**
 * CRON SERVICE
 * Background tasks for order management.
 */

let reconciling = false;

const runReconciliation = async (label) => {
    if (reconciling) return;
    reconciling = true;
    try {
        const { checked, recorded } = await reconcileRecentPayments();
        console.log(`${label}: checked ${checked} unpaid order(s) with PayU, recorded ${recorded}.`);
    } catch (error) {
        console.error(`${label} ERROR:`, error?.message || error);
    } finally {
        reconciling = false;
    }
};

export const initCronJobs = () => {
    // Every 15 minutes: record payments that never reached the success page.
    cron.schedule("*/15 * * * *", () => runReconciliation("PAYMENT RECONCILIATION"));

    // Every hour: cancel orders still unpaid after 3 days (checked with PayU first).
    cron.schedule("5 * * * *", async () => {
        console.log("Running hourly cron job: Auto-cancelling expired orders...");

        try {
            await runReconciliation("PRE-CANCEL PAYMENT CHECK");

            const THREE_DAYS_AGO = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

            const result = await Order.updateMany(
                {
                    status: { $in: ["PAYMENT_PENDING", "PAYMENT_FAILED"] },
                    "payment.status": { $in: ["PENDING", "FAILED"] },
                    createdAt: { $lt: THREE_DAYS_AGO },
                },
                {
                    $set: {
                        status: "CANCELLED",
                        cancelledBy: "SYSTEM",
                        "payment.failureReason": "Auto-cancelled due to non-payment within 3 days.",
                    },
                    // So the order's history says why it was cancelled.
                    $push: historyPush("Order cancelled automatically", "Not paid within 3 days", "System"),
                }
            );

            console.log(`Auto-cancelled ${result.modifiedCount || 0} expired order(s).`);
        } catch (error) {
            console.error("CRON JOB ERROR (Auto-cancellation):", error);
        }
    });

    // Every hour (at :20): one reminder for carts left unused for 24 hours.
    cron.schedule("20 * * * *", () =>
        sendCartReminders().catch((e) => console.error("CART REMINDER JOB ERROR:", e?.message || e))
    );

    // Every day at 11:00 AM India time: "How was your tea?" emails.
    cron.schedule(
        "0 11 * * *",
        () => sendReviewRequests().catch((e) => console.error("REVIEW REQUEST JOB ERROR:", e?.message || e)),
        { timezone: "Asia/Kolkata" }
    );

    // Every day at 10:30 AM India time: referral rewards that are due, and
    // removal of reward codes that expired more than 30 days ago.
    cron.schedule(
        "30 10 * * *",
        async () => {
            try {
                const { checked, sent } = await issueReferralRewards();
                const removed = await cleanupExpiredRewards();
                console.log(`REFERRALS: ${sent} reward(s) sent of ${checked} due; ${removed} old reward code(s) removed.`);
            } catch (e) {
                console.error("REFERRAL JOB ERROR:", e?.message || e);
            }
        },
        { timezone: "Asia/Kolkata" }
    );

    // Every day at 8:00 AM India time: yesterday's summary + what to pack.
    cron.schedule(
        "0 8 * * *",
        () => sendDailySummary().catch((e) => console.error("DAILY SUMMARY ERROR:", e?.message || e)),
        { timezone: "Asia/Kolkata" }
    );

    // 3:30 AM: delete spam enquiries older than 30 days (so the Spam tab doesn't pile up).
    cron.schedule(
        "30 3 * * *",
        async () => {
            try {
                const { deletedCount } = await ContactInquiry.deleteMany({
                    spam: true,
                    createdAt: { $lt: new Date(Date.now() - 30 * 24 * 3600 * 1000) },
                });
                if (deletedCount) console.log(`SPAM CLEANUP: deleted ${deletedCount} old spam enquiries`);
            } catch (e) {
                console.error("SPAM CLEANUP ERROR:", e?.message || e);
            }
        },
        { timezone: "Asia/Kolkata" }
    );

    console.log("Cron jobs initialized successfully.");
};

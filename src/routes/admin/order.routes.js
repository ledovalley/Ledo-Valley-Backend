import express from "express";
import {
    listAllOrders,
    getOrderById,
    updateOrderStatus,
    updatePaymentStatus,
    approveReturn,
    rejectReturn,
    completeRefund,
    refundCancelledOrder,
    verifyOrderPayment,
    downloadOrderInvoice,
    downloadBulkInvoices,
    shipOrderManually,
    qualityRefund,
    downloadCreditNote,
    addOrderNote,
    deleteOrderNote,
    markAttentionHandled,
    printLabels,
    printManifest,
    markReturnedToUs,
    updateManualShipping,
  updateShippingAddress,
    getCourierOptions,
    bookPickupAgain,
    changeCourier,
} from "../../controllers/admin/order.controller.js";
import { exportOrders } from "../../controllers/admin/orderExport.controller.js";
import { authenticateAdmin } from "../../middlewares/authenticateAdmin.js";

const router = express.Router();

router.get("/orders", authenticateAdmin, listAllOrders);
router.get("/orders/bulk-invoice", authenticateAdmin, downloadBulkInvoices);
router.get("/orders/export", authenticateAdmin, exportOrders);
router.post("/orders/labels", authenticateAdmin, printLabels);
router.post("/orders/manifest", authenticateAdmin, printManifest);
router.get("/orders/:orderId", authenticateAdmin, getOrderById);
router.patch("/orders/:orderId/status", authenticateAdmin, updateOrderStatus);
router.patch("/orders/:orderId/payment-status", authenticateAdmin, updatePaymentStatus);
router.patch(
    "/orders/:orderId/approve-return",
    authenticateAdmin,
    approveReturn
);

router.patch(
    "/orders/:orderId/complete-refund",
    authenticateAdmin,
    completeRefund
);

router.patch("/orders/:orderId/reject-return", authenticateAdmin, rejectReturn);
router.patch("/orders/:orderId/ship-manually", authenticateAdmin, shipOrderManually);
router.patch("/orders/:orderId/quality-refund", authenticateAdmin, qualityRefund);
router.patch("/orders/:orderId/refund-cancelled", authenticateAdmin, refundCancelledOrder);
router.post("/orders/:orderId/verify-payment", authenticateAdmin, verifyOrderPayment);
router.get("/orders/:orderId/invoice", authenticateAdmin, downloadOrderInvoice);
router.get("/orders/:orderId/credit-notes/:index", authenticateAdmin, downloadCreditNote);

router.post("/orders/:orderId/notes", authenticateAdmin, addOrderNote);
router.delete("/orders/:orderId/notes/:noteId", authenticateAdmin, deleteOrderNote);
router.patch("/orders/:orderId/attention-handled", authenticateAdmin, markAttentionHandled);
router.patch("/orders/:orderId/returned-to-us", authenticateAdmin, markReturnedToUs);
router.patch("/orders/:orderId/shipping-details", authenticateAdmin, updateManualShipping);
router.patch("/orders/:orderId/shipping-address", authenticateAdmin, updateShippingAddress);
router.get("/orders/:orderId/couriers", authenticateAdmin, getCourierOptions);
router.post("/orders/:orderId/pickup-again", authenticateAdmin, bookPickupAgain);
router.post("/orders/:orderId/change-courier", authenticateAdmin, changeCourier);

export default router;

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
} from "../../controllers/admin/order.controller.js";
import { exportOrders } from "../../controllers/admin/orderExport.controller.js";
import { authenticateAdmin } from "../../middlewares/authenticateAdmin.js";

const router = express.Router();

router.get("/orders", authenticateAdmin, listAllOrders);
router.get("/orders/bulk-invoice", authenticateAdmin, downloadBulkInvoices);
router.get("/orders/export", authenticateAdmin, exportOrders);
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
router.patch("/orders/:orderId/refund-cancelled", authenticateAdmin, refundCancelledOrder);
router.post("/orders/:orderId/verify-payment", authenticateAdmin, verifyOrderPayment);
router.get("/orders/:orderId/invoice", authenticateAdmin, downloadOrderInvoice);

export default router;

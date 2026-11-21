import { redact, reportServerError } from "../services/errorAlerts.service.js";

export const errorHandler = (err, req, res, next) => {
  const status = err.statusCode || err.status || 500;

  // Request bodies can hold passwords, OTPs and tokens: never log them as-is.
  console.error("🔥 GLOBAL ERROR:", {
    message: err.message,
    stack: err.stack,
    url: req.originalUrl,
    method: req.method,
    body: redact(req.body),
  });

  if (res.headersSent) return next(err);

  // 5xx responses are reported by serverErrorMonitor (alert email).
  res.locals.errorMessage = err.message;

  res.status(status).json({
    success: false,
    // Don't show internal error details to customers for server errors.
    message: status >= 500 ? "Something went wrong. Please try again." : err.message || "Request failed",
  });
};

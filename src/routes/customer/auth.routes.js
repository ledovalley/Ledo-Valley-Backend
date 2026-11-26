import express from "express";
import { 
  register, 
  verifyEmailOtp, 
  login, 
  forgotPassword, 
  resetPassword, 
  googleLogin,
  googleSignup,
  sendOtp, 
  verifyOtpController,
  resendVerificationOtp,
} from "../../controllers/customer/auth.controller.js";
import { smsOtpLimiter, emailOtpLimiter, loginLimiter, codeCheckLimiter } from "../../middlewares/rateLimiter.js";

const router = express.Router();

// New Email/Password Auth
router.post("/register", emailOtpLimiter, register);
router.post("/verify-email-otp", codeCheckLimiter, verifyEmailOtp);
router.post("/resend-verification-otp", emailOtpLimiter, resendVerificationOtp);
router.post("/login", loginLimiter, login);
router.post("/forgot-password", emailOtpLimiter, forgotPassword);
router.post("/reset-password", codeCheckLimiter, resetPassword);

// Google Auth
router.post("/google-login", googleLogin);
router.post("/google-signup", googleSignup);

// Legacy SMS Auth (Strictly Rate Limited)
router.post("/send-otp", smsOtpLimiter, sendOtp);
router.post("/verify-otp", codeCheckLimiter, verifyOtpController);

export default router;

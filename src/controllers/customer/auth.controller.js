import crypto from "crypto";
import Customer from "../../models/Customer.js";
import { generateCustomerToken } from "../../services/token.service.js";
import { sendOtpSms, verifyOtpSms } from "../../services/smsOtp.service.js";
import { sendEmailOtp } from "../../services/email.service.js";
import { normalizePhone } from "../../utils/normalizePhone.js";
import { isValidPhone } from "../../utils/validatePhone.js";
import bcrypt from "bcrypt";
import { OAuth2Client } from "google-auth-library";

// Generate a 6-digit OTP
const generateOTP = () => crypto.randomInt(100000, 1000000).toString();

/* A 6-digit code can be guessed if unlimited tries are allowed: 5 wrong tries cancel it. */
const MAX_OTP_ATTEMPTS = 5;

/* Plain strings only, so {"$ne": …} style objects can't reach a database query. */
const str = (v) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

/* ======================================================
   REGISTER (Email/Password)
====================================================== */
export const register = async (req, res) => {
  try {
    const { name, email, phone, password, confirmPassword } = req.body;

    if (!name || !email || !phone || !password || !confirmPassword) {
      return res.status(400).json({ message: "All fields are required" });
    }
    if (!isValidPhone(phone)) {
      return res.status(400).json({ message: "Invalid phone number format. Must be 10 digits and not a repeating sequence." });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({ message: "Passwords do not match" });
    }

    const normalizedPhone = normalizePhone(phone);
    const lowercaseEmail = email.toLowerCase();

    // Check if user already exists
    const existingUser = await Customer.findOne({
      $or: [{ email: lowercaseEmail }, { phone: normalizedPhone }],
    });

    if (existingUser) {
      return res.status(400).json({ message: "Email or phone number already in use" });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);
    const otp = generateOTP();
    const otpExpires = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

    // Create unverified customer
    const newCustomer = await Customer.create({
      name,
      email: lowercaseEmail,
      phone: normalizedPhone,
      password: hashedPassword,
      emailVerificationOtp: otp,
      emailVerificationOtpExpires: otpExpires,
    });

    try {
      // Send OTP to email
      await sendEmailOtp(lowercaseEmail, otp, "verification");
    } catch (emailErr) {
      // If email fails to send (e.g., bad API key), delete the user so they can try again
      await Customer.findByIdAndDelete(newCustomer._id);
      throw emailErr; 
    }

    res.status(201).json({ message: "Registration successful. OTP sent to your email." });
  } catch (err) {
    console.error("Register Error:", err);
    res.status(500).json({ message: "Registration failed. Please check email service configuration." });
  }
};

/* ======================================================
   VERIFY EMAIL OTP (After Register)
====================================================== */
export const verifyEmailOtp = async (req, res) => {
  try {
    const email = str(req.body.email);
    const otp = str(req.body.otp);
    if (!email || !otp) return res.status(400).json({ message: "Email and OTP required" });

    const customer = await Customer.findOne({ email: email.toLowerCase() }).select("+emailVerificationOtp +emailVerificationOtpExpires +emailOtpAttempts");
    
    if (!customer) return res.status(404).json({ message: "User not found" });
    if (customer.emailVerified) return res.status(400).json({ message: "Email already verified" });
    if (!customer.emailVerificationOtp) {
      return res.status(400).json({ message: "This code is no longer valid. Please request a new one." });
    }
    if (customer.emailVerificationOtpExpires < new Date()) return res.status(400).json({ message: "OTP has expired" });
    if (customer.emailVerificationOtp !== otp) {
      customer.emailOtpAttempts = (customer.emailOtpAttempts || 0) + 1;
      if (customer.emailOtpAttempts >= MAX_OTP_ATTEMPTS) {
        customer.emailVerificationOtp = undefined;
        customer.emailVerificationOtpExpires = undefined;
        customer.emailOtpAttempts = 0;
        await customer.save();
        return res.status(400).json({ message: "Too many wrong codes. Please request a new one." });
      }
      await customer.save();
      return res.status(400).json({ message: "Invalid OTP" });
    }
    customer.emailOtpAttempts = 0;

    // Mark as verified
    customer.emailVerified = true;
    customer.emailVerificationOtp = undefined;
    customer.emailVerificationOtpExpires = undefined;
    await customer.save();

    const token = generateCustomerToken(customer._id);
    res.json({ message: "Email verified successfully", token, customer });
  } catch (err) {
    console.error("Verify Email OTP Error:", err);
    res.status(500).json({ message: "Verification failed" });
  }
};

/* ======================================================
   LOGIN (Email/Password)
====================================================== */
export const login = async (req, res) => {
  try {
    const email = str(req.body.email);
    const password = typeof req.body.password === "string" ? req.body.password : "";
    if (!email || !password) return res.status(400).json({ message: "Email and password required" });

    const customer = await Customer.findOne({ email: email.toLowerCase() }).select("+password");
    if (!customer) return res.status(401).json({ message: "Invalid email or password" });
    if (!customer.password) return res.status(401).json({ message: "Please use Google Sign-In or reset your password" });

    const isMatch = await bcrypt.compare(password, customer.password);
    if (!isMatch) return res.status(401).json({ message: "Invalid email or password" });
    if (!customer.emailVerified) return res.status(403).json({ message: "Please verify your email first", unverified: true });

    const token = generateCustomerToken(customer._id);
    // Remove password from response
    customer.password = undefined;

    res.json({ message: "Login successful", token, customer });
  } catch (err) {
    console.error("Login Error:", err);
    res.status(500).json({ message: "Login failed" });
  }
};

/* ======================================================
   FORGOT PASSWORD
====================================================== */
export const forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ message: "Email is required" });

    const lowercaseEmail = email.toLowerCase();
    const customer = await Customer.findOne({ email: lowercaseEmail });
    
    if (!customer) {
      // Return 200 even if not found to prevent email enumeration
      return res.json({ message: "If your email is registered, you will receive an OTP." });
    }

    const otp = generateOTP();
    customer.resetPasswordOtp = otp;
    customer.resetPasswordOtpExpires = new Date(Date.now() + 15 * 60 * 1000);
    customer.resetOtpAttempts = 0;
    await customer.save();

    await sendEmailOtp(lowercaseEmail, otp, "reset_password");
    res.json({ message: "If your email is registered, you will receive an OTP." });
  } catch (err) {
    console.error("Forgot Password Error:", err);
    res.status(500).json({ message: "Failed to process request" });
  }
};

/* ======================================================
   RESEND VERIFICATION CODE
   For accounts that registered but never entered the code (closed the
   tab, code expired or went to spam). Before this, such customers could
   neither log in ("verify your email first") nor register again
   ("already in use").
====================================================== */
export const resendVerificationOtp = async (req, res) => {
  const generic = { message: "If this email has an account waiting for verification, we've sent a new code." };
  try {
    const email = str(req.body.email).toLowerCase();
    if (!email) return res.status(400).json({ message: "Email required" });

    const customer = await Customer.findOne({ email });
    if (!customer || customer.emailVerified) return res.json(generic);

    const otp = generateOTP();
    customer.emailVerificationOtp = otp;
    customer.emailVerificationOtpExpires = new Date(Date.now() + 15 * 60 * 1000);
    customer.emailOtpAttempts = 0;
    await customer.save();

    await sendEmailOtp(email, otp, "verification");
    res.json(generic);
  } catch (err) {
    console.error("Resend Verification OTP Error:", err);
    res.status(500).json({ message: "Couldn't send the code. Please try again." });
  }
};

/* ======================================================
   RESET PASSWORD
====================================================== */
export const resetPassword = async (req, res) => {
  try {
    const email = str(req.body.email);
    const otp = str(req.body.otp);
    const newPassword = typeof req.body.newPassword === "string" ? req.body.newPassword : "";
    if (!email || !otp || !newPassword) return res.status(400).json({ message: "All fields are required" });
    if (newPassword.length < 8) return res.status(400).json({ message: "Password must be at least 8 characters" });

    const customer = await Customer.findOne({ email: email.toLowerCase() }).select("+resetPasswordOtp +resetPasswordOtpExpires +resetOtpAttempts");
    if (!customer) return res.status(404).json({ message: "User not found" });

    if (!customer.resetPasswordOtp) {
      return res.status(400).json({ message: "This code is no longer valid. Please request a new one." });
    }
    if (customer.resetPasswordOtpExpires < new Date()) return res.status(400).json({ message: "OTP has expired" });
    if (customer.resetPasswordOtp !== otp) {
      customer.resetOtpAttempts = (customer.resetOtpAttempts || 0) + 1;
      if (customer.resetOtpAttempts >= MAX_OTP_ATTEMPTS) {
        customer.resetPasswordOtp = undefined;
        customer.resetPasswordOtpExpires = undefined;
        customer.resetOtpAttempts = 0;
        await customer.save();
        return res.status(400).json({ message: "Too many wrong codes. Please request a new one." });
      }
      await customer.save();
      return res.status(400).json({ message: "Invalid OTP" });
    }
    customer.resetOtpAttempts = 0;

    customer.password = await bcrypt.hash(newPassword, 10);
    // The code reached their inbox, so the email address is proven.
    customer.emailVerified = true;
    customer.resetPasswordOtp = undefined;
    customer.resetPasswordOtpExpires = undefined;
    await customer.save();

    res.json({ message: "Password reset successfully. You can now log in." });
  } catch (err) {
    console.error("Reset Password Error:", err);
    res.status(500).json({ message: "Password reset failed" });
  }
};

/* ======================================================
   GOOGLE LOGIN
====================================================== */
export const googleLogin = async (req, res) => {
  try {
    const { token: googleToken } = req.body;
    if (!googleToken) return res.status(400).json({ message: "Google token required" });

    const clientId = "269574519983-ivgnorj2j3mev4t7p3ijn172gv58unnu.apps.googleusercontent.com";
    const client = new OAuth2Client(clientId);

    const ticket = await client.verifyIdToken({
      idToken: googleToken,
      audience: clientId,
    });
    
    const payload = ticket.getPayload();
    const { sub: googleId, email, email_verified } = payload;
    // Only trust the email if Google has verified it (otherwise anyone could
    // sign in to an existing account by creating a Google account with that address).
    if (!email || email_verified !== true) {
      return res.status(400).json({ message: "Your Google account's email isn't verified. Please sign in with your email and password." });
    }
    const lowercaseEmail = email.toLowerCase();

    let customer = await Customer.findOne({ email: lowercaseEmail });

    if (customer) {
      if (!customer.googleId) {
        customer.googleId = googleId;
        await customer.save();
      }
      const token = generateCustomerToken(customer._id);
      return res.json({ message: "Login successful", token, customer });
    } else {
      // User doesn't exist, need to collect phone number first
      return res.status(202).json({ 
        message: "Please provide a phone number to complete registration",
        action: "COLLECT_PHONE",
        googleToken // Return it so frontend can pass it to googleSignup
      });
    }
  } catch (err) {
    console.error("Google Login Error:", err);
    res.status(500).json({ message: "Google login failed" });
  }
};

/* ======================================================
   GOOGLE SIGNUP (Complete Registration)
====================================================== */
export const googleSignup = async (req, res) => {
  try {
    const { token: googleToken, phone } = req.body;
    if (!googleToken || !phone) {
      return res.status(400).json({ message: "Google token and phone required" });
    }

    if (!isValidPhone(phone)) {
      return res.status(400).json({ message: "Invalid phone number format. Must be 10 digits and not a repeating sequence." });
    }
    
    const normalizedPhone = normalizePhone(phone);
    const existingPhone = await Customer.findOne({ phone: normalizedPhone });
    if (existingPhone) {
      return res.status(400).json({ message: "Phone number already in use by another account" });
    }

    const clientId = "269574519983-ivgnorj2j3mev4t7p3ijn172gv58unnu.apps.googleusercontent.com";
    const client = new OAuth2Client(clientId);

    const ticket = await client.verifyIdToken({
      idToken: googleToken,
      audience: clientId,
    });
    
    const payload = ticket.getPayload();
    const { sub: googleId, email, name, email_verified } = payload;
    if (!email || email_verified !== true) {
      return res.status(400).json({ message: "Your Google account's email isn't verified. Please sign up with your email instead." });
    }
    const lowercaseEmail = email.toLowerCase();

    let customer = await Customer.findOne({ email: lowercaseEmail });
    if (customer) {
       return res.status(400).json({ message: "User already exists. Please log in." });
    }

    customer = await Customer.create({
      name,
      email: lowercaseEmail,
      googleId,
      emailVerified: email_verified,
      phone: normalizedPhone,
    });

    const token = generateCustomerToken(customer._id);
    res.status(201).json({ message: "Registration successful", token, customer });
  } catch (err) {
    console.error("Google Signup Error:", err);
    res.status(500).json({ message: "Google signup failed" });
  }
};

/* ======================================================
   LEGACY SEND OTP (SMS)
====================================================== */
export const sendOtp = async (req, res) => {
  try {
    let { phone } = req.body;
    if (!phone)
      return res.status(400).json({ message: "Phone number required" });

    phone = normalizePhone(phone);

    // Only allow for existing users
    const exists = await Customer.findOne({ phone });
    if (!exists) {
        return res.status(404).json({ message: "Phone number not found. Please register a new account." });
    }

    await sendOtpSms(phone);

    res.json({ message: "OTP sent via SMS" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to send OTP" });
  }
};

/* ======================================================
   LEGACY VERIFY OTP (SMS)
====================================================== */
export const verifyOtpController = async (req, res) => {
  try {
    let { phone, otp } = req.body;
    if (!phone || !otp)
      return res.status(400).json({ message: "Phone and OTP required" });

    phone = normalizePhone(phone);

    const approved = await verifyOtpSms(phone, otp);
    if (!approved)
      return res.status(401).json({ message: "Invalid OTP" });

    let customer = await Customer.findOne({ phone });
    if (!customer) {
       return res.status(404).json({ message: "User not found." });
    }

    const token = generateCustomerToken(customer._id);

    res.json({
      message: "Login successful",
      token,
      customer,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "OTP verification failed" });
  }
};

import dotenv from "dotenv";

dotenv.config();

export const env = {
  PORT: process.env.PORT || 5000,
  MONGO_URI: process.env.MONGO_URI,

  JWT_CUSTOMER_SECRET: process.env.JWT_CUSTOMER_SECRET,
  JWT_ADMIN_SECRET: process.env.JWT_ADMIN_SECRET,

  // How long a customer stays logged in on the website (shops usually use weeks).
  JWT_CUSTOMER_EXPIRES: process.env.JWT_CUSTOMER_EXPIRES || "30d",
  JWT_ADMIN_EXPIRES: process.env.JWT_ADMIN_EXPIRES || "20m",

  TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN,
  TWILIO_VERIFY_SID: process.env.TWILIO_VERIFY_SID,

  BREVO_API_KEY: process.env.BREVO_API_KEY,

  // Who customer emails come from. Use an address on ledovalley.com once the
  // domain is authenticated in Brevo; with a Gmail address Brevo has to send
  // as "...@brevosend.com" instead.
  EMAIL_SENDER: process.env.EMAIL_SENDER || "ledovalley1@gmail.com",
  EMAIL_SENDER_NAME: process.env.EMAIL_SENDER_NAME || "Ledo Valley",
  // Where customers' replies go.
  EMAIL_REPLY_TO: process.env.EMAIL_REPLY_TO || "ledovalley1@gmail.com",

  BASE_URL: process.env.BASE_URL,
  FRONTEND_URL: process.env.FRONTEND_URL,

  CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
  CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
  CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,

  SHIPROCKET_EMAIL: process.env.SHIPROCKET_EMAIL,
  SHIPROCKET_PASSWORD: process.env.SHIPROCKET_PASSWORD,
  SHIPROCKET_PICKUP_LOCATION: process.env.SHIPROCKET_PICKUP_LOCATION,

  PAYU_KEY: process.env.PAYU_KEY,
  PAYU_SALT: process.env.PAYU_SALT,
};

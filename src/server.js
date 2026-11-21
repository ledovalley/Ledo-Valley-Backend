import app from "./app.js";
import { connectDB } from "./config/db.js";
import { env } from "./config/env.js";
import { initCronJobs } from "./services/cronService.js";
import { watchProcessErrors } from "./services/errorAlerts.service.js";

// Log and email unexpected crashes and unhandled promise errors.
watchProcessErrors();

const startServer = async () => {
  await connectDB();
  initCronJobs();

  app.listen(env.PORT, () => {
    console.log(`🚀 Server running on port ${env.PORT}`);
  });
};

startServer();

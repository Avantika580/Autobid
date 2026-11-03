// Central configuration. Everything secret comes from environment variables.
require("dotenv").config();

function loadConfig(env = process.env) {
  const isTest = env.NODE_ENV === "test";
  const need = (name) => {
    const v = env[name];
    if (!v) throw new Error(`Missing required environment variable: ${name}`);
    return v;
  };
  const sessionSecret = isTest ? env.SESSION_SECRET || "test-secret" : need("SESSION_SECRET");
  if (!isTest && sessionSecret.length < 32) {
    throw new Error("SESSION_SECRET must be at least 32 characters");
  }
  return {
    env: env.NODE_ENV || "development",
    port: Number(env.PORT) || 3017,
    sessionSecret,
    cookieSecure: env.COOKIE_SECURE === "true",
    trustProxy: env.TRUST_PROXY === "true",
    // Distributed mode: set RABBITMQ_URL to run several app servers + a worker.
    rabbitmqUrl: env.RABBITMQ_URL || "",
    distributed: Boolean(env.RABBITMQ_URL),
    instanceId: env.INSTANCE_ID || require("crypto").randomBytes(4).toString("hex"),
    uploadDir: env.UPLOAD_DIR || require("path").join(__dirname, "public", "uploads"),
    loginRateLimitMax: Number(env.LOGIN_RATE_LIMIT_MAX) || 20,
    db: {
      host: env.DB_HOST || "localhost",
      port: Number(env.DB_PORT) || 3306,
      user: isTest ? env.DB_USER || "test" : need("DB_USER"),
      password: isTest ? env.DB_PASSWORD || "" : need("DB_PASSWORD"),
      database: env.DB_NAME || "autobid",
    },
  };
}

// For CLI scripts (migrate, create-admin, benchmark): they only need the database
// settings, so they shouldn't demand SESSION_SECRET and friends.
function loadDbConfig(env = process.env) {
  const need = (name) => {
    const v = env[name];
    if (v === undefined || v === "") throw new Error(`Missing required environment variable: ${name}`);
    return v;
  };
  return {
    host: env.DB_HOST || "localhost",
    port: Number(env.DB_PORT) || 3306,
    user: need("DB_USER"),
    password: need("DB_PASSWORD"),
    database: env.DB_NAME || "autobid",
  };
}

module.exports = { loadConfig, loadDbConfig };

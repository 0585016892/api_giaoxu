const rateLimit = require("express-rate-limit");

const luckyRateLimit = rateLimit({
  windowMs: Number(process.env.LUCKY_RATE_LIMIT_WINDOW_MS || 60000),

  limit: Number(process.env.LUCKY_RATE_LIMIT_MAX || 5),

  standardHeaders: "draft-8",
  legacyHeaders: false,

  keyGenerator: (req) => {
    return `lucky:${req.user?.id || req.ip}`;
  },

  message: {
    success: false,
    code: "LUCKY_RATE_LIMIT",
    message: "Bạn thao tác quá nhanh. Vui lòng thử lại sau.",
  },
});

module.exports = luckyRateLimit;

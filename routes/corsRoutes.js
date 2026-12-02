const express = require("express");

const router = express.Router();

const corsController = require("../controllers/corsController");
const requireSystemAdmin = require("../middleware/requireSystemAdmin");
const { globalApiLimiter } = require("../middleware/rateLimitMiddleware");

// Danh sách
router.get("/", requireSystemAdmin, globalApiLimiter, corsController.getAll);

// Active domains
router.get("/active", globalApiLimiter, corsController.getActive);

// Thêm
router.post("/", globalApiLimiter, corsController.create);

// Sửa
router.put("/:id", globalApiLimiter, corsController.update);

// Bật / tắt
router.patch(
  "/:id/toggle",

  globalApiLimiter,
  corsController.toggle,
);

// Xóa
router.delete(
  "/:id",

  globalApiLimiter,
  corsController.remove,
);

module.exports = router;

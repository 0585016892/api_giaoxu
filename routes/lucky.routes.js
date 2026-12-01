const express = require("express");

const router = express.Router();

const { verifyToken } = require("../middleware/authMiddleware");
const { requireLuckyAdmin } = require("../middleware/luckyAdmin.middleware");
const luckyRateLimit = require("../middleware/luckyRateLimit.middleware");

const controller = require("../controllers/lucky.controller");

// ==========================================
// USER
// ==========================================

router.get("/public/campaign", controller.getPublicCampaign);

router.get("/me/status", verifyToken, controller.getMyStatus);

router.post("/open", verifyToken, luckyRateLimit, controller.claimReward);

router.post(
  "/transfer",
  verifyToken,
  luckyRateLimit,
  controller.submitTransfer,
);

router.get("/me/history", verifyToken, controller.getMyHistory);

// ==========================================
// ADMIN
// ==========================================

router.use(verifyToken, requireLuckyAdmin);

router.get("/admin/campaigns", controller.adminCampaigns);

router.post("/admin/campaigns", controller.createCampaign);

router.patch("/admin/campaigns/:id/status", controller.updateCampaignStatus);

router.post("/admin/prizes", controller.createPrize);

router.post("/admin/inventory/import", controller.importInventory);

router.get("/admin/transfers", controller.adminTransfers);

router.patch("/admin/transfers/:id/review", controller.reviewTransfer);

router.get("/admin/statistics", controller.adminStatistics);

module.exports = router;

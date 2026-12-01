const express = require("express");
const router = express.Router();

const { verifyToken } = require("../middleware/authMiddleware");
const { requireLuckyAdmin } = require("../middleware/luckyAdmin.middleware");
const luckyRateLimit = require("../middleware/luckyRateLimit.middleware");
const controller = require("../controllers/lucky.controller");

// Public campaign information.
router.get("/public/campaign", controller.getPublicCampaign);

// Authenticated user APIs.
router.get("/me/status", verifyToken, controller.getMyStatus);
router.post("/open", verifyToken, luckyRateLimit, controller.claimReward);
router.post(
  "/transfer",
  verifyToken,
  luckyRateLimit,
  controller.submitTransfer,
);
router.get("/me/history", verifyToken, controller.getMyHistory);

// All routes below require global admin or church admin.
router.use(verifyToken, requireLuckyAdmin);

// Campaign management.
router.get("/admin/campaigns", controller.adminCampaigns);
router.post("/admin/campaigns", controller.createCampaign);
router.get("/admin/campaigns/:id", controller.getCampaignDetail);
router.put("/admin/campaigns/:id", controller.updateCampaign);
router.patch("/admin/campaigns/:id/status", controller.updateCampaignStatus);

// Prize management.
router.get("/admin/prizes", controller.getPrizes);
router.get("/admin/prizes/:id", controller.getPrizeDetail);
router.post("/admin/prizes", controller.createPrize);
router.put("/admin/prizes/:id", controller.updatePrize);

// Scratch-card inventory.
router.get("/admin/inventory", controller.getInventory);
router.post("/admin/inventory/import", controller.importInventory);

// Transfer review and draw history.
router.get("/admin/transfers", controller.adminTransfers);
router.patch("/admin/transfers/:id/review", controller.reviewTransfer);
router.get("/admin/history", controller.getHistory);

// Dashboard statistics.
router.get("/admin/statistics", controller.adminStatistics);

module.exports = router;

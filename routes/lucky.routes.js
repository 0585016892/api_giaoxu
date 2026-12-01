const express = require("express");
const router = express.Router();

const { verifyToken } = require("../middleware/authMiddleware");
const { requireLuckyAdmin } = require("../middleware/luckyAdmin.middleware");
const luckyRateLimit = require("../middleware/luckyRateLimit.middleware");

const controller = require("../controllers/lucky.controller");

// USER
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

// ADMIN
router.use(verifyToken, requireLuckyAdmin);

router.get("/admin/statistics", controller.adminStatistics);

// Campaigns
router.get("/admin/campaigns", controller.adminCampaigns);
router.get("/admin/campaigns/:id", controller.getCampaignDetail);
router.post("/admin/campaigns", controller.createCampaign);
router.put("/admin/campaigns/:id", controller.updateCampaign);
router.patch("/admin/campaigns/:id/status", controller.updateCampaignStatus);

// Prizes
router.get("/admin/prizes", controller.getPrizes);
router.get("/admin/prizes/:id", controller.getPrizeDetail);
router.post("/admin/prizes", controller.createPrize);
router.put("/admin/prizes/:id", controller.updatePrize);

// Inventory
router.get("/admin/inventory", controller.getInventory);
router.post("/admin/inventory/import", controller.importInventory);

// Transfers
router.get("/admin/transfers", controller.adminTransfers);
router.patch("/admin/transfers/:id/review", controller.reviewTransfer);

// History
router.get("/admin/history", controller.getHistory);

module.exports = router;

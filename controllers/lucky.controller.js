const db = require("../config/db");
const crypto = require("crypto");
const LuckyService = require("../services/lucky.service");
const { encrypt, decrypt } = require("../services/luckyCrypto.service");

const PRIZE_TYPES = ["scratch", "money", "bible"];
const TRANSFER_STATUSES = ["pending", "approved", "rejected", "paid"];

const sendError = (res, error) => {
  const messages = {
    NO_ACTIVE_CAMPAIGN: [404, "Hiện chưa có chương trình Lộc Xuân"],
    ACCOUNT_NOT_FOUND: [404, "Không tìm thấy tài khoản"],
    ACCOUNT_TOO_NEW: [403, "Tài khoản chưa đủ 3 tháng để nhận lộc"],
    ALREADY_CLAIMED: [409, "Bạn đã nhận lộc trong chiến dịch này"],
    CAMPAIGN_LIMIT_REACHED: [409, "Chương trình đã hết lượt nhận"],
    NO_PRIZE_AVAILABLE: [409, "Hiện không còn phần quà khả dụng"],
    PRIZE_INVENTORY_EMPTY: [409, "Kho thẻ cào đã hết"],
    REWARD_NOT_FOUND: [404, "Không tìm thấy phần thưởng"],
    TRANSFER_ALREADY_SUBMITTED: [409, "Bạn đã gửi thông tin nhận tiền"],
    PRIZE_NOT_FOUND: [404, "Không tìm thấy phần quà"],
    TRANSFER_NOT_FOUND: [404, "Không tìm thấy yêu cầu chuyển khoản"],
    TRANSFER_FINALIZED: [409, "Yêu cầu này đã kết thúc, không thể thay đổi"],
    TRANSFER_MUST_APPROVE_FIRST: [
      409,
      "Cần duyệt yêu cầu trước khi xác nhận đã chuyển tiền",
    ],
    REWARD_NOT_AVAILABLE_FOR_TRANSFER: [
      409,
      "Phần thưởng không đủ điều kiện nhận chuyển khoản",
    ],
    INVALID_TRANSFER_DATA: [400, "Thông tin ngân hàng không hợp lệ"],
    CAMPAIGN_NOT_FOUND: [404, "Không tìm thấy chiến dịch"],
    INVALID_CAMPAIGN_DATA: [400, "Thông tin chiến dịch không hợp lệ"],
    INVALID_PRIZE_DATA: [400, "Thông tin phần quà không hợp lệ"],
    TRANSFER_INVALID_TRANSITION: [
      409,
      "Không thể chuyển yêu cầu sang trạng thái này",
    ],
    CARD_DECRYPT_FAILED: [
      500,
      "Không thể giải mã mã thẻ cào. Vui lòng liên hệ quản trị viên.",
    ],
    INVALID_INVENTORY_DATA: [400, "Thông tin serial thẻ cào không hợp lệ"],
  };

  const result = messages[error.message];

  if (result) {
    return res.status(result[0]).json({
      success: false,
      code: error.message,
      message: result[1],
    });
  }

  if (error.code === "ER_DUP_ENTRY") {
    return res.status(409).json({
      success: false,
      code: "DUPLICATE_DATA",
      message: "Dữ liệu đã tồn tại hoặc đã được xử lý trước đó",
    });
  }

  console.error("[LUCKY ERROR]", {
    message: error.message,
    code: error.code,
    sqlMessage: error.sqlMessage,
    stack: error.stack,
  });

  return res.status(500).json({
    success: false,
    code: "LUCKY_INTERNAL_ERROR",
    message: "Đã xảy ra lỗi. Vui lòng thử lại sau.",
  });
};
/**
 * Chuẩn hóa ngày giờ đầu vào về MySQL DATETIME.
 * Hỗ trợ:
 * - 2026-11-30T17:39:00.000Z
 * - 2026-11-30T17:39:00+07:00
 * - 2026-11-30 17:39:00
 */
const toMySQLDateTime = (value) => {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new Error("INVALID_DATETIME");
  }

  // Giữ đúng thời điểm tuyệt đối, chuyển về UTC.
  return date.toISOString().slice(0, 19).replace("T", " ");
};
const getPagination = (query = {}) => {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 20));

  return {
    page,
    limit,
    offset: (page - 1) * limit,
  };
};

const getAdminChurchId = (req) => {
  // Admin hệ thống được xem tất cả giáo xứ.
  if (req.user?.role === "admin") return null;

  // Admin giáo xứ chỉ được thao tác dữ liệu giáo xứ của mình.
  return req.user?.church_id || null;
};

const appendChurchCondition = (req, conditions, values, alias = "c") => {
  if (req.user?.role === "admin") return;

  const churchId = parsePositiveId(req.user?.church_id);
  if (!churchId) {
    conditions.push("1 = 0");
    return;
  }

  conditions.push(`${alias}.church_id = ?`);
  values.push(churchId);
};

const parsePositiveId = (value) => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const normalizeCampaignStatus = (isActive) => {
  return Number(isActive) === 1 ? "active" : "paused";
};

// ==========================================
// USER: CHƯƠNG TRÌNH LỘC XUÂN ĐANG HOẠT ĐỘNG
// ==========================================

exports.getPublicCampaign = async (req, res) => {
  try {
    // =====================================================
    // 1. LẤY CHIẾN DỊCH LỘC XUÂN ĐANG DIỄN RA
    // Chiến dịch áp dụng toàn hệ thống, không lọc church_id.
    // =====================================================
    const [campaigns] = await db.query(`
      SELECT
        c.id,
        c.name,
        c.slug,
        c.description,
        c.min_account_months,
        c.start_at,
        c.end_at,
        c.max_participants,
        c.budget_limit,
        c.show_popup,
        c.show_banner,
        c.is_active,
        c.created_at
      FROM lucky_campaigns c
      WHERE c.is_active = 1
        AND NOW() BETWEEN c.start_at AND c.end_at
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT 1
    `);

    // Không có chiến dịch đang diễn ra.
    if (!campaigns.length) {
      return res.json({
        success: true,
        message: "Hiện chưa có chương trình Lộc Xuân",
        data: null,
      });
    }

    const campaign = campaigns[0];

    // =====================================================
    // 2. LẤY DANH SÁCH GIẢI THƯỞNG ĐANG HOẠT ĐỘNG
    // =====================================================
    const [prizes] = await db.query(
      `
        SELECT
          id,
          name,
          prize_type,
          description,
          value_amount,
          bible_reference,
          bible_content,
          image_url,
          sort_order
        FROM lucky_prizes
        WHERE campaign_id = ?
          AND is_active = 1
        ORDER BY sort_order ASC, id ASC
      `,
      [campaign.id],
    );

    // =====================================================
    // 3. CHUẨN HÓA DỮ LIỆU CHIẾN DỊCH
    // =====================================================
    const campaignData = {
      id: Number(campaign.id),
      name: campaign.name,
      slug: campaign.slug,
      description: campaign.description,

      min_account_months: Number(campaign.min_account_months || 0),

      // Tương thích Frontend phiên bản cũ.
      min_account_age_months: Number(campaign.min_account_months || 0),

      start_at: campaign.start_at,
      end_at: campaign.end_at,

      max_participants:
        campaign.max_participants === null
          ? null
          : Number(campaign.max_participants),

      // Database sử dụng budget_limit.
      // Giữ thêm max_budget để tương thích Frontend.
      budget_limit:
        campaign.budget_limit === null ? null : Number(campaign.budget_limit),

      max_budget:
        campaign.budget_limit === null ? null : Number(campaign.budget_limit),

      // Cấu hình hiển thị Popup và Banner.
      show_popup: Boolean(campaign.show_popup),
      show_banner: Boolean(campaign.show_banner),

      is_active: Boolean(campaign.is_active),

      created_at: campaign.created_at,

      // =================================================
      // 4. DANH SÁCH GIẢI THƯỞNG
      // =================================================
      prizes: prizes.map((item) => ({
        id: Number(item.id),

        name: item.name,

        type: item.prize_type,
        prize_type: item.prize_type,

        description: item.description,

        value_amount: Number(item.value_amount || 0),

        bible_reference: item.bible_reference,

        bible_content: item.prize_type === "bible" ? item.bible_content : null,

        image_url: item.image_url,

        sort_order: Number(item.sort_order || 0),
      })),
    };

    // =====================================================
    // 5. TRẢ KẾT QUẢ
    // =====================================================
    return res.json({
      success: true,
      message: "Lấy chương trình Lộc Xuân thành công",
      data: campaignData,
    });
  } catch (error) {
    console.error("[LUCKY] getPublicCampaign error:", error);

    return sendError(res, error);
  }
};

exports.getMyStatus = async (req, res) => {
  try {
    const data = await LuckyService.getUserStatus(
      req.user.id,
      req.user.church_id,
    );

    return res.json({
      success: true,
      data,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// USER: MỞ LỘC
// ==========================================

exports.claimReward = async (req, res) => {
  try {
    const data = await LuckyService.claimReward(
      req.user.id,
      req.user.church_id,
    );

    return res.json({
      success: true,
      message: "Chúc mừng bạn đã nhận được Lộc Xuân!",
      data,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// USER: GỬI THÔNG TIN NHẬN TIỀN
// ==========================================

exports.submitTransfer = async (req, res) => {
  const requestId = `TRANSFER-${Date.now()}`;

  try {
    const body = req.body || {};

    // Hỗ trợ cả tên trường cũ và mới.
    const reward_id = body.reward_id || body.rewardId;

    const bank_name = body.bank_name;

    const account_number = body.account_number || body.bank_account_number;

    const account_holder = body.account_holder || body.bank_account_name;

    console.log(`========== [${requestId}] SUBMIT TRANSFER ==========`);

    console.log("[TRANSFER] User:", req.user?.id);
    console.log("[TRANSFER] Body keys:", Object.keys(body));
    console.log("[TRANSFER] Normalized:", {
      reward_id,
      bank_name,
      account_number: account_number
        ? `******${String(account_number).slice(-4)}`
        : null,
      account_holder: account_holder ? "Đã nhập" : null,
    });

    if (
      !parsePositiveId(reward_id) ||
      typeof bank_name !== "string" ||
      !bank_name.trim() ||
      typeof account_number !== "string" ||
      !account_number.trim() ||
      typeof account_holder !== "string" ||
      !account_holder.trim()
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_TRANSFER_DATA",
        message: "Vui lòng nhập đầy đủ thông tin ngân hàng và phần thưởng.",
      });
    }

    const normalizedAccountNumber = account_number.trim();

    if (
      normalizedAccountNumber.length < 5 ||
      normalizedAccountNumber.length > 40
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ACCOUNT_NUMBER",
        message: "Số tài khoản ngân hàng không hợp lệ",
      });
    }

    const data = await LuckyService.submitTransfer(
      req.user.id,
      Number(reward_id),
      {
        bank_name: bank_name.trim(),
        account_number: normalizedAccountNumber,
        account_holder: account_holder.trim(),
      },
    );

    console.log(`[${requestId}] SUCCESS`);

    return res.status(201).json({
      success: true,
      message: "Đã gửi yêu cầu nhận tiền. Vui lòng chờ duyệt.",
      data,
    });
  } catch (error) {
    console.error(`[${requestId}] ERROR:`, error.message);
    console.error(error.stack);

    return sendError(res, error);
  }
};

// ==========================================
// USER: LỊCH SỬ NHẬN LỘC
// ==========================================

exports.getMyHistory = async (req, res) => {
  try {
    const [rows] = await db.query(
      `
        SELECT
          r.id,
          r.campaign_id,
          c.name AS campaign_name,
          r.prize_id,
          r.prize_name,
          r.prize_type,
          r.prize_value,
          r.bible_reference,
          r.bible_content,
          r.status,
          r.opened_at,
          t.status AS transfer_status,
          t.admin_note AS transfer_note
        FROM lucky_user_rewards r
        INNER JOIN lucky_campaigns c
          ON c.id = r.campaign_id
        LEFT JOIN lucky_transfer_requests t
          ON t.reward_id = r.id
        WHERE r.user_id = ?
        ORDER BY r.opened_at DESC
        LIMIT 50
      `,
      [req.user.id],
    );

    return res.json({
      success: true,
      data: rows.map((item) => ({
        ...item,
        prize_value: Number(item.prize_value || 0),
        money_amount: Number(item.prize_value || 0),
        claimed_at: item.opened_at,
      })),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: DANH SÁCH CHIẾN DỊCH
// ==========================================

exports.adminCampaigns = async (req, res) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const conditions = [];
    const values = [];

    appendChurchCondition(req, conditions, values);

    if (req.query.keyword) {
      conditions.push("(c.name LIKE ? OR c.slug LIKE ?)");
      values.push(`%${req.query.keyword}%`, `%${req.query.keyword}%`);
    }

    if (req.query.is_active !== undefined && req.query.is_active !== "") {
      conditions.push("c.is_active = ?");
      values.push(Number(req.query.is_active) ? 1 : 0);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const [rows] = await db.query(
      `
        SELECT
          c.id,
          c.church_id,
          c.name,
          c.slug,
          c.description,
          c.min_account_months,
          c.start_at,
          c.end_at,
          c.is_active,
          c.show_popup,
          c.show_banner,
          c.max_participants,
          c.budget_limit,
          c.created_by,
          c.created_at,
          c.updated_at,
          COALESCE(r.total_claims, 0) AS total_claims,
          COALESCE(r.total_participants, 0) AS total_participants,
          CASE
            WHEN c.is_active = 0 THEN 'paused'
            WHEN NOW() < c.start_at THEN 'upcoming'
            WHEN NOW() > c.end_at THEN 'ended'
            ELSE 'active'
          END AS status
        FROM lucky_campaigns c
        LEFT JOIN (
          SELECT
            campaign_id,
            COUNT(*) AS total_claims,
            COUNT(DISTINCT user_id) AS total_participants
          FROM lucky_user_rewards
          GROUP BY campaign_id
        ) r ON r.campaign_id = c.id
        ${where}
        ORDER BY c.created_at DESC
        LIMIT ? OFFSET ?
      `,
      [...values, limit, offset],
    );

    const [countRows] = await db.query(
      `
        SELECT COUNT(*) AS total
        FROM lucky_campaigns c
        ${where}
      `,
      values,
    );

    return res.json({
      success: true,
      data: rows,
      pagination: {
        page,
        limit,
        total: Number(countRows[0]?.total || 0),
        totalPages: Math.ceil(Number(countRows[0]?.total || 0) / limit),
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: CHI TIẾT CHIẾN DỊCH
// ==========================================

exports.getCampaignDetail = async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);

    if (!id) {
      return res.status(400).json({
        success: false,
        message: "ID chiến dịch không hợp lệ",
      });
    }

    const conditions = ["c.id = ?"];
    const values = [id];

    appendChurchCondition(req, conditions, values);

    const [rows] = await db.query(
      `
        SELECT c.*
        FROM lucky_campaigns c
        WHERE ${conditions.join(" AND ")}
        LIMIT 1
      `,
      values,
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy chiến dịch",
      });
    }

    return res.json({
      success: true,
      data: {
        ...rows[0],
        min_account_age_months: rows[0].min_account_months,
        max_claims: rows[0].max_participants,
        status: normalizeCampaignStatus(rows[0].is_active),
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: TẠO CHIẾN DỊCH
// ==========================================

exports.createCampaign = async (req, res) => {
  try {
    const {
      church_id,
      name,
      slug,
      description,
      start_at,
      end_at,
      min_account_months,
      min_account_age_months,
      max_participants,
      max_claims,
      budget_limit,
      show_popup = 1,
      show_banner = 1,
      is_active = 0,
    } = req.body || {};

    const minMonths = Number(min_account_months ?? min_account_age_months ?? 3);

    const maxParticipants = max_participants ?? max_claims ?? null;

    if (!name?.trim() || !slug?.trim() || !start_at || !end_at) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng nhập tên, slug và thời gian chiến dịch",
      });
    }

    const startDate = new Date(start_at);
    const endDate = new Date(end_at);
    const maxNumber =
      maxParticipants === null || maxParticipants === ""
        ? null
        : Number(maxParticipants);
    const budgetNumber =
      budget_limit === null || budget_limit === ""
        ? null
        : Number(budget_limit);

    if (
      !Number.isFinite(minMonths) ||
      minMonths < 0 ||
      Number.isNaN(startDate.getTime()) ||
      Number.isNaN(endDate.getTime()) ||
      endDate <= startDate ||
      (maxNumber !== null && (!Number.isInteger(maxNumber) || maxNumber < 1)) ||
      (budgetNumber !== null &&
        (!Number.isFinite(budgetNumber) || budgetNumber < 0))
    ) {
      return res.status(400).json({
        success: false,
        message: "Thời gian hoặc điều kiện chiến dịch không hợp lệ",
      });
    }

    let campaignChurchId = church_id || null;

    if (req.user.role !== "admin") {
      campaignChurchId = req.user.church_id;

      if (!campaignChurchId) {
        return res.status(403).json({
          success: false,
          message: "Không xác định được giáo xứ quản lý",
        });
      }
    }

    const [result] = await db.query(
      `
        INSERT INTO lucky_campaigns (
          church_id,
          name,
          slug,
          description,
          min_account_months,
          start_at,
          end_at,
          is_active,
          show_popup,
          show_banner,
          max_participants,
          budget_limit,
          created_by
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        campaignChurchId,
        name.trim(),
        slug.trim(),
        description || null,
        minMonths,
        start_at,
        end_at,
        Number(is_active) ? 1 : 0,
        Number(show_popup) ? 1 : 0,
        Number(show_banner) ? 1 : 0,
        maxNumber,
        budgetNumber,
        req.user.id,
      ],
    );

    return res.status(201).json({
      success: true,
      message: "Tạo chiến dịch thành công",
      data: { id: result.insertId },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: CẬP NHẬT CHIẾN DỊCH
// ==========================================

exports.updateCampaign = async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);

    if (!id) {
      return res.status(400).json({
        success: false,
        message: "ID chiến dịch không hợp lệ",
      });
    }

    let startAt;
    let endAt;

    try {
      startAt = toMySQLDateTime(req.body.start_at);
      endAt = toMySQLDateTime(req.body.end_at);
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: "Ngày giờ bắt đầu hoặc kết thúc không hợp lệ",
      });
    }

    if (startAt && endAt && new Date(startAt) > new Date(endAt)) {
      return res.status(400).json({
        success: false,
        message: "Thời gian kết thúc phải sau thời gian bắt đầu",
      });
    }

    const fields = {
      name: req.body.name,
      slug: req.body.slug,
      description: req.body.description,
      min_account_months:
        req.body.min_account_months ?? req.body.min_account_age_months,
      start_at: startAt,
      end_at: endAt,
      show_popup: req.body.show_popup,
      show_banner: req.body.show_banner,
      max_participants: req.body.max_participants ?? req.body.max_claims,
      budget_limit: req.body.budget_limit,
    };

    const updates = [];
    const values = [];

    Object.entries(fields).forEach(([column, value]) => {
      if (value !== undefined) {
        updates.push(`${column} = ?`);
        values.push(value === "" ? null : value);
      }
    });

    if (!updates.length) {
      return res.status(400).json({
        success: false,
        message: "Không có dữ liệu cần cập nhật",
      });
    }

    const conditions = ["id = ?"];
    values.push(id);

    if (req.user.role !== "admin") {
      if (!req.user.church_id) {
        return res.status(403).json({
          success: false,
          message: "Không xác định được giáo xứ quản lý",
        });
      }

      conditions.push("church_id = ?");
      values.push(req.user.church_id);
    }

    const [result] = await db.query(
      `
        UPDATE lucky_campaigns
        SET ${updates.join(", ")}
        WHERE ${conditions.join(" AND ")}
      `,
      values,
    );

    if (!result.affectedRows) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy chiến dịch",
      });
    }

    return res.json({
      success: true,
      message: "Cập nhật chiến dịch thành công",
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: CẬP NHẬT TRẠNG THÁI CHIẾN DỊCH
// ==========================================

exports.updateCampaignStatus = async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    const { status, is_active } = req.body || {};

    let activeValue;

    if (is_active !== undefined) {
      activeValue = Number(is_active) ? 1 : 0;
    } else if (["active", "draft", "paused", "ended"].includes(status)) {
      activeValue = status === "active" ? 1 : 0;
    } else {
      return res.status(400).json({
        success: false,
        message: "Trạng thái chiến dịch không hợp lệ",
      });
    }

    if (!id) {
      return res.status(400).json({
        success: false,
        message: "ID chiến dịch không hợp lệ",
      });
    }

    const conditions = ["id = ?"];
    const values = [activeValue, id];

    if (req.user.role !== "admin") {
      conditions.push("church_id = ?");
      values.push(req.user.church_id);
    }

    const [result] = await db.query(
      `
        UPDATE lucky_campaigns
        SET is_active = ?
        WHERE ${conditions.join(" AND ")}
      `,
      values,
    );

    if (!result.affectedRows) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy chiến dịch",
      });
    }

    return res.json({
      success: true,
      message: "Cập nhật trạng thái chiến dịch thành công",
      data: { is_active: activeValue },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: DANH SÁCH PHẦN QUÀ
// ==========================================

exports.getPrizes = async (req, res) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const conditions = [];
    const values = [];

    if (req.query.campaign_id) {
      conditions.push("p.campaign_id = ?");
      values.push(req.query.campaign_id);
    }

    if (req.query.prize_type) {
      conditions.push("p.prize_type = ?");
      values.push(req.query.prize_type);
    }

    if (req.query.keyword) {
      conditions.push("p.name LIKE ?");
      values.push(`%${req.query.keyword}%`);
    }

    if (req.user.role !== "admin") {
      conditions.push("c.church_id = ?");
      values.push(req.user.church_id);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const [rows] = await db.query(
      `
        SELECT
          p.*,
          c.name AS campaign_name,
          p.prize_type AS type,
          p.value_amount AS money_amount,
          p.awarded_count AS claimed_quantity
        FROM lucky_prizes p
        INNER JOIN lucky_campaigns c
          ON c.id = p.campaign_id
        ${where}
        ORDER BY p.campaign_id DESC, p.sort_order ASC, p.id DESC
        LIMIT ? OFFSET ?
      `,
      [...values, limit, offset],
    );

    const [countRows] = await db.query(
      `
        SELECT COUNT(*) AS total
        FROM lucky_prizes p
        INNER JOIN lucky_campaigns c
          ON c.id = p.campaign_id
        ${where}
      `,
      values,
    );

    return res.json({
      success: true,
      data: rows,
      pagination: {
        page,
        limit,
        total: Number(countRows[0]?.total || 0),
        totalPages: Math.ceil(Number(countRows[0]?.total || 0) / limit),
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: CHI TIẾT PHẦN QUÀ
// ==========================================

exports.getPrizeDetail = async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);

    if (!id) {
      return res.status(400).json({
        success: false,
        message: "ID phần quà không hợp lệ",
      });
    }

    const conditions = ["p.id = ?"];
    const values = [id];

    if (req.user.role !== "admin") {
      conditions.push("c.church_id = ?");
      values.push(req.user.church_id);
    }

    const [rows] = await db.query(
      `
        SELECT
          p.*,
          p.prize_type AS type,
          p.value_amount AS money_amount,
          p.awarded_count AS claimed_quantity,
          c.name AS campaign_name
        FROM lucky_prizes p
        INNER JOIN lucky_campaigns c
          ON c.id = p.campaign_id
        WHERE ${conditions.join(" AND ")}
        LIMIT 1
      `,
      values,
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy phần quà",
      });
    }

    return res.json({
      success: true,
      data: rows[0],
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: TẠO PHẦN QUÀ
// ==========================================

exports.createPrize = async (req, res) => {
  try {
    const {
      campaign_id,
      name,
      prize_type,
      type,
      description,
      image_url,
      value_amount,
      money_amount,
      probability = 1,
      bible_reference,
      bible_content,
      quantity = null,
      sort_order = 0,
      is_active = 1,
    } = req.body || {};

    const finalType = prize_type || type;
    const finalValue = value_amount ?? money_amount ?? 0;

    if (
      !parsePositiveId(campaign_id) ||
      !name?.trim() ||
      !PRIZE_TYPES.includes(finalType)
    ) {
      return res.status(400).json({
        success: false,
        message: "Thông tin phần quà không hợp lệ",
      });
    }

    if (
      Number(probability) <= 0 ||
      (quantity !== null && Number(quantity) < 0)
    ) {
      return res.status(400).json({
        success: false,
        message: "Trọng số hoặc số lượng không hợp lệ",
      });
    }

    if (finalType === "money" && Number(finalValue) <= 0) {
      return res.status(400).json({
        success: false,
        message: "Giá trị tiền thưởng phải lớn hơn 0",
      });
    }

    if (finalType === "bible" && !bible_content?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng nhập nội dung lời Chúa",
      });
    }

    const [campaigns] = await db.query(
      `
        SELECT id
        FROM lucky_campaigns
        WHERE id = ?
        ${req.user.role !== "admin" ? "AND church_id = ?" : ""}
        LIMIT 1
      `,
      req.user.role !== "admin"
        ? [campaign_id, req.user.church_id]
        : [campaign_id],
    );

    if (!campaigns.length) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy chiến dịch hoặc bạn không có quyền",
      });
    }

    const [result] = await db.query(
      `
        INSERT INTO lucky_prizes (
          campaign_id,
          prize_type,
          name,
          description,
          image_url,
          value_amount,
          probability,
          bible_reference,
          bible_content,
          quantity,
          is_active,
          sort_order
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        campaign_id,
        finalType,
        name.trim(),
        description || null,
        image_url || null,
        Number(finalValue),
        Number(probability),
        bible_reference || null,
        bible_content || null,
        quantity === null || quantity === "" ? null : Number(quantity),
        Number(is_active) ? 1 : 0,
        Number(sort_order) || 0,
      ],
    );

    return res.status(201).json({
      success: true,
      message: "Thêm phần quà thành công",
      data: { id: result.insertId },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: CẬP NHẬT PHẦN QUÀ
// ==========================================

exports.updatePrize = async (req, res) => {
  const id = parsePositiveId(req.params.id);
  if (!id) {
    return res.status(400).json({
      success: false,
      code: "INVALID_PRIZE_ID",
      message: "ID phần quà không hợp lệ",
    });
  }

  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const [currentRows] = await connection.query(
      `
        SELECT p.*, c.church_id
        FROM lucky_prizes p
        INNER JOIN lucky_campaigns c ON c.id = p.campaign_id
        WHERE p.id = ?
        FOR UPDATE
      `,
      [id],
    );

    if (!currentRows.length) throw new Error("PRIZE_NOT_FOUND");

    const current = currentRows[0];
    if (
      req.user.role !== "admin" &&
      Number(current.church_id) !== Number(req.user.church_id)
    ) {
      await connection.rollback();
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN",
        message: "Bạn không có quyền chỉnh sửa phần quà này",
      });
    }

    const body = req.body || {};
    const nextCampaignId =
      body.campaign_id !== undefined
        ? parsePositiveId(body.campaign_id)
        : Number(current.campaign_id);

    if (!nextCampaignId) throw new Error("INVALID_PRIZE_DATA");

    // If campaign_id changes, verify destination campaign ownership too.
    const [targetCampaigns] = await connection.query(
      `
        SELECT id, church_id
        FROM lucky_campaigns
        WHERE id = ?
        LIMIT 1
        FOR UPDATE
      `,
      [nextCampaignId],
    );

    if (!targetCampaigns.length) throw new Error("CAMPAIGN_NOT_FOUND");

    if (
      req.user.role !== "admin" &&
      Number(targetCampaigns[0].church_id) !== Number(req.user.church_id)
    ) {
      await connection.rollback();
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN",
        message: "Bạn không có quyền chuyển phần quà sang chiến dịch này",
      });
    }

    const nextType = body.prize_type ?? body.type ?? current.prize_type;
    const nextName =
      body.name !== undefined ? String(body.name).trim() : current.name;
    const nextValue = Number(
      body.value_amount ?? body.money_amount ?? current.value_amount ?? 0,
    );
    const nextProbability = Number(body.probability ?? current.probability);
    const nextQuantity =
      body.quantity === undefined
        ? current.quantity
        : body.quantity === "" || body.quantity === null
          ? null
          : Number(body.quantity);

    if (
      !PRIZE_TYPES.includes(nextType) ||
      !nextName ||
      !Number.isFinite(nextValue) ||
      nextValue < 0 ||
      !Number.isFinite(nextProbability) ||
      nextProbability < 0 ||
      (nextQuantity !== null &&
        (!Number.isInteger(nextQuantity) || nextQuantity < 0))
    ) {
      throw new Error("INVALID_PRIZE_DATA");
    }

    if (nextType === "money" && nextValue <= 0) {
      throw new Error("INVALID_PRIZE_DATA");
    }

    if (
      nextQuantity !== null &&
      nextQuantity < Number(current.awarded_count || 0)
    ) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        code: "QUANTITY_BELOW_AWARDED",
        message: "Số lượng không thể nhỏ hơn số phần quà đã trao",
      });
    }

    const updates = {
      campaign_id: nextCampaignId,
      prize_type: nextType,
      name: nextName,
      value_amount: nextValue,
      probability: nextProbability,
      quantity: nextQuantity,
    };

    const optionalFields = [
      "description",
      "image_url",
      "bible_reference",
      "bible_content",
      "is_active",
      "sort_order",
    ];

    for (const field of optionalFields) {
      if (body[field] !== undefined) {
        updates[field] =
          field === "is_active"
            ? Number(body[field])
              ? 1
              : 0
            : body[field] === ""
              ? null
              : body[field];
      }
    }

    if (
      nextType === "bible" &&
      !String(updates.bible_content ?? current.bible_content ?? "").trim()
    ) {
      throw new Error("INVALID_PRIZE_DATA");
    }

    const setSql = Object.keys(updates)
      .map((column) => `\`${column}\` = ?`)
      .join(", ");

    await connection.query(`UPDATE lucky_prizes SET ${setSql} WHERE id = ?`, [
      ...Object.values(updates),
      id,
    ]);

    await connection.commit();

    return res.json({
      success: true,
      message: "Cập nhật phần quà thành công",
      data: { id },
    });
  } catch (error) {
    await connection.rollback();
    return sendError(res, error);
  } finally {
    connection.release();
  }
};

// ==========================================
// ADMIN: NHẬP KHO THẺ CÀO
// ==========================================

exports.importInventory = async (req, res) => {
  const { prize_id, cards } = req.body || {};

  if (
    !parsePositiveId(prize_id) ||
    !Array.isArray(cards) ||
    cards.length === 0 ||
    cards.length > 500
  ) {
    return res.status(400).json({
      success: false,
      message: "Dữ liệu thẻ cào không hợp lệ (tối đa 500 thẻ/lần)",
    });
  }

  const normalized = cards
    .map((item) => ({
      card_code: String(item?.card_code || "").trim(),
      serial_number: String(
        item?.serial_number || item?.card_serial || "",
      ).trim(),
    }))
    .filter((item) => item.card_code);

  if (!normalized.length) {
    return res.status(400).json({
      success: false,
      message: "Không có mã thẻ hợp lệ",
    });
  }

  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const [prizes] = await connection.query(
      `
        SELECT p.id
        FROM lucky_prizes p
        INNER JOIN lucky_campaigns c
          ON c.id = p.campaign_id
        WHERE p.id = ?
          AND p.prize_type = 'scratch'
          ${req.user.role !== "admin" ? "AND c.church_id = ?" : ""}
        FOR UPDATE
      `,
      req.user.role !== "admin" ? [prize_id, req.user.church_id] : [prize_id],
    );

    if (!prizes.length) {
      throw new Error("PRIZE_NOT_FOUND");
    }

    for (let index = 0; index < normalized.length; index += 1) {
      const item = normalized[index];

      // Bảng inventory yêu cầu serial_number NOT NULL.
      const serialNumber =
        item.serial_number || `AUTO-${prize_id}-${crypto.randomUUID()}`;

      if (serialNumber.length > 255) {
        throw new Error("INVALID_INVENTORY_DATA");
      }

      await connection.query(
        `
          INSERT INTO lucky_prize_inventory (
            prize_id,
            serial_number,
            card_code_encrypted,
            status
          )
          VALUES (?, ?, ?, 'available')
        `,
        [prize_id, serialNumber, encrypt(item.card_code)],
      );
    }

    await connection.query(
      `
        UPDATE lucky_prizes
        SET quantity = COALESCE(quantity, 0) + ?
        WHERE id = ?
      `,
      [normalized.length, prize_id],
    );

    await connection.commit();

    return res.json({
      success: true,
      message: `Đã nhập ${normalized.length} thẻ vào kho`,
      data: { imported: normalized.length },
    });
  } catch (error) {
    await connection.rollback();
    return sendError(res, error);
  } finally {
    connection.release();
  }
};

// ==========================================
// ADMIN: DANH SÁCH KHO THẺ
// Không trả mã thẻ đã mã hóa ra Frontend.
// ==========================================

exports.getInventory = async (req, res) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const conditions = [];
    const values = [];

    if (req.query.prize_id) {
      conditions.push("i.prize_id = ?");
      values.push(req.query.prize_id);
    }

    if (req.query.status) {
      conditions.push("i.status = ?");
      values.push(req.query.status);
    }

    if (req.user.role !== "admin") {
      conditions.push("c.church_id = ?");
      values.push(req.user.church_id);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const [rows] = await db.query(
      `
        SELECT
          i.id,
          i.prize_id,
          p.name AS prize_name,
          p.campaign_id,
          c.name AS campaign_name,
          i.serial_number,
          i.status,
          i.reserved_reward_id,
          i.created_at,
          i.used_at
        FROM lucky_prize_inventory i
        INNER JOIN lucky_prizes p ON p.id = i.prize_id
        INNER JOIN lucky_campaigns c ON c.id = p.campaign_id
        ${where}
        ORDER BY i.created_at DESC
        LIMIT ? OFFSET ?
      `,
      [...values, limit, offset],
    );

    const [countRows] = await db.query(
      `
        SELECT COUNT(*) AS total
        FROM lucky_prize_inventory i
        INNER JOIN lucky_prizes p ON p.id = i.prize_id
        INNER JOIN lucky_campaigns c ON c.id = p.campaign_id
        ${where}
      `,
      values,
    );

    return res.json({
      success: true,
      data: rows,
      pagination: {
        page,
        limit,
        total: Number(countRows[0]?.total || 0),
        totalPages: Math.ceil(Number(countRows[0]?.total || 0) / limit),
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: DANH SÁCH YÊU CẦU CHUYỂN KHOẢN
// ==========================================

exports.adminTransfers = async (req, res) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const status = req.query.status || "pending";

    if (status !== "all" && !TRANSFER_STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Trạng thái không hợp lệ",
      });
    }

    const conditions = [];
    const values = [];

    if (status !== "all") {
      conditions.push("t.status = ?");
      values.push(status);
    }

    // Admin hệ thống xem tất cả.
    // Các tài khoản quản trị khác chỉ xem dữ liệu thuộc giáo xứ của mình.
    if (req.user.role !== "admin") {
      conditions.push("c.church_id = ?");
      values.push(req.user.church_id);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const [rows] = await db.query(
      `
        SELECT
          t.id,
          t.reward_id,
          t.user_id,
          a.full_name,
          a.username,
          t.amount,
          t.bank_name,
          t.bank_account_number_encrypted,
          t.bank_account_name,
          t.status,
          t.admin_note,
          t.reviewed_by,
          t.reviewed_at,
          t.paid_at,
          t.created_at,
          r.prize_name,
          r.campaign_id,
          c.name AS campaign_name
        FROM lucky_transfer_requests t
        INNER JOIN lucky_user_rewards r
          ON r.id = t.reward_id
        INNER JOIN lucky_campaigns c
          ON c.id = r.campaign_id
        LEFT JOIN admins a
          ON a.id = t.user_id
        ${where}
        ORDER BY t.created_at DESC
        LIMIT ? OFFSET ?
      `,
      [...values, limit, offset],
    );

    const [countRows] = await db.query(
      `
        SELECT COUNT(*) AS total
        FROM lucky_transfer_requests t
        INNER JOIN lucky_user_rewards r
          ON r.id = t.reward_id
        INNER JOIN lucky_campaigns c
          ON c.id = r.campaign_id
        ${where}
      `,
      values,
    );

    const data = rows.map((item) => {
      // Giải mã số tài khoản để quản trị viên thực hiện chuyển khoản.
      const accountNumber = decrypt(item.bank_account_number_encrypted);

      if (!accountNumber) {
        throw new Error(
          `Không thể giải mã số tài khoản của yêu cầu #${item.id}`,
        );
      }

      const { bank_account_number_encrypted, ...safeItem } = item;

      return {
        ...safeItem,

        // Số tiền
        amount: Number(item.amount || 0),

        // Thông tin ngân hàng đầy đủ cho quản trị viên chuyển khoản
        bank_name: item.bank_name,
        bank_account_number: accountNumber,
        account_number: accountNumber,
        bank_account_name: item.bank_account_name,
        account_holder: item.bank_account_name,
      };
    });

    return res.json({
      success: true,
      data,
      pagination: {
        page,
        limit,
        total: Number(countRows[0]?.total || 0),
        totalPages: Math.ceil(Number(countRows[0]?.total || 0) / limit),
      },
    });
  } catch (error) {
    console.error("[LUCKY ADMIN TRANSFERS]", error);
    return sendError(res, error);
  }
};
// ==========================================
// ADMIN: DUYỆT / TỪ CHỐI / XÁC NHẬN ĐÃ CHUYỂN
// ==========================================

exports.reviewTransfer = async (req, res) => {
  const id = parsePositiveId(req.params.id);
  const { status, admin_note } = req.body || {};

  if (!id) {
    return res.status(400).json({
      success: false,
      code: "INVALID_TRANSFER_ID",
      message: "ID yêu cầu không hợp lệ",
    });
  }

  if (!["approved", "rejected", "paid"].includes(status)) {
    return res.status(400).json({
      success: false,
      code: "INVALID_TRANSFER_STATUS",
      message: "Trạng thái duyệt không hợp lệ",
    });
  }

  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      `
        SELECT t.*, r.id AS linked_reward_id, c.church_id
        FROM lucky_transfer_requests t
        INNER JOIN lucky_user_rewards r ON r.id = t.reward_id
        INNER JOIN lucky_campaigns c ON c.id = r.campaign_id
        WHERE t.id = ?
        LIMIT 1
        FOR UPDATE
      `,
      [id],
    );

    if (!rows.length) throw new Error("TRANSFER_NOT_FOUND");

    const transfer = rows[0];

    if (
      req.user.role !== "admin" &&
      Number(transfer.church_id) !== Number(req.user.church_id)
    ) {
      await connection.rollback();
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN",
        message: "Bạn không có quyền duyệt yêu cầu này",
      });
    }

    const allowedTransitions = {
      pending: ["approved", "rejected"],
      approved: ["paid"],
      rejected: [],
      paid: [],
    };

    if (!(allowedTransitions[transfer.status] || []).includes(status)) {
      throw new Error(
        status === "paid" && transfer.status !== "approved"
          ? "TRANSFER_MUST_APPROVE_FIRST"
          : "TRANSFER_INVALID_TRANSITION",
      );
    }

    await connection.query(
      `
        UPDATE lucky_transfer_requests
        SET
          status = ?,
          admin_note = ?,
          reviewed_by = ?,
          reviewed_at = NOW(),
          paid_at = CASE WHEN ? = 'paid' THEN NOW() ELSE NULL END
        WHERE id = ?
      `,
      [
        status,
        admin_note === undefined
          ? transfer.admin_note
          : String(admin_note).trim() || null,
        req.user.id,
        status,
        id,
      ],
    );

    const rewardStatus =
      status === "approved"
        ? "approved"
        : status === "rejected"
          ? "rejected"
          : "fulfilled";

    await connection.query(
      `
        UPDATE lucky_user_rewards
        SET status = ?
        WHERE id = ?
      `,
      [rewardStatus, transfer.reward_id],
    );

    await connection.commit();

    return res.json({
      success: true,
      message:
        status === "paid"
          ? "Đã xác nhận chuyển tiền thành công"
          : status === "approved"
            ? "Đã duyệt yêu cầu nhận tiền"
            : "Đã từ chối yêu cầu nhận tiền",
      data: { id, status, reward_status: rewardStatus },
    });
  } catch (error) {
    await connection.rollback();
    return sendError(res, error);
  } finally {
    connection.release();
  }
};

// ==========================================
// ADMIN: LỊCH SỬ NHẬN LỘC
// ==========================================

exports.getHistory = async (req, res) => {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const conditions = [];
    const values = [];

    if (req.query.campaign_id) {
      conditions.push("r.campaign_id = ?");
      values.push(req.query.campaign_id);
    }

    if (req.query.prize_type) {
      conditions.push("r.prize_type = ?");
      values.push(req.query.prize_type);
    }

    if (req.query.keyword) {
      conditions.push(
        "(a.full_name LIKE ? OR a.username LIKE ? OR r.prize_name LIKE ?)",
      );
      values.push(
        `%${req.query.keyword}%`,
        `%${req.query.keyword}%`,
        `%${req.query.keyword}%`,
      );
    }

    if (req.user.role !== "admin") {
      conditions.push("c.church_id = ?");
      values.push(req.user.church_id);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const [rows] = await db.query(
      `
        SELECT
          r.id,
          r.campaign_id,
          c.name AS campaign_name,
          r.user_id,
          a.full_name,
          a.username,
          r.prize_id,
          r.prize_name,
          r.prize_type,
          r.prize_value,
          r.status,
          r.opened_at,
          t.status AS transfer_status
        FROM lucky_user_rewards r
        INNER JOIN lucky_campaigns c ON c.id = r.campaign_id
        LEFT JOIN admins a ON a.id = r.user_id
        LEFT JOIN lucky_transfer_requests t ON t.reward_id = r.id
        ${where}
        ORDER BY r.opened_at DESC
        LIMIT ? OFFSET ?
      `,
      [...values, limit, offset],
    );

    const [countRows] = await db.query(
      `
        SELECT COUNT(*) AS total
        FROM lucky_user_rewards r
        INNER JOIN lucky_campaigns c ON c.id = r.campaign_id
        LEFT JOIN admins a ON a.id = r.user_id
        ${where}
      `,
      values,
    );

    return res.json({
      success: true,
      data: rows.map((item) => ({
        ...item,
        prize_value: Number(item.prize_value || 0),
      })),
      pagination: {
        page,
        limit,
        total: Number(countRows[0]?.total || 0),
        totalPages: Math.ceil(Number(countRows[0]?.total || 0) / limit),
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: THỐNG KÊ
// ==========================================

exports.adminStatistics = async (req, res) => {
  try {
    const campaignConditions = [];
    const campaignValues = [];

    appendChurchCondition(req, campaignConditions, campaignValues, "c");

    const campaignWhere = campaignConditions.length
      ? `WHERE ${campaignConditions.join(" AND ")}`
      : "";

    const [campaigns] = await db.query(
      `
        SELECT
          c.id,
          c.name,
          c.slug,
          c.is_active,
          c.max_participants,
          c.start_at,
          c.end_at,
          c.created_at,
          COALESCE(r.total_claims, 0) AS total_claims,
          COALESCE(r.total_participants, 0) AS total_participants,
          CASE
            WHEN c.is_active = 0 THEN 'paused'
            WHEN NOW() < c.start_at THEN 'upcoming'
            WHEN NOW() > c.end_at THEN 'ended'
            ELSE 'active'
          END AS status
        FROM lucky_campaigns c
        LEFT JOIN (
          SELECT
            campaign_id,
            COUNT(*) AS total_claims,
            COUNT(DISTINCT user_id) AS total_participants
          FROM lucky_user_rewards
          GROUP BY campaign_id
        ) r ON r.campaign_id = c.id
        ${campaignWhere}
        ORDER BY c.created_at DESC
      `,
      campaignValues,
    );

    const prizeConditions = [];
    const prizeValues = [];

    if (req.user.role !== "admin") {
      prizeConditions.push("c.church_id = ?");
      prizeValues.push(req.user.church_id);
    }

    const prizeWhere = prizeConditions.length
      ? `WHERE ${prizeConditions.join(" AND ")}`
      : "";

    const [prizes] = await db.query(
      `
        SELECT
          p.id,
          p.campaign_id,
          c.name AS campaign_name,
          p.name,
          p.prize_type,
          p.prize_type AS type,
          p.quantity,
          p.awarded_count,
          p.awarded_count AS claimed_quantity,
          p.probability,
          p.value_amount,
          p.is_active
        FROM lucky_prizes p
        INNER JOIN lucky_campaigns c ON c.id = p.campaign_id
        ${prizeWhere}
        ORDER BY p.campaign_id DESC, p.sort_order ASC
      `,
      prizeValues,
    );

    const transferConditions = [];
    const transferValues = [];

    if (req.user.role !== "admin") {
      transferConditions.push("c.church_id = ?");
      transferValues.push(req.user.church_id);
    }

    const transferWhere = transferConditions.length
      ? `WHERE ${transferConditions.join(" AND ")}`
      : "";

    const [transfers] = await db.query(
      `
        SELECT
          t.status,
          COUNT(*) AS total,
          COALESCE(SUM(t.amount), 0) AS total_amount
        FROM lucky_transfer_requests t
        INNER JOIN lucky_user_rewards r ON r.id = t.reward_id
        INNER JOIN lucky_campaigns c ON c.id = r.campaign_id
        ${transferWhere}
        GROUP BY t.status
      `,
      transferValues,
    );

    const [summaryRows] = await db.query(
      `
        SELECT
          COUNT(*) AS total_rewards,
          COUNT(DISTINCT r.user_id) AS total_users
        FROM lucky_user_rewards r
        INNER JOIN lucky_campaigns c ON c.id = r.campaign_id
        ${campaignWhere}
      `,
      campaignValues,
    );

    const [inventoryRows] = await db.query(
      `
        SELECT
          i.status,
          COUNT(*) AS total
        FROM lucky_prize_inventory i
        INNER JOIN lucky_prizes p ON p.id = i.prize_id
        INNER JOIN lucky_campaigns c ON c.id = p.campaign_id
        ${prizeWhere}
        GROUP BY i.status
      `,
      prizeValues,
    );

    return res.json({
      success: true,
      data: {
        campaigns,
        prizes,
        transfers,
        summary: {
          total_rewards: Number(summaryRows[0]?.total_rewards || 0),
          total_users: Number(summaryRows[0]?.total_users || 0),
        },
        inventory: inventoryRows,
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

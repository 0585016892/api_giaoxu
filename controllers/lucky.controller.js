const db = require("../config/db");
const LuckyService = require("../services/lucky.service");
const { encrypt, decrypt } = require("../services/luckyCrypto.service");

const sendError = (res, error) => {
  const messages = {
    NO_ACTIVE_CAMPAIGN: [404, "Hiện chưa có chương trình Lộc Xuân"],
    ACCOUNT_NOT_FOUND: [404, "Không tìm thấy tài khoản"],
    ACCOUNT_TOO_NEW: [403, "Tài khoản chưa đủ 3 tháng để nhận lộc"],
    ALREADY_CLAIMED: [409, "Bạn đã nhận lộc trong chiến dịch này"],
    CAMPAIGN_LIMIT_REACHED: [409, "Chương trình đã hết lượt nhận"],
    NO_PRIZE_AVAILABLE: [409, "Hiện không còn phần quà khả dụng"],
    PRIZE_INVENTORY_EMPTY: [409, "Kho thẻ cào đã hết"],
    REWARD_NOT_FOUND: [404, "Không tìm thấy phần thưởng tiền mặt"],
    TRANSFER_ALREADY_SUBMITTED: [409, "Bạn đã gửi thông tin nhận tiền"],
  };
  //log ở đây nhé
  const result = messages[error.message];

  if (result) {
    return res.status(result[0]).json({
      success: false,
      code: error.message,
      message: result[1],
    });
  }

  console.error("[LUCKY ERROR]", error);

  return res.status(500).json({
    success: false,
    code: "LUCKY_INTERNAL_ERROR",
    message: "Đã xảy ra lỗi. Vui lòng thử lại sau.",
  });
};

exports.getPublicCampaign = async (req, res) => {
  try {
    const campaign = await LuckyService.getCampaign(db, req.user?.church_id);

    if (!campaign) {
      return res.json({
        success: true,
        data: null,
      });
    }

    const [prizes] = await db.query(
      `
        SELECT
          id,
          name,
          type,
          description,
          money_amount,
          bible_content,
          bible_reference,
          quantity,
          claimed_quantity
        FROM lucky_prizes
        WHERE campaign_id = ?
          AND is_active = 1
        ORDER BY sort_order ASC, id ASC
      `,
      [campaign.id],
    );

    return res.json({
      success: true,
      data: {
        id: campaign.id,
        name: campaign.name,
        description: campaign.description,
        start_at: campaign.start_at,
        end_at: campaign.end_at,
        min_account_age_months: campaign.min_account_age_months,
        prizes: prizes.map((item) => ({
          id: item.id,
          name: item.name,
          type: item.type,
          description: item.description,
          // Không tiết lộ kho thẻ hoặc số lượng thực tế
        })),
      },
    });
  } catch (error) {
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

exports.submitTransfer = async (req, res) => {
  try {
    const { reward_id, bank_name, account_number, account_holder } =
      req.body || {};

    if (
      !reward_id ||
      !bank_name?.trim() ||
      !account_number?.trim() ||
      !account_holder?.trim()
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_TRANSFER_DATA",
        message: "Vui lòng nhập đầy đủ thông tin ngân hàng",
      });
    }

    if (
      String(account_number).length < 5 ||
      String(account_number).length > 40
    ) {
      return res.status(400).json({
        success: false,
        message: "Số tài khoản ngân hàng không hợp lệ",
      });
    }

    const data = await LuckyService.submitTransfer(req.user.id, reward_id, {
      bank_name,
      account_number,
      account_holder,
    });

    return res.status(201).json({
      success: true,
      message: "Đã gửi yêu cầu nhận tiền. Vui lòng chờ duyệt.",
      data,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.getMyHistory = async (req, res) => {
  try {
    const [rows] = await db.query(
      `
        SELECT
          r.id,
          r.campaign_id,
          c.name AS campaign_name,
          r.prize_name,
          r.prize_type,
          r.money_amount,
          r.bible_content,
          r.bible_reference,
          r.claimed_at,
          t.status AS transfer_status
        FROM lucky_user_rewards r
        INNER JOIN lucky_campaigns c
          ON c.id = r.campaign_id
        LEFT JOIN lucky_transfer_requests t
          ON t.reward_id = r.id
        WHERE r.user_id = ?
        ORDER BY r.claimed_at DESC
        LIMIT 50
      `,
      [req.user.id],
    );

    return res.json({
      success: true,
      data: rows,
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
    const [rows] = await db.query(
      `
        SELECT *
        FROM lucky_campaigns
        ORDER BY created_at DESC
      `,
    );

    return res.json({ success: true, data: rows });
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
      church_id = null,
      name,
      slug,
      description,
      start_at,
      end_at,
      min_account_age_months = 3,
      max_claims = null,
    } = req.body || {};

    if (!name || !slug || !start_at || !end_at) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng nhập tên, slug và thời gian chiến dịch",
      });
    }

    if (
      Number(min_account_age_months) < 0 ||
      new Date(end_at) <= new Date(start_at)
    ) {
      return res.status(400).json({
        success: false,
        message: "Thời gian hoặc điều kiện chiến dịch không hợp lệ",
      });
    }

    const [result] = await db.query(
      `
        INSERT INTO lucky_campaigns (
          church_id,
          name,
          slug,
          description,
          start_at,
          end_at,
          min_account_age_months,
          max_claims,
          created_by
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        church_id,
        name.trim(),
        slug.trim(),
        description || null,
        start_at,
        end_at,
        min_account_age_months,
        max_claims || null,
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
// ADMIN: CẬP NHẬT TRẠNG THÁI CHIẾN DỊCH
// ==========================================

exports.updateCampaignStatus = async (req, res) => {
  try {
    const { status } = req.body;

    if (!["draft", "active", "paused", "ended"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Trạng thái chiến dịch không hợp lệ",
      });
    }

    const [result] = await db.query(
      `
        UPDATE lucky_campaigns
        SET status = ?, updated_by = ?
        WHERE id = ?
      `,
      [status, req.user.id, req.params.id],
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
// ADMIN: THÊM PHẦN QUÀ
// ==========================================

exports.createPrize = async (req, res) => {
  try {
    const {
      campaign_id,
      name,
      type,
      description,
      probability = 1,
      money_amount = 0,
      bible_content,
      bible_reference,
      quantity = 0,
      sort_order = 0,
    } = req.body || {};

    if (
      !campaign_id ||
      !name ||
      !["scratch", "money", "bible"].includes(type)
    ) {
      return res.status(400).json({
        success: false,
        message: "Thông tin phần quà không hợp lệ",
      });
    }

    if (Number(probability) <= 0 || Number(quantity) < 0) {
      return res.status(400).json({
        success: false,
        message: "Trọng số hoặc số lượng không hợp lệ",
      });
    }

    if (type === "money" && Number(money_amount) <= 0) {
      return res.status(400).json({
        success: false,
        message: "Giá trị tiền thưởng phải lớn hơn 0",
      });
    }

    if (type === "bible" && !bible_content) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng nhập nội dung lời Chúa",
      });
    }

    const [result] = await db.query(
      `
        INSERT INTO lucky_prizes (
          campaign_id,
          name,
          type,
          description,
          probability,
          money_amount,
          bible_content,
          bible_reference,
          quantity,
          sort_order
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        campaign_id,
        name.trim(),
        type,
        description || null,
        probability,
        money_amount,
        bible_content || null,
        bible_reference || null,
        quantity,
        sort_order,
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
// ADMIN: NHẬP KHO THẺ CÀO
// ==========================================

exports.importInventory = async (req, res) => {
  const { prize_id, provider, denomination, cards } = req.body || {};

  if (
    !prize_id ||
    !Array.isArray(cards) ||
    cards.length === 0 ||
    cards.length > 500
  ) {
    return res.status(400).json({
      success: false,
      message: "Dữ liệu thẻ cào không hợp lệ (tối đa 500 thẻ/lần)",
    });
  }

  const normalized = cards.filter(
    (item) => item?.card_code && String(item.card_code).trim(),
  );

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
        SELECT *
        FROM lucky_prizes
        WHERE id = ?
          AND type = 'scratch'
        FOR UPDATE
      `,
      [prize_id],
    );

    if (!prizes.length) {
      throw new Error("PRIZE_NOT_FOUND");
    }

    for (const item of normalized) {
      await connection.query(
        `
          INSERT INTO lucky_prize_inventory (
            prize_id,
            provider,
            denomination,
            card_code_encrypted,
            card_serial_encrypted
          )
          VALUES (?, ?, ?, ?, ?)
        `,
        [
          prize_id,
          provider || null,
          denomination || null,
          encrypt(item.card_code),
          item.card_serial ? encrypt(item.card_serial) : null,
        ],
      );
    }

    await connection.query(
      `
        UPDATE lucky_prizes
        SET quantity = quantity + ?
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
// ADMIN: DANH SÁCH YÊU CẦU CHUYỂN KHOẢN
// ==========================================

exports.adminTransfers = async (req, res) => {
  try {
    const status = req.query.status || "pending";

    const allowed = ["pending", "approved", "rejected", "paid"];

    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Trạng thái không hợp lệ",
      });
    }

    const [rows] = await db.query(
      `
        SELECT
          t.id,
          t.reward_id,
          t.user_id,
          t.amount,
          t.bank_name,
          t.account_number_encrypted,
          t.account_holder_encrypted,
          t.status,
          t.admin_note,
          t.created_at,
          t.reviewed_at
        FROM lucky_transfer_requests t
        WHERE t.status = ?
        ORDER BY t.created_at DESC
        LIMIT 200
      `,
      [status],
    );

    return res.json({
      success: true,
      data: rows.map((item) => ({
        id: item.id,
        reward_id: item.reward_id,
        user_id: item.user_id,
        amount: Number(item.amount),
        bank_name: item.bank_name,
        account_number: decrypt(item.account_number_encrypted),
        account_holder: decrypt(item.account_holder_encrypted),
        status: item.status,
        admin_note: item.admin_note,
        created_at: item.created_at,
        reviewed_at: item.reviewed_at,
      })),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

// ==========================================
// ADMIN: DUYỆT / TỪ CHỐI / XÁC NHẬN ĐÃ CHUYỂN
// ==========================================

exports.reviewTransfer = async (req, res) => {
  const { status, admin_note } = req.body || {};

  if (!["approved", "rejected", "paid"].includes(status)) {
    return res.status(400).json({
      success: false,
      message: "Trạng thái duyệt không hợp lệ",
    });
  }

  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      `
        SELECT *
        FROM lucky_transfer_requests
        WHERE id = ?
        FOR UPDATE
      `,
      [req.params.id],
    );

    if (!rows.length) {
      throw new Error("TRANSFER_NOT_FOUND");
    }

    const transfer = rows[0];

    if (transfer.status === "rejected" || transfer.status === "paid") {
      throw new Error("TRANSFER_FINALIZED");
    }

    if (status === "paid" && transfer.status !== "approved") {
      throw new Error("TRANSFER_MUST_APPROVE_FIRST");
    }

    await connection.query(
      `
        UPDATE lucky_transfer_requests
        SET
          status = ?,
          admin_note = ?,
          reviewed_by = ?,
          reviewed_at = NOW(),
          paid_at = CASE
            WHEN ? = 'paid' THEN NOW()
            ELSE paid_at
          END
        WHERE id = ?
      `,
      [status, admin_note || null, req.user.id, status, req.params.id],
    );

    await connection.commit();

    return res.json({
      success: true,
      message: "Cập nhật yêu cầu chuyển khoản thành công",
    });
  } catch (error) {
    await connection.rollback();
    return sendError(res, error);
  } finally {
    connection.release();
  }
};

// ==========================================
// ADMIN: THỐNG KÊ
// ==========================================

exports.adminStatistics = async (req, res) => {
  try {
    const [campaigns] = await db.query(
      `
        SELECT
          id,
          name,
          status,
          total_claims,
          max_claims,
          start_at,
          end_at
        FROM lucky_campaigns
        ORDER BY created_at DESC
      `,
    );

    const [prizes] = await db.query(
      `
        SELECT
          p.id,
          p.campaign_id,
          p.name,
          p.type,
          p.quantity,
          p.claimed_quantity,
          p.probability
        FROM lucky_prizes p
        ORDER BY p.campaign_id DESC, p.sort_order ASC
      `,
    );

    const [transfers] = await db.query(
      `
        SELECT
          status,
          COUNT(*) AS total,
          SUM(amount) AS total_amount
        FROM lucky_transfer_requests
        GROUP BY status
      `,
    );

    return res.json({
      success: true,
      data: {
        campaigns,
        prizes,
        transfers,
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

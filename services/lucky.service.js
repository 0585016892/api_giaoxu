const db = require("../config/db");
const { encrypt, decrypt } = require("./luckyCrypto.service");

const ACCOUNT_TABLE = process.env.LUCKY_ACCOUNT_TABLE || "admins";
const ACCOUNT_ID_COLUMN = process.env.LUCKY_ACCOUNT_ID_COLUMN || "id";
const ACCOUNT_CREATED_COLUMN =
  process.env.LUCKY_ACCOUNT_CREATED_COLUMN || "created_at";

function safeIdentifier(value) {
  if (!/^[a-zA-Z0-9_]+$/.test(value)) {
    throw new Error("Tên bảng hoặc cột cấu hình không hợp lệ");
  }

  return `\`${value}\``;
}

const ACCOUNT_TABLE_SQL = safeIdentifier(ACCOUNT_TABLE);
const ACCOUNT_ID_SQL = safeIdentifier(ACCOUNT_ID_COLUMN);
const ACCOUNT_CREATED_SQL = safeIdentifier(ACCOUNT_CREATED_COLUMN);

function getMinAge(campaign) {
  return Math.max(
    0,
    Number(
      campaign.min_account_months ??
        process.env.LUCKY_MIN_ACCOUNT_AGE_MONTHS ??
        3,
    ),
  );
}

function toNumber(value) {
  return Number(value || 0);
}

function isActive(value) {
  return Number(value) === 1;
}

/**
 * Lấy tài khoản đang hoạt động.
 */
async function getAccount(connection, userId) {
  const [rows] = await connection.query(
    `
      SELECT
        ${ACCOUNT_ID_SQL} AS id,
        ${ACCOUNT_CREATED_SQL} AS created_at,
        is_active
      FROM ${ACCOUNT_TABLE_SQL}
      WHERE ${ACCOUNT_ID_SQL} = ?
      LIMIT 1
    `,
    [userId],
  );

  const account = rows[0] || null;

  if (!account || !isActive(account.is_active)) {
    return null;
  }

  return account;
}

/**
 * Lấy chiến dịch Lộc Xuân toàn hệ thống.
 * Không lọc church_id.
 */
async function getCampaign(connection, churchId = null, lock = false) {
  // Tương thích cách gọi getCampaign(connection, true).
  if (typeof churchId === "boolean") {
    lock = churchId;
  }

  const [rows] = await connection.query(
    `
      SELECT *
      FROM lucky_campaigns
      WHERE is_active = 1
        AND start_at <= NOW()
        AND end_at >= NOW()
      ORDER BY id DESC
      LIMIT 1
      ${lock ? "FOR UPDATE" : ""}
    `,
  );

  return rows[0] || null;
}

/**
 * Tính tuổi tài khoản theo tháng.
 */
async function getAccountAgeMonths(connection, createdAt) {
  const [rows] = await connection.query(
    `
      SELECT TIMESTAMPDIFF(
        MONTH,
        ?,
        NOW()
      ) AS account_age_months
    `,
    [createdAt],
  );

  return Math.max(0, Number(rows[0]?.account_age_months || 0));
}

/**
 * Lấy phần thưởng của người dùng.
 *
 * Quan trọng:
 * - Chỉ truy vấn theo campaign_id và user_id.
 * - Chỉ lấy mã thẻ thuộc inventory_id của phần thưởng.
 * - Giải mã mã thẻ tại Backend.
 * - Không trả ciphertext ra Frontend.
 */
async function getRewardByUser(connection, campaignId, userId) {
  const [rows] = await connection.query(
    `
      SELECT
        r.id,
        r.campaign_id,
        r.user_id,
        r.prize_id,
        r.prize_type,
        r.prize_name,
        r.prize_value,
        r.bible_reference,
        r.bible_content,
        r.inventory_id,
        r.status,
        r.opened_at,

        i.serial_number,
        i.card_code_encrypted

      FROM lucky_user_rewards r

      LEFT JOIN lucky_prize_inventory i
        ON i.id = r.inventory_id
        AND i.reserved_reward_id = r.id
        AND i.prize_id = r.prize_id

      WHERE r.campaign_id = ?
        AND r.user_id = ?

      LIMIT 1
    `,
    [campaignId, userId],
  );

  if (!rows.length) {
    return null;
  }

  const row = rows[0];

  let cardCode = null;
  let cardSerial = null;

  if (row.prize_type === "scratch") {
    if (row.card_code_encrypted) {
      cardCode = decrypt(row.card_code_encrypted);
    }

    cardSerial = row.serial_number || null;
  }

  return {
    id: Number(row.id),
    campaign_id: Number(row.campaign_id),
    prize_id: Number(row.prize_id),
    prize_type: row.prize_type,
    prize_name: row.prize_name,
    prize_value: toNumber(row.prize_value),
    bible_reference: row.bible_reference,
    bible_content: row.bible_content,
    inventory_id: row.inventory_id ? Number(row.inventory_id) : null,
    status: row.status,
    opened_at: row.opened_at,

    // Mã thẻ chỉ được trả về trong trạng thái của chính tài khoản.
    card_code: cardCode,
    card_serial: cardSerial,
  };
}

/**
 * Kiểm tra trạng thái nhận Lộc Xuân.
 */
async function getUserStatus(userId, churchId = null) {
  const connection = await db.getConnection();

  try {
    const campaign = await getCampaign(connection);

    if (!campaign) {
      return {
        campaign: null,
        eligible: false,
        claimed: false,
        reason: "NO_ACTIVE_CAMPAIGN",
      };
    }

    const account = await getAccount(connection, userId);

    if (!account) {
      return {
        campaign,
        eligible: false,
        claimed: false,
        reason: "ACCOUNT_NOT_FOUND",
      };
    }

    const accountAgeMonths = await getAccountAgeMonths(
      connection,
      account.created_at,
    );

    const minAge = getMinAge(campaign);

    const reward = await getRewardByUser(connection, campaign.id, userId);

    const claimed = Boolean(reward);

    return {
      campaign: {
        id: Number(campaign.id),
        name: campaign.name,
        slug: campaign.slug,
        description: campaign.description,
        start_at: campaign.start_at,
        end_at: campaign.end_at,
        min_account_months: minAge,
        max_participants: campaign.max_participants,
      },
      eligible: accountAgeMonths >= minAge && !claimed,
      claimed,
      already_claimed: claimed,
      has_claimed: claimed,
      account_age_months: accountAgeMonths,
      remaining_months: Math.max(0, minAge - accountAgeMonths),
      reward,
      user_reward: reward,
      reason: claimed
        ? "ALREADY_CLAIMED"
        : accountAgeMonths < minAge
          ? "ACCOUNT_TOO_NEW"
          : "ELIGIBLE",
    };
  } finally {
    connection.release();
  }
}

/**
 * Chọn phần quà theo trọng số probability.
 */
function chooseWeightedPrize(prizes) {
  const available = prizes.filter((item) => {
    const quantityAvailable =
      item.quantity === null ||
      item.quantity === undefined ||
      toNumber(item.awarded_count) < toNumber(item.quantity);

    return (
      isActive(item.is_active) &&
      toNumber(item.probability) > 0 &&
      quantityAvailable
    );
  });

  if (!available.length) {
    throw new Error("NO_PRIZE_AVAILABLE");
  }

  const totalWeight = available.reduce(
    (sum, item) => sum + toNumber(item.probability),
    0,
  );

  if (totalWeight <= 0) {
    throw new Error("NO_PRIZE_AVAILABLE");
  }

  let random = Math.random() * totalWeight;

  for (const prize of available) {
    random -= toNumber(prize.probability);

    if (random <= 0) {
      return prize;
    }
  }

  return available[available.length - 1];
}

/**
 * Nhận Lộc Xuân.
 *
 * Với thẻ cào:
 * 1. Chọn một thẻ available.
 * 2. Tạo lucky_user_rewards.
 * 3. Gắn inventory_id.
 * 4. Đánh dấu thẻ used và gắn reserved_reward_id.
 * 5. Giải mã mã thẻ.
 * 6. Trả mã thẻ bên trong reward.
 */
async function claimReward(userId, churchId = null) {
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const campaign = await getCampaign(connection, null, true);

    if (!campaign) {
      throw new Error("NO_ACTIVE_CAMPAIGN");
    }

    const account = await getAccount(connection, userId);

    if (!account) {
      throw new Error("ACCOUNT_NOT_FOUND");
    }

    const accountAge = await getAccountAgeMonths(
      connection,
      account.created_at,
    );

    if (accountAge < getMinAge(campaign)) {
      throw new Error("ACCOUNT_TOO_NEW");
    }

    const existing = await getRewardByUser(connection, campaign.id, userId);

    if (existing) {
      throw new Error("ALREADY_CLAIMED");
    }

    // Kiểm tra giới hạn người tham gia.
    if (
      campaign.max_participants !== null &&
      campaign.max_participants !== undefined
    ) {
      const [countRows] = await connection.query(
        `
          SELECT COUNT(*) AS total
          FROM lucky_user_rewards
          WHERE campaign_id = ?
        `,
        [campaign.id],
      );

      if (
        Number(countRows[0]?.total || 0) >= Number(campaign.max_participants)
      ) {
        throw new Error("CAMPAIGN_LIMIT_REACHED");
      }
    }

    // Lấy các phần quà còn khả dụng.
    const [prizes] = await connection.query(
      `
        SELECT p.*
        FROM lucky_prizes p
        WHERE p.campaign_id = ?
          AND p.is_active = 1
          AND p.probability > 0
          AND (
            p.quantity IS NULL
            OR p.awarded_count < p.quantity
          )
          AND (
            p.prize_type <> 'scratch'
            OR EXISTS (
              SELECT 1
              FROM lucky_prize_inventory i
              WHERE i.prize_id = p.id
                AND i.status = 'available'
            )
          )
        ORDER BY p.id ASC
        FOR UPDATE
      `,
      [campaign.id],
    );

    if (!prizes.length) {
      throw new Error("NO_PRIZE_AVAILABLE");
    }

    const prize = chooseWeightedPrize(prizes);

    let inventoryId = null;
    let cardCode = null;
    let cardSerial = null;

    // Với phần thưởng thẻ cào, khóa và lấy một thẻ trong kho.
    if (prize.prize_type === "scratch") {
      const [inventoryRows] = await connection.query(
        `
          SELECT
            id,
            prize_id,
            serial_number,
            card_code_encrypted
          FROM lucky_prize_inventory
          WHERE prize_id = ?
            AND status = 'available'
          ORDER BY id ASC
          LIMIT 1
          FOR UPDATE
        `,
        [prize.id],
      );

      if (!inventoryRows.length) {
        throw new Error("PRIZE_INVENTORY_EMPTY");
      }

      const inventory = inventoryRows[0];

      inventoryId = Number(inventory.id);
      cardSerial = inventory.serial_number || null;

      // Giải mã mã thẻ tại Backend.
      cardCode = decrypt(inventory.card_code_encrypted);

      if (typeof cardCode !== "string" || !cardCode.trim()) {
        throw new Error("CARD_DECRYPT_FAILED");
      }
    }

    const prizeValue =
      prize.prize_type === "money" ? toNumber(prize.value_amount) : 0;

    const rewardStatus =
      prize.prize_type === "money" ? "pending_transfer" : "received";

    // Tạo phần thưởng.
    const [insertResult] = await connection.query(
      `
        INSERT INTO lucky_user_rewards (
          campaign_id,
          user_id,
          prize_id,
          prize_type,
          prize_name,
          prize_value,
          bible_reference,
          bible_content,
          inventory_id,
          status
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        campaign.id,
        userId,
        prize.id,
        prize.prize_type,
        prize.name,
        prizeValue,
        prize.prize_type === "bible" ? prize.bible_reference : null,
        prize.prize_type === "bible" ? prize.bible_content : null,
        inventoryId,
        rewardStatus,
      ],
    );

    const rewardId = Number(insertResult.insertId);

    // Gắn thẻ vào phần thưởng và đánh dấu đã sử dụng.
    if (inventoryId) {
      const [inventoryUpdate] = await connection.query(
        `
          UPDATE lucky_prize_inventory
          SET
            status = 'used',
            reserved_reward_id = ?,
            used_at = NOW()
          WHERE id = ?
            AND prize_id = ?
            AND status = 'available'
        `,
        [rewardId, inventoryId, prize.id],
      );

      if (!inventoryUpdate.affectedRows) {
        throw new Error("PRIZE_INVENTORY_EMPTY");
      }
    }

    // Cập nhật số lượng phần quà đã trao.
    await connection.query(
      `
        UPDATE lucky_prizes
        SET awarded_count = COALESCE(awarded_count, 0) + 1
        WHERE id = ?
      `,
      [prize.id],
    );

    await connection.commit();

    // QUAN TRỌNG:
    // card_code và card_serial nằm trực tiếp bên trong reward.
    // Frontend normalizeReward() có thể đọc được ngay.
    const reward = {
      id: rewardId,
      campaign_id: Number(campaign.id),
      prize_id: Number(prize.id),
      prize_name: prize.name,
      prize_type: prize.prize_type,
      prize_value: prizeValue,
      bible_content: prize.prize_type === "bible" ? prize.bible_content : null,
      bible_reference:
        prize.prize_type === "bible" ? prize.bible_reference : null,
      inventory_id: inventoryId,
      status: rewardStatus,
      opened_at: new Date(),

      card_code: prize.prize_type === "scratch" ? cardCode : null,

      card_serial: prize.prize_type === "scratch" ? cardSerial : null,
    };

    return {
      reward,

      // Giữ scratch để tương thích Frontend cũ.
      // Frontend mới nên đọc trực tiếp reward.card_code.
      scratch:
        prize.prize_type === "scratch"
          ? {
              card_code: cardCode,
              card_serial: cardSerial,
            }
          : null,
    };
  } catch (error) {
    await connection.rollback();

    if (error.code === "ER_DUP_ENTRY") {
      throw new Error("ALREADY_CLAIMED");
    }

    throw error;
  } finally {
    connection.release();
  }
}

/**
 * Gửi yêu cầu nhận tiền qua ngân hàng.
 */
async function submitTransfer(userId, rewardId, payload) {
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const [rewards] = await connection.query(
      `
        SELECT *
        FROM lucky_user_rewards
        WHERE id = ?
          AND user_id = ?
          AND prize_type = 'money'
        LIMIT 1
        FOR UPDATE
      `,
      [rewardId, userId],
    );

    if (!rewards.length) {
      throw new Error("REWARD_NOT_FOUND");
    }

    const reward = rewards[0];

    const [existing] = await connection.query(
      `
        SELECT id
        FROM lucky_transfer_requests
        WHERE reward_id = ?
        LIMIT 1
      `,
      [rewardId],
    );

    if (existing.length) {
      throw new Error("TRANSFER_ALREADY_SUBMITTED");
    }

    if (!["received", "pending_transfer"].includes(reward.status)) {
      throw new Error("REWARD_NOT_FOUND");
    }

    const bankName = String(payload.bank_name || "").trim();
    const accountNumber = String(payload.account_number || "").trim();
    const accountHolder = String(
      payload.account_holder || payload.bank_account_name || "",
    ).trim();

    if (!bankName || !accountNumber || !accountHolder) {
      throw new Error("INVALID_TRANSFER_DATA");
    }

    const [result] = await connection.query(
      `
        INSERT INTO lucky_transfer_requests (
          reward_id,
          user_id,
          bank_name,
          bank_account_name,
          bank_account_number_encrypted,
          amount,
          status
        )
        VALUES (?, ?, ?, ?, ?, ?, 'pending')
      `,
      [
        rewardId,
        userId,
        bankName,
        accountHolder,
        encrypt(accountNumber),
        reward.prize_value,
      ],
    );

    await connection.query(
      `
        UPDATE lucky_user_rewards
        SET status = 'pending_transfer'
        WHERE id = ?
          AND user_id = ?
      `,
      [rewardId, userId],
    );

    await connection.commit();

    return {
      id: Number(result.insertId),
      reward_id: Number(rewardId),
      status: "pending",
      amount: toNumber(reward.prize_value),
    };
  } catch (error) {
    await connection.rollback();

    if (error.code === "ER_DUP_ENTRY") {
      throw new Error("TRANSFER_ALREADY_SUBMITTED");
    }

    throw error;
  } finally {
    connection.release();
  }
}

module.exports = {
  getUserStatus,
  claimReward,
  submitTransfer,
  getCampaign,
};

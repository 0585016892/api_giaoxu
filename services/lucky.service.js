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
  return Number(
    campaign.min_account_age_months ??
      process.env.LUCKY_MIN_ACCOUNT_AGE_MONTHS ??
      3,
  );
}

async function getAccount(connection, userId) {
  const [rows] = await connection.query(
    `
      SELECT
        ${ACCOUNT_ID_SQL} AS id,
        ${ACCOUNT_CREATED_SQL} AS created_at
      FROM ${ACCOUNT_TABLE_SQL}
      WHERE ${ACCOUNT_ID_SQL} = ?
      LIMIT 1
    `,
    [userId],
  );

  return rows[0] || null;
}

async function getCampaign(connection, churchId, lock = false) {
  const [rows] = await connection.query(
    `
      SELECT *
      FROM lucky_campaigns
      WHERE status = 'active'
        AND start_at <= NOW()
        AND end_at >= NOW()
        AND (church_id IS NULL OR church_id = ?)
      ORDER BY
        CASE WHEN church_id = ? THEN 0 ELSE 1 END,
        id DESC
      LIMIT 1
      ${lock ? "FOR UPDATE" : ""}
    `,
    [churchId || 0, churchId || 0],
  );

  return rows[0] || null;
}

async function getUserStatus(userId, churchId) {
  const connection = await db.getConnection();

  try {
    const campaign = await getCampaign(connection, churchId);

    if (!campaign) {
      return {
        campaign: null,
        eligible: false,
        claimed: false,
        reason: "NO_ACTIVE_CAMPAIGN",
      };
    }

    const account = await getAccount(connection, userId);

    if (!account || !account.created_at) {
      return {
        campaign,
        eligible: false,
        claimed: false,
        reason: "ACCOUNT_NOT_FOUND",
      };
    }

    const [rewards] = await connection.query(
      `
        SELECT id, prize_type, prize_name, claimed_at
        FROM lucky_user_rewards
        WHERE campaign_id = ?
          AND user_id = ?
        LIMIT 1
      `,
      [campaign.id, userId],
    );

    const claimed = rewards.length > 0;

    const [ageRows] = await connection.query(
      `
        SELECT
          TIMESTAMPDIFF(
            MONTH,
            ?,
            NOW()
          ) AS account_age_months
      `,
      [account.created_at],
    );

    const accountAgeMonths = Number(ageRows[0]?.account_age_months || 0);

    const minAge = getMinAge(campaign);

    return {
      campaign: {
        id: campaign.id,
        name: campaign.name,
        description: campaign.description,
        start_at: campaign.start_at,
        end_at: campaign.end_at,
        min_account_age_months: minAge,
      },

      eligible: accountAgeMonths >= minAge,
      claimed,

      account_age_months: accountAgeMonths,
      remaining_months: Math.max(0, minAge - accountAgeMonths),

      reward: claimed ? rewards[0] : null,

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

function chooseWeightedPrize(prizes) {
  const available = prizes.filter((item) => {
    return (
      item.is_active === 1 &&
      Number(item.probability) > 0 &&
      Number(item.quantity) > Number(item.claimed_quantity)
    );
  });

  if (!available.length) {
    throw new Error("NO_PRIZE_AVAILABLE");
  }

  const total = available.reduce(
    (sum, item) => sum + Number(item.probability),
    0,
  );

  let random = Math.random() * total;

  for (const prize of available) {
    random -= Number(prize.probability);

    if (random <= 0) {
      return prize;
    }
  }

  return available[available.length - 1];
}

async function claimReward(userId, churchId) {
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const campaign = await getCampaign(connection, churchId, true);

    if (!campaign) {
      throw new Error("NO_ACTIVE_CAMPAIGN");
    }

    const account = await getAccount(connection, userId);

    if (!account) {
      throw new Error("ACCOUNT_NOT_FOUND");
    }

    const [ageRows] = await connection.query(
      `
        SELECT TIMESTAMPDIFF(
          MONTH,
          ?,
          NOW()
        ) AS account_age_months
      `,
      [account.created_at],
    );

    const accountAge = Number(ageRows[0]?.account_age_months || 0);

    if (accountAge < getMinAge(campaign)) {
      throw new Error("ACCOUNT_TOO_NEW");
    }

    const [existing] = await connection.query(
      `
        SELECT id
        FROM lucky_user_rewards
        WHERE campaign_id = ?
          AND user_id = ?
        LIMIT 1
      `,
      [campaign.id, userId],
    );

    if (existing.length) {
      throw new Error("ALREADY_CLAIMED");
    }

    if (
      campaign.max_claims &&
      Number(campaign.total_claims) >= Number(campaign.max_claims)
    ) {
      throw new Error("CAMPAIGN_LIMIT_REACHED");
    }

    const [prizes] = await connection.query(
      `
        SELECT *
        FROM lucky_prizes
        WHERE campaign_id = ?
          AND is_active = 1
          AND quantity > claimed_quantity
          AND probability > 0
        ORDER BY id ASC
        FOR UPDATE
      `,
      [campaign.id],
    );

    const prize = chooseWeightedPrize(prizes);

    let inventoryId = null;
    let cardCode = null;
    let cardSerial = null;

    if (prize.type === "scratch") {
      const [inventory] = await connection.query(
        `
          SELECT *
          FROM lucky_prize_inventory
          WHERE prize_id = ?
            AND status = 'available'
          ORDER BY id ASC
          LIMIT 1
          FOR UPDATE
        `,
        [prize.id],
      );

      if (!inventory.length) {
        throw new Error("PRIZE_INVENTORY_EMPTY");
      }

      const item = inventory[0];

      inventoryId = item.id;
      cardCode = decrypt(item.card_code_encrypted);
      cardSerial = decrypt(item.card_serial_encrypted);

      await connection.query(
        `
          UPDATE lucky_prize_inventory
          SET
            status = 'claimed',
            claimed_by = ?,
            claimed_at = NOW()
          WHERE id = ?
            AND status = 'available'
        `,
        [userId, item.id],
      );
    }

    const [insertResult] = await connection.query(
      `
        INSERT INTO lucky_user_rewards (
          campaign_id,
          user_id,
          church_id,
          prize_id,
          inventory_id,
          prize_type,
          prize_name,
          money_amount,
          bible_content,
          bible_reference
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        campaign.id,
        userId,
        churchId || null,
        prize.id,
        inventoryId,
        prize.type,
        prize.name,
        prize.type === "money" ? prize.money_amount : 0,
        prize.type === "bible" ? prize.bible_content : null,
        prize.type === "bible" ? prize.bible_reference : null,
      ],
    );

    await connection.query(
      `
        UPDATE lucky_prizes
        SET claimed_quantity = claimed_quantity + 1
        WHERE id = ?
      `,
      [prize.id],
    );

    await connection.query(
      `
        UPDATE lucky_campaigns
        SET total_claims = total_claims + 1
        WHERE id = ?
      `,
      [campaign.id],
    );

    await connection.commit();

    return {
      reward: {
        id: insertResult.insertId,
        campaign_id: campaign.id,
        prize_id: prize.id,
        prize_name: prize.name,
        prize_type: prize.type,
        money_amount: prize.type === "money" ? Number(prize.money_amount) : 0,
        bible_content: prize.type === "bible" ? prize.bible_content : null,
        bible_reference: prize.type === "bible" ? prize.bible_reference : null,
        claimed_at: new Date(),
      },

      // Mã thẻ chỉ được trả về đúng một lần sau khi claim thành công
      scratch:
        prize.type === "scratch"
          ? {
              provider: null,
              denomination: null,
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

    const [result] = await connection.query(
      `
        INSERT INTO lucky_transfer_requests (
          reward_id,
          user_id,
          amount,
          bank_name,
          account_number_encrypted,
          account_holder_encrypted
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `,
      [
        rewardId,
        userId,
        reward.money_amount,
        payload.bank_name.trim(),
        encrypt(payload.account_number.trim()),
        encrypt(payload.account_holder.trim()),
      ],
    );

    await connection.commit();

    return {
      id: result.insertId,
      status: "pending",
      amount: Number(reward.money_amount),
    };
  } catch (error) {
    await connection.rollback();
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

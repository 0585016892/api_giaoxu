const crypto = require("crypto");

const ALGORITHM = "aes-256-gcm";

function getKey() {
  const value = process.env.LUCKY_ENCRYPTION_KEY;

  if (!value || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("LUCKY_ENCRYPTION_KEY phải là chuỗi hex gồm 64 ký tự");
  }

  return Buffer.from(value, "hex");
}

function encrypt(plainText) {
  if (plainText === null || plainText === undefined) {
    return null;
  }

  const iv = crypto.randomBytes(12);

  const cipher = crypto.createCipheriv(ALGORITHM, getKey(), iv);

  const encrypted = Buffer.concat([
    cipher.update(String(plainText), "utf8"),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  return [
    iv.toString("hex"),
    authTag.toString("hex"),
    encrypted.toString("hex"),
  ].join(":");
}

function decrypt(encryptedText) {
  if (!encryptedText) return null;

  const [ivHex, authTagHex, dataHex] = encryptedText.split(":");

  if (!ivHex || !authTagHex || !dataHex) {
    throw new Error("Dữ liệu mã hóa không hợp lệ");
  }

  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    getKey(),
    Buffer.from(ivHex, "hex"),
  );

  decipher.setAuthTag(Buffer.from(authTagHex, "hex"));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);

  return decrypted.toString("utf8");
}

module.exports = {
  encrypt,
  decrypt,
};

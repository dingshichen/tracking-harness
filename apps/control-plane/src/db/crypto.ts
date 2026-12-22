import crypto from "node:crypto";

const DEFAULT_DEV_ENCRYPTION_KEY = "tracking-harness-dev-encryption-key-change-in-prod";
const EXAMPLE_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

export function deriveAes256Key(keyMaterial?: string): Buffer {
  const configured = keyMaterial?.trim() || process.env.CONTROL_PLANE_ENCRYPTION_KEY?.trim();
  if (
    process.env.NODE_ENV === "production" &&
    (!configured || configured === DEFAULT_DEV_ENCRYPTION_KEY || configured === EXAMPLE_ENCRYPTION_KEY)
  ) {
    throw new Error("CONTROL_PLANE_ENCRYPTION_KEY must be set to a strong secret in production");
  }
  const raw = configured || DEFAULT_DEV_ENCRYPTION_KEY;
  return crypto.createHash("sha256").update(raw, "utf8").digest();
}

/**
 * 使用 AES-256-GCM 加密供应商 API Key 或工作区内部令牌，
 * 密文格式为 `v1:<ivB64>:<tagB64>:<ciphertextB64>`。
 * @author ding.shichen
 */
export function encryptSecret(plaintext: string, keyMaterial?: string): string {
  const key = deriveAes256Key(keyMaterial);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

export function decryptSecret(ciphertext: string, keyMaterial?: string): string {
  const parts = ciphertext.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Unsupported encrypted secret format");
  }
  const key = deriveAes256Key(keyMaterial);
  const iv = Buffer.from(parts[1]!, "base64");
  const tag = Buffer.from(parts[2]!, "base64");
  const data = Buffer.from(parts[3]!, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function maskApiKey(apiKey?: string | null): string | null {
  const trimmed = apiKey?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}****`;
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * 使用常量时间比对验证明文凭证与存储的 SHA-256 十六进制哈希是否一致。
 * @author ding.shichen
 */
export function verifySha256Hex(plaintext: string, expectedHex: string): boolean {
  const normalizedExpected = expectedHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedExpected)) {
    return false;
  }
  const actualBuf = crypto.createHash("sha256").update(plaintext, "utf8").digest();
  const expectedBuf = Buffer.from(normalizedExpected, "hex");
  return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function randomTokenHex(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("hex");
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const N = 16384;
  const r = 8;
  const p = 1;
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N, r, p }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${derived.toString("base64")}`;
}

/**
 * 与 hashPassword 参数完全一致的固定占位 scrypt 哈希，用于在登录账号不存在时执行常量耗时校验，
 * 消除注册邮箱枚举计时侧信道。
 * @author ding.shichen
 */
export const DUMMY_PASSWORD_HASH =
  "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    return false;
  }
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = Buffer.from(parts[4]!, "base64");
  const expected = Buffer.from(parts[5]!, "base64");
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || expected.length === 0) {
    return false;
  }
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, expected.length, { N, r, p }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return crypto.timingSafeEqual(derived, expected);
}

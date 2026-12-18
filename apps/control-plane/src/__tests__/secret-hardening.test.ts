import { afterEach, describe, expect, it } from "vitest";
import { AuthService } from "../auth/auth-service.js";
import { AuditService } from "../services/audit-service.js";
import { deriveAes256Key } from "../db/crypto.js";
import type { ControlPlaneDatabase } from "../db/client.js";

/**
 * 生产环境默认密钥与示例密钥强校验测试。
 * @author ding.shichen
 */
describe("production secret hardening", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalJwtSecret = process.env.CONTROL_PLANE_JWT_SECRET;
  const originalEncKey = process.env.CONTROL_PLANE_ENCRYPTION_KEY;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalJwtSecret === undefined) delete process.env.CONTROL_PLANE_JWT_SECRET;
    else process.env.CONTROL_PLANE_JWT_SECRET = originalJwtSecret;
    if (originalEncKey === undefined) delete process.env.CONTROL_PLANE_ENCRYPTION_KEY;
    else process.env.CONTROL_PLANE_ENCRYPTION_KEY = originalEncKey;
  });

  it("rejects missing or default encryption key in production", () => {
    process.env.NODE_ENV = "production";
    delete process.env.CONTROL_PLANE_ENCRYPTION_KEY;
    expect(() => deriveAes256Key()).toThrow(/CONTROL_PLANE_ENCRYPTION_KEY/);

    process.env.CONTROL_PLANE_ENCRYPTION_KEY =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    expect(() => deriveAes256Key()).toThrow(/CONTROL_PLANE_ENCRYPTION_KEY/);

    process.env.CONTROL_PLANE_ENCRYPTION_KEY = "prod-strong-random-encryption-key-material";
    expect(deriveAes256Key()).toHaveLength(32);
  });

  it("rejects missing or default JWT secret in production", () => {
    process.env.NODE_ENV = "production";
    delete process.env.CONTROL_PLANE_JWT_SECRET;
    const dummyDb = {} as ControlPlaneDatabase;
    const dummyAudit = {} as AuditService;

    expect(() => new AuthService(dummyDb, dummyAudit)).toThrow(/CONTROL_PLANE_JWT_SECRET/);

    process.env.CONTROL_PLANE_JWT_SECRET = "change-me-in-production-at-least-32-chars";
    expect(() => new AuthService(dummyDb, dummyAudit)).toThrow(/CONTROL_PLANE_JWT_SECRET/);

    process.env.CONTROL_PLANE_JWT_SECRET = "prod-strong-random-jwt-secret-at-least-32-chars";
    expect(() => new AuthService(dummyDb, dummyAudit)).not.toThrow();
  });
});

import { describe, expect, it } from "vitest";
import {
  DEFAULT_ORG_WEB_TOOLS_SETTINGS,
  ManagedWebToolsRuntimeConfigSchema,
  OrgWebToolsSettingsSchema,
  WEB_TOOLS_PROVIDER_CATALOG,
  WebFetchRequestSchema,
  WebSearchRequestSchema,
  evaluateWebDomainPolicy,
  matchDomainPattern,
  validatePublicWebUrl
} from "../index.js";

describe("web-tools protocol", () => {
  it("provides sensible defaults and includes deepseek as implemented provider", () => {
    expect(DEFAULT_ORG_WEB_TOOLS_SETTINGS.enabled).toBe(false);
    expect(DEFAULT_ORG_WEB_TOOLS_SETTINGS.searchEnabled).toBe(true);
    expect(DEFAULT_ORG_WEB_TOOLS_SETTINGS.fetchEnabled).toBe(true);
    expect(DEFAULT_ORG_WEB_TOOLS_SETTINGS.defaultSearchCount).toBe(10);
    expect(DEFAULT_ORG_WEB_TOOLS_SETTINGS.maxFetchContentChars).toBe(40_000);

    const ds = WEB_TOOLS_PROVIDER_CATALOG.find((p) => p.type === "deepseek");
    expect(ds?.implemented).toBe(true);
    expect(ds?.supportsSearch).toBe(true);
    expect(ds?.supportsFetch).toBe(true);
    expect(ds?.supportsLinkedLlmProvider).toBe(true);

    const parsedCfg = OrgWebToolsSettingsSchema.parse({});
    expect(parsedCfg).toEqual(DEFAULT_ORG_WEB_TOOLS_SETTINGS);

    const runtimeCfg = ManagedWebToolsRuntimeConfigSchema.parse({});
    expect(runtimeCfg.enabled).toBe(false);
    expect(runtimeCfg.searchEnabled).toBe(false);
    expect(runtimeCfg.fetchEnabled).toBe(false);
  });

  it("validates search and fetch request boundaries", () => {
    expect(() => WebSearchRequestSchema.parse({ query: "   " })).toThrow();
    expect(() => WebSearchRequestSchema.parse({ query: "a".repeat(129) })).toThrow();
    expect(() => WebSearchRequestSchema.parse({ query: "deepseek", count: 51 })).toThrow();
    const okSearch = WebSearchRequestSchema.parse({
      query: "site:deepseek.com search api",
      count: 10,
      oriQuestion: "DeepSeek search API parameters",
      needContent: false
    });
    expect(okSearch.count).toBe(10);

    expect(() => WebFetchRequestSchema.parse({ url: "" })).toThrow();
    expect(() => WebFetchRequestSchema.parse({ url: `https://example.com/${"a".repeat(8200)}` })).toThrow();
  });

  it("blocks SSRF, non-http protocols, credentials in URL, and restricted IPv4/IPv6 hosts", () => {
    expect(validatePublicWebUrl("https://api-docs.deepseek.com/zh-cn/guides/search/").valid).toBe(true);
    expect(validatePublicWebUrl("http://example.com/path?q=1").valid).toBe(true);

    const blockedUrls = [
      "file:///etc/passwd",
      "ftp://example.com/a",
      "https://user:pass@example.com/",
      "http://localhost:3000",
      "http://sub.localhost/test",
      "http://service.internal/secret",
      "http://127.0.0.1:17721/health",
      "http://10.0.0.5/admin",
      "http://172.16.1.10/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
      "http://[::1]:8080/",
      "http://[fe80::1]/",
      "http://[fd00::1]/",
      "http://[::ffff:127.0.0.1]/"
    ];

    for (const url of blockedUrls) {
      expect(validatePublicWebUrl(url).valid).toBe(false);
    }
  });

  it("evaluates domain allow/deny policy with deny precedence", () => {
    expect(matchDomainPattern("docs.deepseek.com", "*.deepseek.com")).toBe(true);
    expect(matchDomainPattern("deepseek.com", "*.deepseek.com")).toBe(true);
    expect(matchDomainPattern("evil-deepseek.com", "*.deepseek.com")).toBe(false);

    expect(
      evaluateWebDomainPolicy("docs.deepseek.com", ["*.deepseek.com"], ["docs.deepseek.com"]).allowed
    ).toBe(false);
    expect(
      evaluateWebDomainPolicy("api.deepseek.com", ["*.deepseek.com"], ["docs.deepseek.com"]).allowed
    ).toBe(true);
    expect(
      evaluateWebDomainPolicy("example.com", ["*.deepseek.com"], []).allowed
    ).toBe(false);
    expect(evaluateWebDomainPolicy("example.com", [], []).allowed).toBe(true);
  });
});

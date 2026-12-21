import { describe, expect, it } from "vitest";
import {
  assertSafeBrowserNavigationUrl,
  evaluateWebDomainPolicy,
  isRestrictedHostname,
  isRestrictedIpAddress,
  matchDomainPattern,
  validatePublicWebUrl
} from "../web-tools.js";

describe("URL & browser navigation security guards (#647, #667)", () => {
  it("strips FQDN trailing dots and blocks restricted hostnames / domain denylist bypass", () => {
    expect(validatePublicWebUrl("http://localhost./").valid).toBe(false);
    expect(validatePublicWebUrl("http://localhost.../admin").valid).toBe(false);
    expect(validatePublicWebUrl("http://metadata.google.internal./computeMetadata/v1/").valid).toBe(
      false
    );
    expect(validatePublicWebUrl("http://service.local./api").valid).toBe(false);
    expect(isRestrictedHostname("LOCALHOST.")).toBe(true);
    expect(isRestrictedHostname("foo.localhost.")).toBe(true);

    expect(matchDomainPattern("blocked.com.", "blocked.com")).toBe(true);
    expect(matchDomainPattern("sub.blocked.com.", "*.blocked.com")).toBe(true);
    expect(evaluateWebDomainPolicy("blocked.com.", [], ["blocked.com"]).allowed).toBe(false);
    expect(evaluateWebDomainPolicy("sub.blocked.com.", [], ["*.blocked.com"]).allowed).toBe(false);
    expect(evaluateWebDomainPolicy("allowed.example.", ["allowed.example"], []).allowed).toBe(true);
  });

  it("blocks non-standard IPv6 SSRF encodings (IPv4-compatible, NAT64, 6to4, Teredo, ULA)", () => {
    const blockedUrls = [
      "http://[::7f00:1]/secret",
      "http://[64:ff9b::7f00:1]/secret",
      "http://[64:ff9b::a9fe:a9fe]/latest/meta-data/",
      "http://[64:ff9b:1::1]/internal",
      "http://[2002:7f00:1::]/secret",
      "http://[2002:a9fe:a9fe::]/meta",
      "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/teredo",
      "http://[fd00:ec2::254]/latest/meta-data/"
    ];
    for (const url of blockedUrls) {
      expect(validatePublicWebUrl(url).valid, url).toBe(false);
    }

    expect(isRestrictedIpAddress("::7f00:1")).toBe(true);
    expect(isRestrictedIpAddress("64:ff9b::7f00:1")).toBe(true);
    expect(isRestrictedIpAddress("2002:7f00:1::")).toBe(true);
    expect(isRestrictedIpAddress("8.8.8.8")).toBe(false);
    expect(isRestrictedIpAddress("2606:4700:4700::1111")).toBe(false);
  });

  it("enforces strict http/https/about:blank protocol allowlist for browser navigation", () => {
    expect(assertSafeBrowserNavigationUrl("https://example.com/docs")).toBe(
      "https://example.com/docs"
    );
    expect(assertSafeBrowserNavigationUrl("http://example.com/")).toBe("http://example.com/");
    expect(assertSafeBrowserNavigationUrl("about:blank")).toBe("about:blank");

    for (const bad of [
      "file:///etc/passwd",
      "file:///C:/Windows/win.ini",
      "javascript:alert(1)",
      "chrome://settings",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://example.com/uuid"
    ]) {
      expect(() => assertSafeBrowserNavigationUrl(bad), bad).toThrow();
    }
  });
});

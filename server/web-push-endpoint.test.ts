import type { LookupAddress } from "node:dns";
import { describe, expect, it, vi } from "vitest";
import {
  isForbiddenWebPushIp,
  resolveAndValidateWebPushEndpoint,
  validateWebPushEndpoint,
  WEB_PUSH_ENDPOINT_MAX,
  WebPushEndpointError,
} from "./web-push-endpoint.ts";

describe("web-push-endpoint SSRF and DNS-rebinding guards", () => {
  describe("isForbiddenWebPushIp", () => {
    it("allows public IPv4 and global unicast IPv6 addresses", () => {
      expect(isForbiddenWebPushIp("1.1.1.1")).toBe(false);
      expect(isForbiddenWebPushIp("8.8.8.8")).toBe(false);
      expect(isForbiddenWebPushIp("93.184.216.34")).toBe(false);
      expect(isForbiddenWebPushIp("2606:4700:4700::1111")).toBe(false);
      expect(isForbiddenWebPushIp("[2606:4700:4700::1111]")).toBe(false);
    });

    it("blocks private, loopback, link-local, CGNAT, documentation, multicast, broadcast, and invalid IPs", () => {
      const forbidden = [
        "",
        "not-an-ip",
        "0.0.0.0",
        "10.0.0.1",
        "100.64.0.1",
        "127.0.0.1",
        "169.254.169.254",
        "172.16.0.1",
        "192.168.1.1",
        "192.0.2.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "240.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "[::1]",
        "fc00::1",
        "fd12:3456::1",
        "fe80::1",
        "fe80::1%en0",
        "ff02::1",
        "2001:db8::1",
      ];
      for (const ip of forbidden) {
        expect(isForbiddenWebPushIp(ip), `expected ${ip} to be forbidden`).toBe(true);
      }
    });

    it("blocks IPv4-mapped, NAT64, and 6to4 IPv6 encodings targeting non-public IPv4 ranges", () => {
      expect(isForbiddenWebPushIp("::ffff:127.0.0.1")).toBe(true);
      expect(isForbiddenWebPushIp("::ffff:7f00:1")).toBe(true);
      expect(isForbiddenWebPushIp("::ffff:10.0.0.1")).toBe(true);
      expect(isForbiddenWebPushIp("::ffff:169.254.169.254")).toBe(true);
      expect(isForbiddenWebPushIp("64:ff9b::127.0.0.1")).toBe(true);
      expect(isForbiddenWebPushIp("64:ff9b::169.254.169.254")).toBe(true);
      expect(isForbiddenWebPushIp("2002:7f00:0001::1")).toBe(true);
      expect(isForbiddenWebPushIp("2002:c0a8:0101::1")).toBe(true);
    });
  });

  describe("validateWebPushEndpoint", () => {
    it("accepts valid HTTPS push service endpoints and public literal IP URLs", () => {
      const fcm = validateWebPushEndpoint("  https://fcm.googleapis.com/fcm/send/abc123?ttl=60  ");
      expect(fcm.hostname).toBe("fcm.googleapis.com");
      expect(fcm.pathname).toBe("/fcm/send/abc123");

      const trailingDot = validateWebPushEndpoint("https://web.push.apple.com./token");
      expect(trailingDot.protocol).toBe("https:");

      const ipv4 = validateWebPushEndpoint("https://1.1.1.1:8443/push");
      expect(ipv4.hostname).toBe("1.1.1.1");

      const ipv6 = validateWebPushEndpoint("https://[2606:4700:4700::1111]/push");
      expect(ipv6.hostname).toBe("[2606:4700:4700::1111]");
    });

    it("rejects syntactic, protocol, credential, fragment, reserved-host, invalid-label, and private-IP violations", () => {
      const overMax = `https://push.example.com/${"a".repeat(WEB_PUSH_ENDPOINT_MAX)}`;
      const longLabel = `https://${"a".repeat(64)}.example.com/push`;
      const longHost = `https://${Array(6).fill("a".repeat(50)).join(".")}.com/push`;

      const invalidCases: Array<[string, RegExp]> = [
        ["", /Invalid Web Push endpoint URL/],
        [overMax, /Invalid Web Push endpoint URL/],
        ["https://push.example.com/a b", /Invalid Web Push endpoint URL/],
        ["https://push.example.com/a\nb", /Invalid Web Push endpoint URL/],
        ["not a url", /Invalid Web Push endpoint URL/],
        ["http://fcm.googleapis.com/fcm/send/1", /must use https:/],
        ["ftp://push.example.com/1", /must use https:/],
        ["https://user:pass@push.example.com/1", /must not contain credentials/],
        ["https://push.example.com/1#frag", /must not contain a fragment/],
        ["https://localhost/push", /host is not allowed/],
        ["https://sub.localhost/push", /host is not allowed/],
        ["https://printer.local/push", /host is not allowed/],
        ["https://metadata.internal/push", /host is not allowed/],
        ["https://box.home.arpa/push", /host is not allowed/],
        ["https://host.localdomain/push", /host is not allowed/],
        ["https://intranet/push", /host is not allowed/],
        ["https://-bad.example.com/push", /host is invalid/],
        ["https://bad_label.example.com/push", /host is invalid/],
        [longLabel, /host is invalid/],
        [longHost, /host is invalid/],
        ["https://127.0.0.1/push", /IP address is not allowed/],
        ["https://169.254.169.254/latest/meta-data", /IP address is not allowed/],
        ["https://[::1]/push", /IP address is not allowed/],
        ["https://[fc00::1]/push", /IP address is not allowed/],
      ];

      for (const [endpoint, pattern] of invalidCases) {
        let caught: unknown;
        try {
          validateWebPushEndpoint(endpoint);
        } catch (error) {
          caught = error;
        }
        expect(caught, `expected ${endpoint} to throw`).toBeInstanceOf(WebPushEndpointError);
        expect((caught as WebPushEndpointError).status).toBe(400);
        expect((caught as WebPushEndpointError).message).toMatch(pattern);
      }
    });
  });

  describe("resolveAndValidateWebPushEndpoint", () => {
    it("returns literal public IPv4 and IPv6 addresses without invoking DNS lookup", async () => {
      const lookup = vi.fn<(_: string) => Promise<LookupAddress[]>>();

      const v4 = await resolveAndValidateWebPushEndpoint("https://1.1.1.1/push", lookup);
      expect(v4.address).toEqual({ address: "1.1.1.1", family: 4 });

      const v6 = await resolveAndValidateWebPushEndpoint("https://[2606:4700:4700::1111]/push", lookup);
      expect(v6.address).toEqual({ address: "2606:4700:4700::1111", family: 6 });

      expect(lookup).not.toHaveBeenCalled();
    });

    it("prefers IPv4 when DNS returns both IPv6 and IPv4 public addresses, and falls back to IPv6 when IPv6-only", async () => {
      const dualLookup = vi.fn(async (): Promise<LookupAddress[]> => [
        { address: "2606:4700:4700::1111", family: 6 },
        { address: "1.1.1.1", family: 4 },
      ]);
      const dual = await resolveAndValidateWebPushEndpoint("https://fcm.googleapis.com./push", dualLookup);
      expect(dualLookup).toHaveBeenCalledWith("fcm.googleapis.com");
      expect(dual.address).toEqual({ address: "1.1.1.1", family: 4 });

      const v6Only = await resolveAndValidateWebPushEndpoint(
        "https://fcm.googleapis.com/push",
        async () => [{ address: "2606:4700:4700::1111", family: 6 }],
      );
      expect(v6Only.address).toEqual({ address: "2606:4700:4700::1111", family: 6 });
    });

    it("rejects empty DNS responses, mismatched address families, and DNS-rebinding mixes containing any forbidden IP", async () => {
      await expect(
        resolveAndValidateWebPushEndpoint("https://push.example.com/1", async () => []),
      ).rejects.toThrow(/could not be resolved/);

      await expect(
        resolveAndValidateWebPushEndpoint("https://push.example.com/1", async () => [
          { address: "1.1.1.1", family: 6 },
        ]),
      ).rejects.toThrow(/forbidden IP address/);

      await expect(
        resolveAndValidateWebPushEndpoint("https://push.example.com/1", async () => [
          { address: "1.1.1.1", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ]),
      ).rejects.toThrow(/forbidden IP address/);

      await expect(
        resolveAndValidateWebPushEndpoint("https://push.example.com/1", async () => [
          { address: "::ffff:127.0.0.1", family: 6 },
        ]),
      ).rejects.toThrow(/forbidden IP address/);
    });
  });
});

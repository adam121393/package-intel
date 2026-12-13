import { HTTPFacilitatorClient } from "@x402/core/server";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UpstreamNotFoundError } from "../src/cache.js";
import { MARKETPLACE_ORIGIN_HEADER, registerMarketplaceHealth } from "../src/routes/marketplace.js";
import { getVulnerabilities } from "../src/sources/osv.js";
import { getSnapshot } from "../src/sources/registry.js";

vi.mock("../src/sources/registry.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/sources/registry.js")>();
  return {
    ...original,
    getSnapshot: { ...original.getSnapshot, npm: vi.fn() },
    getDownloads: { ...original.getDownloads, npm: vi.fn(async () => ({ downloads: 20000 })) },
  };
});
vi.mock("../src/sources/osv.js", () => ({ getVulnerabilities: vi.fn() }));

const key = "test-only-" + "a".repeat(43);
const url = "/marketplace/v1/health/npm/example";
const headers = { [MARKETPLACE_ORIGIN_HEADER]: key };

function makeApp(secret: string | undefined) {
  const app = new Hono();
  registerMarketplaceHealth(app, secret);
  return app;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getSnapshot.npm).mockResolvedValue({
    ecosystem: "npm", name: "example", version: "1.0.0",
    license: "MIT", description: null, repository: null, weeklyDownloads: null,
    lastPublish: null, maintainerCount: 1, deprecated: false, deprecatedReason: null,
  });
  vi.mocked(getVulnerabilities).mockResolvedValue({
    ecosystem: "npm", name: "example", version: "1.0.0", vulns: [], sourceAttribution: ["OSV.dev"],
  });
});

describe("private API.market origin endpoint", () => {
  it("is absent without a properly configured origin secret", async () => {
    for (const secret of [undefined, "short"]) {
      expect((await makeApp(secret).request(url, { headers })).status).toBe(404);
    }
    expect(getSnapshot.npm).not.toHaveBeenCalled();
  });

  it("rejects missing, wrong, and marketplace buyer keys without upstream work", async () => {
    const app = makeApp(key);
    for (const candidate of [{}, { [MARKETPLACE_ORIGIN_HEADER]: "z".repeat(43) }, { "x-api-market-key": key }]) {
      const response = await app.request(url, { headers: new Headers(candidate as Record<string, string>) });
      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
    }
    expect(getSnapshot.npm).not.toHaveBeenCalled();
  });

  it("returns a real score using the version-specific advisory lookup, without x402", async () => {
    const response = await makeApp(key).request(url, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("payment-required")).toBeNull();
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toMatchObject({ ecosystem: "npm", name: "example", version: "1.0.0", score: expect.any(Number) });
    expect(getVulnerabilities).toHaveBeenCalledWith("npm", "example", "1.0.0");
  });

  it("preserves non-successes for invalid and missing packages", async () => {
    const app = makeApp(key);
    expect((await app.request("/marketplace/v1/health/invalid/example", { headers })).status).toBe(400);
    expect(getSnapshot.npm).not.toHaveBeenCalled();
    vi.mocked(getSnapshot.npm).mockRejectedValueOnce(new UpstreamNotFoundError("missing"));
    expect((await app.request(url, { headers })).status).toBe(404);
  });

  it("returns 502 rather than a reassuring score when advisories are unavailable", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.mocked(getVulnerabilities).mockRejectedValueOnce(new Error("unavailable"));
      const response = await makeApp(key).request(url, { headers });
      expect(response.status).toBe(502);
      expect(await response.json()).not.toHaveProperty("score");
    } finally {
      error.mockRestore();
    }
  });

  it("keeps the marketplace credential out of direct x402 authorization", async () => {
    vi.stubEnv("PAY_TO", "0x0000000000000000000000000000000000000001");
    vi.stubEnv("NETWORK", "eip155:84532");
    vi.stubEnv("USE_CDP_FACILITATOR", "false");
    vi.stubEnv("SYNC_FACILITATOR", "true");
    vi.stubEnv("BAZAAR_ENABLED", "false");
    vi.stubEnv("TX_PAYMENT_ENABLED", "false");
    vi.stubEnv("API_MARKET_ORIGIN_KEY", key);
    const supported = vi.spyOn(HTTPFacilitatorClient.prototype, "getSupported").mockResolvedValue({
      kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
      extensions: [], signers: {},
    });
    try {
      const { createApp } = await import("../src/app.js");
      const app = createApp();
      const direct = await app.request("/v1/health/npm/example", { headers });
      expect(direct.status).toBe(402);
      expect(direct.headers.get("payment-required")).toBeTruthy();
      expect(getSnapshot.npm).not.toHaveBeenCalled();
      expect((await app.request(url, { headers })).status).toBe(200);
    } finally {
      supported.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("bounds authenticated upstream traffic and provides Retry-After", async () => {
    const app = makeApp(key);
    for (let i = 0; i < 60; i++) expect((await app.request(url, { headers })).status).toBe(200);
    const denied = await app.request(url, { headers });
    expect(denied.status).toBe(429);
    expect(Number(denied.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(getSnapshot.npm).toHaveBeenCalledTimes(60);
  });
});

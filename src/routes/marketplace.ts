import { createHash, timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import { RateLimiter } from "../rateLimit.js";
import { registerHealthRoute } from "./health.js";

export const MARKETPLACE_HEALTH_PATH = "/marketplace/v1/health/:ecosystem/:name";
export const MARKETPLACE_ORIGIN_HEADER = "x-optirefine-origin-key";

const keyPattern = /^[A-Za-z0-9_-]{43,128}$/;
const digest = (value: string) => createHash("sha256").update(value).digest();

export function registerMarketplaceHealth(app: Hono, key?: string) {
  if (!key || !keyPattern.test(key)) return;
  const expected = digest(key);
  // Aggregate, per-origin-instance protection; buyer quotas belong to API.market.
  const limiter = new RateLimiter();
  app.use(MARKETPLACE_HEALTH_PATH, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const supplied = c.req.header(MARKETPLACE_ORIGIN_HEADER);
    if (!supplied || !keyPattern.test(supplied) || !timingSafeEqual(expected, digest(supplied))) {
      return c.json({ error: "Marketplace origin authentication required" }, 401);
    }
    const name = c.req.param("name");
    if (!name || name.length > 214) {
      return c.json({ error: "Package name must be between 1 and 214 characters." }, 400);
    }
    const verdict = limiter.check("api.market");
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterSeconds));
      return c.json({ error: "Marketplace origin rate limit exceeded" }, 429);
    }
    return next();
  });
  registerHealthRoute(app, MARKETPLACE_HEALTH_PATH);
}

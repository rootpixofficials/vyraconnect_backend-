import { Request, Response, NextFunction } from 'express';

/** Small in-memory sliding-window limiter (one PM2 process, so memory is enough). */
const hits = new Map<string, number[]>();

export function hit(key: string, limit: number, windowMs: number): { ok: boolean; retryAfterSec: number } {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= limit) {
    hits.set(key, list);
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((windowMs - (now - list[0])) / 1000)) };
  }
  list.push(now);
  hits.set(key, list);
  return { ok: true, retryAfterSec: 0 };
}

// Forget old keys every 10 minutes.
setInterval(() => {
  const now = Date.now();
  for (const [key, list] of hits) {
    if (!list.length || now - list[list.length - 1] > 6 * 60 * 60 * 1000) hits.delete(key);
  }
}, 10 * 60 * 1000).unref();

export function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

/** Express middleware: at most [limit] requests per IP per [windowMs] for this route group. */
export function limitByIp(name: string, limit: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = hit(`${name}:${clientIp(req)}`, limit, windowMs);
    if (!result.ok) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      return res.status(429).json({
        success: false,
        error: `Too many requests. Please try again in ${result.retryAfterSec} seconds.`,
        reason: 'RATE_LIMITED'
      });
    }
    next();
  };
}

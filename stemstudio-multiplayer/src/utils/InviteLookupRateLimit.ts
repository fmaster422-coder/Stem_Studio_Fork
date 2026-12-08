import type { NextFunction, Request, Response } from "express";

type WindowEntry = { count: number; resetAt: number };
type ConsumeResult = { allowed: boolean; retryAfterSeconds: number };

class SlidingWindowCounter {
    private readonly entries = new Map<string, WindowEntry>();
    private operations = 0;
    private static readonly MAX_TRACKED_KEYS = 20_000;

    constructor(private readonly limit: number, private readonly windowMs: number) {}

    consume(key: string, now = Date.now()): ConsumeResult {
        let entry = this.entries.get(key);
        if (!entry || entry.resetAt <= now) {
            this.operations += 1;
            if (this.operations % 256 === 0 || this.entries.size >= SlidingWindowCounter.MAX_TRACKED_KEYS) {
                this.prune(now);
            }
            if (this.entries.size >= SlidingWindowCounter.MAX_TRACKED_KEYS) {
                const oldestKey = this.entries.keys().next().value;
                if (oldestKey !== undefined) this.entries.delete(oldestKey);
            }
            entry = { count: 0, resetAt: now + this.windowMs };
            this.entries.set(key, entry);
        }

        if (entry.count >= this.limit) {
            return {
                allowed: false,
                retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
            };
        }

        entry.count += 1;
        return { allowed: true, retryAfterSeconds: 0 };
    }

    prune(now = Date.now()): void {
        for (const [key, entry] of this.entries) {
            if (entry.resetAt <= now) this.entries.delete(key);
        }
    }
}

/** In-memory per-process guard. The prototype runs one persistent Colyseus instance. */
export class InviteLookupRateLimiter {
    private readonly byUid: SlidingWindowCounter;
    private readonly byIp: SlidingWindowCounter;

    constructor(limit = 20, windowMs = 60_000) {
        this.byUid = new SlidingWindowCounter(limit, windowMs);
        this.byIp = new SlidingWindowCounter(limit, windowMs);
    }

    check(uid: string, ip: string, now = Date.now()): ConsumeResult {
        const uidResult = this.byUid.consume(uid, now);
        const ipResult = this.byIp.consume(ip, now);
        if (!uidResult.allowed || !ipResult.allowed) {
            return {
                allowed: false,
                retryAfterSeconds: Math.max(uidResult.retryAfterSeconds, ipResult.retryAfterSeconds),
            };
        }
        return { allowed: true, retryAfterSeconds: 0 };
    }
}

const inviteLookupRateLimiter = new InviteLookupRateLimiter();

export function requireInviteLookupRateLimit(req: Request, res: Response, next: NextFunction): void {
    const uid = res.locals.firebaseUser?.uid;
    if (!uid) {
        res.status(401).json({ message: "Firebase authentication required" });
        return;
    }

    // `req.ip` is resolved through Express's configured trusted proxy chain.
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const result = inviteLookupRateLimiter.check(uid, ip);
    if (!result.allowed) {
        res.setHeader("Retry-After", String(result.retryAfterSeconds));
        res.status(429).json({ message: "Too many invitation lookups. Try again later." });
        return;
    }
    next();
}

import type { APIRoute } from 'astro';
import { Redis } from '@upstash/redis';
import { getTrustedClientIp } from '../../lib/security';

// Initialize lazily or safely so it doesn't crash the Vercel lambda on boot
// if environment variables are missing.
let redis: Redis | null = null;
try {
  if (import.meta.env.UPSTASH_REDIS_REST_URL && import.meta.env.UPSTASH_REDIS_REST_TOKEN) {
    redis = new Redis({
      url: import.meta.env.UPSTASH_REDIS_REST_URL,
      token: import.meta.env.UPSTASH_REDIS_REST_TOKEN,
    });
  }
} catch (e) {
  console.warn("⚠️ Failed to initialize Redis:", e);
}

const MAX_CLICKS_PER_REQUEST = 50;
const MAX_CLICKS_PER_WINDOW = 100;
const WINDOW_SECONDS = 5;

export const GET: APIRoute = async () => {
  try {
    if (!redis) throw new Error("Redis is not configured");
    const score = await redis.get<number>('chimera_global_clicks') || 0;
    return new Response(JSON.stringify({ score }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error("Redis GET error:", error);
    return new Response(JSON.stringify({ error: 'Failed to fetch score', score: 0 }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
};

export const POST: APIRoute = async ({ request, clientAddress }) => {
  try {
    if (!redis) throw new Error("Redis is not configured");

    let increment = 1;
    try {
      const body = await request.json();
      if (body && body.clicks !== undefined) {
        if (typeof body.clicks !== 'number' || !Number.isFinite(body.clicks) || !Number.isInteger(body.clicks)) {
          return new Response(JSON.stringify({ error: 'Invalid click count' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        increment = body.clicks;
      }
    } catch {
      // Fall back to 1 click if body is empty
    }

    if (increment < 1) {
      return new Response(JSON.stringify({ error: 'Click count must be positive' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (increment > MAX_CLICKS_PER_REQUEST) {
      increment = MAX_CLICKS_PER_REQUEST;
    }

    // Use strictly trusted proxy IP (never spoofable X-Forwarded-For)
    const ip = getTrustedClientIp(request, clientAddress);

    // Rate Limiting Logic: Max 10 requests AND max 100 total clicks per 5 seconds per trusted IP
    if (ip !== 'unknown') {
      const rlReqKey = `rate_limit:clicker:req:${ip}`;
      const requests = await redis.incr(rlReqKey);
      if (requests === 1) {
        await redis.expire(rlReqKey, WINDOW_SECONDS);
      }
      if (requests > 10) {
        return new Response(JSON.stringify({ error: 'Too many requests', retryAfter: WINDOW_SECONDS }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const rlClicksKey = `rate_limit:clicker:clicks:${ip}`;
      const windowClicks = await redis.incrby(rlClicksKey, increment);
      if (windowClicks === increment) {
        await redis.expire(rlClicksKey, WINDOW_SECONDS);
      }
      if (windowClicks > MAX_CLICKS_PER_WINDOW) {
        return new Response(JSON.stringify({ error: 'Click rate limit exceeded', retryAfter: WINDOW_SECONDS }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    const score = await redis.incrby('chimera_global_clicks', increment);

    return new Response(JSON.stringify({ score }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    return new Response(JSON.stringify({ error: 'Failed to update score' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
};


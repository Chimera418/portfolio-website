import type { APIRoute } from 'astro';
import { Redis } from '@upstash/redis';
import { getCurrentWeekKey } from '../../lib/timeUtils';
import {
  buildArcadeSessionCookie,
  createArcadeSession,
  getTrustedClientIp,
  getVerifiedArcadeSessionId,
} from '../../lib/security';

const redis = new Redis({
  url: import.meta.env.UPSTASH_REDIS_REST_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: import.meta.env.UPSTASH_REDIS_REST_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
});

// Game scoring rules and server-side plausibility bounds:
// ascending: false = higher score is better; true = lower score is better (moves/guesses)
interface GameRule {
  ascending: boolean;
  min: number;
  max: number;
  step?: number;
}

const gameConfig: Record<string, GameRule> = {
  'chrome-dino': { ascending: false, min: 1, max: 99999 },
  'snake': { ascending: false, min: 1, max: 2000 },
  'tetris': { ascending: false, min: 1, max: 999999 },
  '2048': { ascending: false, min: 4, max: 3932156, step: 2 },
  'flappy-bird': { ascending: false, min: 1, max: 1000 },
  'color-guesser': { ascending: false, min: 1, max: 500 },
  'memory-match': { ascending: true, min: 8, max: 500 }, // 8 pairs => minimum 8 moves
  'wordle': { ascending: false, min: 1, max: 365 }, // Win streak
  'dont-wordle': { ascending: true, min: 1, max: 6 }, // 6 rows max
};

function hasGame(game: unknown): game is string {
  return typeof game === 'string' && Object.prototype.hasOwnProperty.call(gameConfig, game);
}

// Gets the current leaderboard and ensures the caller has a signed HttpOnly arcade session cookie
export const GET: APIRoute = async ({ request, url }) => {
  const game = url.searchParams.get('game');

  if (!hasGame(game)) {
    return new Response(JSON.stringify({ error: 'Invalid game' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const isAscending = gameConfig[game].ascending;
    const weekId = getCurrentWeekKey();
    const scoreKey = `leaderboard:${game}:${weekId}`;
    let topRaw: (string | number)[];

    if (isAscending) {
      topRaw = await redis.zrange(scoreKey, 0, 9, { withScores: true });
    } else {
      topRaw = await redis.zrange(scoreKey, 0, 9, { rev: true, withScores: true });
    }

    const top = [];
    for (let i = 0; i < topRaw.length; i += 2) {
      top.push({
        player: topRaw[i] as string,
        score: Math.floor(topRaw[i + 1] as number),
      });
    }

    // Verify existing signed HttpOnly session cookie, or mint a new server-side session
    let sid = getVerifiedArcadeSessionId(request);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Cache-Control': 'private, no-store',
    };

    if (!sid) {
      const created = createArcadeSession();
      sid = created.sid;
      headers['Set-Cookie'] = buildArcadeSessionCookie(created.token, request);
    }

    const existingInitials = await redis.hget<string>('arcade_registry', `session:${sid}`);

    return new Response(
      JSON.stringify({
        top,
        ascending: isAscending,
        playerIPInitials: existingInitials || null,
      }),
      { status: 200, headers }
    );
  } catch (error) {
    console.error('Redis error:', error);
    return new Response(JSON.stringify({ error: 'Database error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};

// Submits a new score bound strictly to the server-signed HttpOnly session cookie
export const POST: APIRoute = async ({ request, clientAddress }) => {
  try {
    // 1. Authenticate caller strictly via server-signed HttpOnly session cookie.
    // Never trust client-supplied deviceId, x-device-id, or x-forwarded-for for identity.
    const sid = getVerifiedArcadeSessionId(request);
    if (!sid) {
      return new Response(
        JSON.stringify({ error: 'Active arcade session required. Please reload the game.' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 2. Trusted-IP rate limiting (max 15 submissions per minute)
    const trustedIp = getTrustedClientIp(request, clientAddress);
    if (trustedIp !== 'unknown') {
      const rlKey = `rate_limit:leaderboard:${trustedIp}`;
      const count = await redis.incr(rlKey);
      if (count === 1) {
        await redis.expire(rlKey, 60);
      }
      if (count > 15) {
        return new Response(
          JSON.stringify({ error: 'Too many score submissions. Please wait a moment.' }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    const body = await request.json();
    const { game, player, score } = body ?? {};

    if (!hasGame(game)) {
      return new Response(JSON.stringify({ error: 'Invalid game' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (typeof player !== 'string' || typeof score !== 'number') {
      return new Response(JSON.stringify({ error: 'Missing or invalid fields' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 3. Server-side score integrity validation
    const rule = gameConfig[game];
    if (
      !Number.isFinite(score) ||
      !Number.isInteger(score) ||
      score < rule.min ||
      score > rule.max ||
      (rule.step && score % rule.step !== 0)
    ) {
      return new Response(JSON.stringify({ error: 'Invalid score for this game' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 4. Enforce 3-15 chars, alphanumeric and underscore only
    const finalPlayer = player.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 15).toUpperCase();
    if (finalPlayer.length < 3) {
      return new Response(
        JSON.stringify({ error: 'Username must be at least 3 valid characters' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 5. Enforce 1-username-per-session binding
    const existingInitials = await redis.hget<string>('arcade_registry', `session:${sid}`);

    if (existingInitials) {
      if (existingInitials !== finalPlayer) {
        return new Response(
          JSON.stringify({ error: `Session is locked to username ${existingInitials}` }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
    } else {
      // Anti-squatting guard: prevent bypassing 1-username-per-device by clearing cookies
      if (trustedIp !== 'unknown') {
        const ipRegKey = `arcade_ip_reg:${trustedIp}`;
        const existingIpSid = await redis.get<string>(ipRegKey);
        if (existingIpSid && existingIpSid !== sid) {
          return new Response(
            JSON.stringify({ error: 'A player username was already registered from this network recently.' }),
            { status: 429, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }

      // Atomically claim the username so concurrent requests cannot race
      const claimed = await redis.hsetnx('arcade_registry', `user:${finalPlayer}`, sid);
      if (claimed === 0) {
        return new Response(
          JSON.stringify({ error: 'Username is already taken by another player' }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }

      await redis.hset('arcade_registry', {
        [`session:${sid}`]: finalPlayer,
      });

      if (trustedIp !== 'unknown') {
        await redis.set(`arcade_ip_reg:${trustedIp}`, sid, { ex: 7 * 24 * 60 * 60 });
      }
    }

    const isAscending = rule.ascending;
    const weekId = getCurrentWeekKey();
    const scoreKey = `leaderboard:${game}:${weekId}`;

    // Create the tie-breaker fraction based on time
    const EPOCH_2024 = 1704067200;
    const currentSeconds = Math.floor(Date.now() / 1000);
    const relativeSeconds = Math.max(0, currentSeconds - EPOCH_2024);
    const fraction = relativeSeconds / 10000000000;

    // For ascending (lowest score wins): earlier time -> lower fraction -> lower total
    // For descending (highest score wins): earlier time -> higher fraction -> higher total
    const scoreWithTieBreaker = isAscending ? score + fraction : score + (0.99 - fraction);

    const currentScore = await redis.zscore(scoreKey, finalPlayer);
    let shouldUpdate = true;

    if (currentScore !== null) {
      const currentIntScore = Math.floor(currentScore);
      if (isAscending && score >= currentIntScore) {
        shouldUpdate = false;
      } else if (!isAscending && score <= currentIntScore) {
        shouldUpdate = false;
      }
    }

    if (shouldUpdate) {
      await redis.zadd(scoreKey, { score: scoreWithTieBreaker, member: finalPlayer });
      // Keep leaderboards around for 7 days before expiring to auto-delete old ones
      await redis.expire(scoreKey, 7 * 24 * 60 * 60);
    }

    return new Response(
      JSON.stringify({ success: true, player: finalPlayer, updated: shouldUpdate }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'private, no-store',
        },
      }
    );
  } catch (error) {
    console.error('Submission error:', error);
    return new Response(JSON.stringify({ error: 'Server error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};


import type { APIRoute } from 'astro';
import { Redis } from '@upstash/redis';
import { supabase } from '../../lib/supabase';
import { getTrustedClientIp, sanitizeHttpUrl } from '../../lib/security';

const ALLOWED_PLATFORMS = new Set([
  'twitter',
  'github',
  'linkedin',
  'youtube',
  'dribbble',
  'twitch',
  'spotify',
  'instagram',
  'discord',
  'other',
]);

let redis: Redis | null = null;
try {
  const url = import.meta.env.UPSTASH_REDIS_REST_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = import.meta.env.UPSTASH_REDIS_REST_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    redis = new Redis({ url, token });
  }
} catch {
  redis = null;
}

export const GET: APIRoute = async () => {
  try {
    const { data, error } = await supabase
      .from('guestbook')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) {
      console.error('Supabase GET error:', error);
      return new Response(JSON.stringify({ error: 'Failed to load guestbook entries' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Defense in depth: sanitize any legacy stored website URLs before returning
    const safeEntries = (data || []).map((entry: any) => ({
      ...entry,
      website: entry?.website ? sanitizeHttpUrl(entry.website) : null,
    }));

    return new Response(JSON.stringify(safeEntries), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=10, s-maxage=60, stale-while-revalidate=120'
      }
    });
  } catch (error: any) {
    console.error('Server GET error:', error);
    return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
};

export const POST: APIRoute = async ({ request, clientAddress }) => {
  try {
    // Rate limit guestbook submissions: max 5 posts per 10 minutes per trusted IP
    if (redis) {
      const ip = getTrustedClientIp(request, clientAddress);
      if (ip !== 'unknown') {
        const rlKey = `rate_limit:guestbook:${ip}`;
        const count = await redis.incr(rlKey);
        if (count === 1) {
          await redis.expire(rlKey, 600);
        }
        if (count > 5) {
          return new Response(JSON.stringify({ error: 'Too many messages. Please wait a few minutes.' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
    }

    const body = await request.json();
    const rawName = typeof body?.name === 'string' ? body.name.replace(/\0/g, '').trim() : '';
    const rawMessage = typeof body?.message === 'string' ? body.message.replace(/\0/g, '').trim() : '';
    const rawHandle = typeof body?.handle === 'string' ? body.handle.replace(/\0/g, '').trim() : '';
    const rawWebsite = typeof body?.website === 'string' ? body.website.replace(/\0/g, '').trim() : '';
    const rawPlatform = typeof body?.platform === 'string' ? body.platform.toLowerCase().trim() : '';

    if (!rawName || !rawMessage) {
      return new Response(JSON.stringify({ error: 'Name and message are required' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (rawName.length > 40 || rawMessage.length > 280 || rawHandle.length > 40 || rawWebsite.length > 120) {
      return new Response(JSON.stringify({ error: 'Input exceeds maximum allowed length' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    let safeWebsite: string | null = null;
    if (rawWebsite) {
      safeWebsite = sanitizeHttpUrl(rawWebsite);
      if (!safeWebsite) {
        return new Response(JSON.stringify({ error: 'Website must be a valid http:// or https:// URL' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    const safePlatform = rawPlatform && ALLOWED_PLATFORMS.has(rawPlatform) ? rawPlatform : null;

    // For platform "other", ensure handle resolves to a valid http(s) URL if provided
    let safeHandle: string | null = rawHandle || null;
    if (safeHandle && safePlatform === 'other') {
      const candidate = /^https?:\/\//i.test(safeHandle) ? safeHandle : `https://${safeHandle.replace(/^@/, '')}`;
      const validated = sanitizeHttpUrl(candidate);
      if (!validated) {
        return new Response(JSON.stringify({ error: 'Invalid link handle' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    const parsedAvatar = Number.parseInt(String(body?.avatarIdx ?? '0'), 10);
    const safeAvatarIdx = Number.isFinite(parsedAvatar) ? Math.max(0, Math.min(44, parsedAvatar)) : 0;

    const { data, error } = await supabase
      .from('guestbook')
      .insert([
        {
          name: rawName,
          handle: safeHandle,
          website: safeWebsite,
          message: rawMessage,
          avatarIdx: safeAvatarIdx,
          platform: safePlatform,
        }
      ])
      .select()
      .single();

    if (error) {
      console.error('Supabase error:', error);
      return new Response(JSON.stringify({ error: 'Failed to save guestbook entry' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (error: any) {
    console.error('Server error:', error);
    return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
};


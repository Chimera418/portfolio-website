import type { APIRoute } from 'astro';
import {
  fetchPlayingNow,
  fetchRecentListens,
  getListenBrainzConfig,
  normalizeListen,
  type NormalizedTrack,
} from '../../lib/listenbrainz';

// Server-rendered endpoint returning the user's most recent ListenBrainz listens.
export const prerender = false;

let cached: NormalizedTrack[] | null = null;
let cacheExpiry = 0;
const CACHE_MS = 30000;

export const GET: APIRoute = async () => {
  try {
    if (Date.now() < cacheExpiry && cached) {
      return new Response(JSON.stringify({ tracks: cached }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60',
        },
      });
    }

    const { user, token } = getListenBrainzConfig();
    if (!user) {
      throw new Error('Missing LISTENBRAINZ_USER in environment variables.');
    }

    const [playingNow, rawListens] = await Promise.all([
      fetchPlayingNow(user, token).catch(() => null),
      fetchRecentListens(user, 10, token),
    ]);

    const normalized: NormalizedTrack[] = [];

    if (playingNow) {
      const live = await normalizeListen(playingNow, user, true);
      if (live) normalized.push(live);
    }

    const recentNormalized = await Promise.all(
      rawListens.slice(0, 10).map((raw) => normalizeListen(raw, user, false)),
    );

    for (const item of recentNormalized) {
      if (!item) continue;
      // Avoid showing the same track twice if ListenBrainz already recorded it
      const first = normalized[0];
      if (
        first?.nowPlaying &&
        first.name.toLowerCase() === item.name.toLowerCase() &&
        first.artist.toLowerCase() === item.artist.toLowerCase()
      ) {
        continue;
      }
      normalized.push(item);
      if (normalized.length >= 10) break;
    }

    cached = normalized;
    cacheExpiry = Date.now() + CACHE_MS;

    return new Response(JSON.stringify({ tracks: normalized }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60',
      },
    });
  } catch (error: any) {
    console.error('ListenBrainz recent error:', error);
    if (cached) {
      return new Response(JSON.stringify({ tracks: cached }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ tracks: [], error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};

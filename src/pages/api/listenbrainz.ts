import type { APIRoute } from 'astro';
import {
  fetchPlayingNow,
  fetchRecentListens,
  getListenBrainzConfig,
  normalizeListen,
  type NormalizedTrack,
} from '../../lib/listenbrainz';

// This endpoint must be rendered on the server
export const prerender = false;

// In-memory cache to avoid hammering ListenBrainz on every poll
let cachedData: NormalizedTrack | null = null;
let cacheExpiry = 0;
const CACHE_MS = 20000;

export const GET: APIRoute = async () => {
  try {
    if (Date.now() < cacheExpiry && cachedData) {
      return new Response(JSON.stringify({ track: cachedData }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30',
        },
      });
    }

    const { user, token } = getListenBrainzConfig();
    if (!user) {
      throw new Error('Missing LISTENBRAINZ_USER in environment variables.');
    }

    const [playingNow, recent] = await Promise.all([
      fetchPlayingNow(user, token).catch(() => null),
      fetchRecentListens(user, 1, token),
    ]);

    let track: NormalizedTrack | null = null;
    if (playingNow) {
      track = await normalizeListen(playingNow, user, true);
    } else if (recent[0]) {
      track = await normalizeListen(recent[0], user, false);
    }

    if (track) {
      cachedData = track;
      cacheExpiry = Date.now() + CACHE_MS;
    } else if (cachedData) {
      track = cachedData;
      cacheExpiry = Date.now() + CACHE_MS;
    }

    return new Response(JSON.stringify({ track }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30',
      },
    });
  } catch (error: any) {
    console.error('ListenBrainz API error:', error);

    if (cachedData) {
      return new Response(JSON.stringify({ track: cachedData }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30',
        },
      });
    }

    return new Response(JSON.stringify({ track: null, error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};

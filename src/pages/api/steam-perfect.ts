import type { APIRoute } from 'astro';
import { timingSafeEqualStr } from '../../lib/security';

export const prerender = false;

interface PerfectGame {
  appid: number;
  name: string;
  achievements: {
    unlocked: number;
    total: number;
  };
  playtime?: string;
  image: string;
  capsule?: string;
  url: string;
  badge?: string;
}

interface CandidateMeta {
  name?: string;
  playtime?: string;
  image?: string;
  capsule?: string;
}

// In-memory cache for fast local responses within the same instance
let inMemoryCache: { games: PerfectGame[]; timestamp: number } | null = null;
const CACHE_TTL_MS = 1000 * 60 * 60; // 1 hour
const REDIS_CACHE_KEY = 'perfect_games_v6';
const REDIS_TTL_SEC = 60 * 60 * 6; // 6 hours
const STEAM_PROFILE_URL = 'https://steamcommunity.com/id/gamingchimera';

// Optional image/playtime overrides (plus private-marked Steam apps omitted by GetOwnedGames)
const METADATA_OVERRIDES: Record<number, CandidateMeta> = {
  2483190: {
    name: 'Forza Horizon 6',
    playtime: '31.0 hrs',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/2483190/c53fe3362cc3267a5d34aca3e796b90963e0e23f/header_alt_assets_6.jpg?t=1793894652',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/2483190/d0e851e9a3d316fb587984f22d81e6288b2f1485/capsule_231x87_alt_assets_6.jpg?t=1793894652',
  },
  1817070: {
    name: 'Marvel’s Spider-Man Remastered',
    playtime: '69.1 hrs',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1817070/header.jpg?t=1787838689',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1817070/capsule_231x87.jpg?t=1787838689',
  },
  4796160: {
    name: 'Print I Love U',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/4796160/3dd47ea7113f34c01e6301639cc11ec9b6f58019/header.jpg?t=1791545817',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/4796160/83730f8b1691d56512d4692c052772f003d9ad26/capsule_231x87.jpg?t=1791545817',
  },
  // Private-marked app omitted from GetOwnedGames; verified via public XML stats
  1111030: {
    name: 'Hentai Bad Girls',
    playtime: 'Played',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1111030/header.jpg?t=1777667815',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1111030/capsule_231x87.jpg?t=1777667815',
  },
};

function formatPlaytime(minutes?: number): string | undefined {
  if (!minutes || minutes <= 0) return undefined;
  return `${(minutes / 60).toFixed(1)} hrs`;
}

/**
 * Fallback verification via public Steam Community XML stats (handles games where
 * Steam's Web API returns 403 even though public stats XML is accessible).
 */
async function verifyViaSteamXml(
  appid: number,
  meta: CandidateMeta,
): Promise<PerfectGame | null> {
  try {
    const res = await fetch(`${STEAM_PROFILE_URL}/stats/${appid}/?tab=achievements&xml=1`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Accept: 'text/xml,application/xml,*/*',
      },
    });
    if (!res.ok) return null;
    const xml = await res.text();
    const total = (xml.match(/<achievement\b/g) || []).length;
    const unlocked = (xml.match(/closed="1"/g) || []).length;
    if (total === 0 || unlocked !== total) return null;

    const nameMatch = xml.match(/<gameName><!\[CDATA\[(.*?)\]\]><\/gameName>/);
    return {
      appid,
      name: meta.name || nameMatch?.[1] || `App ${appid}`,
      achievements: { unlocked, total },
      playtime: meta.playtime || '100%',
      image:
        meta.image ||
        `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/header.jpg`,
      capsule:
        meta.capsule ||
        `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appid}/capsule_184x69.jpg`,
      url: `${STEAM_PROFILE_URL}/stats/${appid}/?tab=achievements`,
      badge: '100% Complete',
    };
  } catch {
    return null;
  }
}

/**
 * Verify a single Steam game's achievement completion via the official Steam Web API,
 * falling back to Steam Community XML when the Web API returns 403.
 */
async function verifyViaSteamWebApi(
  appid: number,
  apiKey: string,
  steamId: string,
  meta: CandidateMeta,
): Promise<PerfectGame | null> {
  try {
    const res = await fetch(
      `https://api.steampowered.com/ISteamUserStats/GetPlayerAchievements/v1/?key=${encodeURIComponent(apiKey)}&steamid=${encodeURIComponent(steamId)}&appid=${appid}`,
    );
    if (!res.ok) {
      if (res.status === 403) {
        return await verifyViaSteamXml(appid, meta);
      }
      return null;
    }
    const data = await res.json();
    const stats = data?.playerstats;
    if (!stats?.success || !Array.isArray(stats.achievements) || stats.achievements.length === 0) {
      return null;
    }

    const total = stats.achievements.length;
    const unlocked = stats.achievements.filter((a: any) => a.achieved === 1).length;
    if (unlocked !== total) return null;

    return {
      appid,
      name: meta.name || stats.gameName || `App ${appid}`,
      achievements: { unlocked, total },
      playtime: meta.playtime || '100%',
      image:
        meta.image ||
        `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/header.jpg`,
      capsule:
        meta.capsule ||
        `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appid}/capsule_184x69.jpg`,
      url: `${STEAM_PROFILE_URL}/stats/${appid}/?tab=achievements`,
      badge: '100% Complete',
    };
  } catch (err) {
    console.warn(`[Steam Perfect] Web API check failed for appid ${appid}:`, err);
    return null;
  }
}

/**
 * Automatically discover and verify all 100% completed games across the user's own
 * library and any configured Steam Family member libraries.
 */
async function fetchAndVerifyAllPerfectGames(
  apiKey: string,
  steamId: string,
  familyIds: string[],
): Promise<PerfectGame[]> {
  const candidateMap = new Map<number, CandidateMeta>();

  // 1. Fetch owned games across user + all Steam Family members in parallel
  const libraryIds = Array.from(new Set([steamId, ...familyIds].filter(Boolean)));

  await Promise.all(
    libraryIds.map(async (sid) => {
      try {
        const res = await fetch(
          `https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?key=${encodeURIComponent(apiKey)}&steamid=${encodeURIComponent(sid)}&include_appinfo=true&include_played_free_games=true&include_free_sub=true&skip_unvetted_apps=false`,
        );
        if (!res.ok) return;
        const data = await res.json();
        const games: any[] = data?.response?.games ?? [];
        for (const g of games) {
          if (!g || typeof g.appid !== 'number') continue;
          const existing = candidateMap.get(g.appid) || {};
          const override = METADATA_OVERRIDES[g.appid] || {};
          candidateMap.set(g.appid, {
            name: override.name || existing.name || g.name,
            playtime:
              sid === steamId
                ? formatPlaytime(g.playtime_forever) || override.playtime || existing.playtime
                : existing.playtime || override.playtime,
            image: override.image || existing.image,
            capsule: override.capsule || existing.capsule,
          });
        }
      } catch (err) {
        console.warn(`[Steam Perfect] GetOwnedGames failed for ${sid}:`, err);
      }
    }),
  );

  // Include private-marked override seeds (like 1111030) that GetOwnedGames omits
  for (const [idStr, meta] of Object.entries(METADATA_OVERRIDES)) {
    const id = Number(idStr);
    if (!candidateMap.has(id)) {
      candidateMap.set(id, { ...meta });
    }
  }

  // 2. Fast batch filter via GetTopAchievementsForGames (100 appids per request)
  //    to keep only games where the user has unlocked at least 1 achievement.
  const allAppIds = Array.from(candidateMap.keys());
  const activeAppIds: number[] = [];

  for (let i = 0; i < allAppIds.length; i += 100) {
    const chunk = allAppIds.slice(i, i + 100);
    const qs = chunk.map((id, idx) => `appids[${idx}]=${id}`).join('&');
    try {
      const res = await fetch(
        `https://api.steampowered.com/IPlayerService/GetTopAchievementsForGames/v1/?key=${encodeURIComponent(apiKey)}&steamid=${encodeURIComponent(steamId)}&max_achievements=1&${qs}`,
      );
      if (!res.ok) continue;
      const data = await res.json();
      for (const g of data?.response?.games ?? []) {
        if (g.total_achievements > 0 && Array.isArray(g.achievements) && g.achievements.length > 0) {
          activeAppIds.push(g.appid);
        }
      }
    } catch (err) {
      console.warn('[Steam Perfect] GetTopAchievementsForGames batch error:', err);
    }
  }

  // 3. Verify exact 100% completion on only the games with achievement progress
  const perfectGames: PerfectGame[] = [];
  for (let i = 0; i < activeAppIds.length; i += 15) {
    const batch = activeAppIds.slice(i, i + 15);
    const results = await Promise.all(
      batch.map((appid) =>
        verifyViaSteamWebApi(appid, apiKey, steamId, candidateMap.get(appid) || {}),
      ),
    );
    for (const game of results) {
      if (game) perfectGames.push(game);
    }
  }

  // Sort by total achievements count (descending) so major games lead
  perfectGames.sort((a, b) => b.achievements.total - a.achievements.total);

  return perfectGames;
}

export const GET: APIRoute = async (ctx) => {
  const url =
    ctx?.url ||
    (ctx?.request ? new URL(ctx.request.url) : new URL('http://localhost/api/steam-perfect'));
  const requestedRefresh =
    url.searchParams.get('refresh') === '1' || url.searchParams.get('flush') === '1';

  let forceRefresh = false;
  if (requestedRefresh) {
    const expectedSecret =
      (import.meta.env?.CACHE_REVALIDATE_SECRET as string | undefined) ||
      process.env.CACHE_REVALIDATE_SECRET;
    const authHeader = ctx?.request?.headers.get('authorization') || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const providedSecret =
      bearerToken || ctx?.request?.headers.get('x-revalidate-secret')?.trim() || '';

    if (
      !expectedSecret ||
      !providedSecret ||
      !timingSafeEqualStr(providedSecret, expectedSecret)
    ) {
      return new Response(JSON.stringify({ error: 'Unauthorized cache refresh' }), {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
      });
    }
    forceRefresh = true;
  }

  // 1. Check in-memory cache
  if (!forceRefresh && inMemoryCache && Date.now() - inMemoryCache.timestamp < CACHE_TTL_MS) {
    return new Response(
      JSON.stringify({
        games: inMemoryCache.games,
        totalCount: inMemoryCache.games.length,
        cached: true,
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
        },
      },
    );
  }

  const UPSTASH_URL =
    (import.meta.env?.UPSTASH_REDIS_REST_URL as string | undefined) ||
    process.env.UPSTASH_REDIS_REST_URL;
  const UPSTASH_TOKEN =
    (import.meta.env?.UPSTASH_REDIS_REST_TOKEN as string | undefined) ||
    process.env.UPSTASH_REDIS_REST_TOKEN;

  // 2. Check Upstash Redis cache
  if (!forceRefresh && UPSTASH_URL && UPSTASH_TOKEN) {
    try {
      const res = await fetch(`${UPSTASH_URL}/get/${REDIS_CACHE_KEY}`, {
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
      });
      const data = await res.json();
      if (data.result) {
        const parsed = JSON.parse(data.result);
        if (Array.isArray(parsed) && parsed.length > 0) {
          inMemoryCache = { games: parsed, timestamp: Date.now() };
          return new Response(
            JSON.stringify({ games: parsed, totalCount: parsed.length, cached: true }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
              },
            },
          );
        }
      }
    } catch (redisErr) {
      console.warn('[Steam Perfect] Redis read error:', redisErr);
    }
  }

  const STEAM_API_KEY =
    (import.meta.env?.STEAM_API_KEY as string | undefined) || process.env.STEAM_API_KEY;
  const STEAM_ID =
    (import.meta.env?.STEAM_ID as string | undefined) || process.env.STEAM_ID || '76561199145733042';
  const familyRaw =
    (import.meta.env?.STEAM_FAMILY_IDS as string | undefined) || process.env.STEAM_FAMILY_IDS || '';
  const familyIds = familyRaw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));

  // 3. Live automatic discovery & verification via Steam Web API
  if (STEAM_API_KEY) {
    try {
      const verifiedGames = await fetchAndVerifyAllPerfectGames(
        STEAM_API_KEY,
        STEAM_ID,
        familyIds,
      );

      if (verifiedGames.length > 0) {
        inMemoryCache = { games: verifiedGames, timestamp: Date.now() };

        if (UPSTASH_URL && UPSTASH_TOKEN) {
          try {
            await fetch(`${UPSTASH_URL}/set/${REDIS_CACHE_KEY}?ex=${REDIS_TTL_SEC}`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${UPSTASH_TOKEN}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(JSON.stringify(verifiedGames)),
            });
          } catch (setErr) {
            console.warn('[Steam Perfect] Redis write error:', setErr);
          }
        }

        return new Response(
          JSON.stringify({ games: verifiedGames, totalCount: verifiedGames.length, cached: false }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
            },
          },
        );
      }
    } catch (liveErr) {
      console.error('[Steam Perfect] Live verification error:', liveErr);
    }
  }

  return new Response(JSON.stringify({ games: [], totalCount: 0, cached: false }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, s-maxage=300',
    },
  });
};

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
const REDIS_CACHE_KEY = 'perfect_games_v5';
const REDIS_TTL_SEC = 60 * 60 * 6; // 6 hours
const STEAM_PROFILE_URL = 'https://steamcommunity.com/id/gamingchimera';

// Known candidate games (covers Family Shared titles that Steam's GetOwnedGames omits)
const KNOWN_CANDIDATES: Array<{ appid: number } & CandidateMeta> = [
  {
    appid: 2483190,
    name: 'Forza Horizon 6',
    playtime: '31.0 hrs',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/2483190/c53fe3362cc3267a5d34aca3e796b90963e0e23f/header_alt_assets_6.jpg?t=1793894652',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/2483190/d0e851e9a3d316fb587984f22d81e6288b2f1485/capsule_231x87_alt_assets_6.jpg?t=1793894652',
  },
  {
    appid: 1817070,
    name: 'Marvel’s Spider-Man Remastered',
    playtime: '69.1 hrs',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1817070/header.jpg?t=1787838689',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1817070/capsule_231x87.jpg?t=1787838689',
  },
  {
    appid: 1817190,
    name: 'Marvel’s Spider-Man: Miles Morales',
    playtime: '100%',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1817190/header.jpg',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1817190/capsule_231x87.jpg',
  },
  {
    appid: 752590,
    name: 'A Plague Tale: Innocence',
    playtime: '15.2 hrs',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/752590/header.jpg?t=1784712345',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/752590/capsule_231x87.jpg?t=1784712345',
  },
  {
    appid: 2592160,
    name: 'Dispatch',
    playtime: '24.2 hrs',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/2592160/header.jpg?t=1792683942',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/2592160/925ffa7e3699d5c9c1369be5d4c3369f0e907e00/capsule_231x87.jpg?t=1792683942',
  },
  {
    appid: 4796160,
    name: 'Print I Love U',
    playtime: 'Played',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/4796160/3dd47ea7113f34c01e6301639cc11ec9b6f58019/header.jpg?t=1791545817',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/4796160/83730f8b1691d56512d4692c052772f003d9ad26/capsule_231x87.jpg?t=1791545817',
  },
  {
    appid: 1111030,
    name: 'Hentai Bad Girls',
    playtime: 'Played',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1111030/header.jpg?t=1777667815',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1111030/capsule_231x87.jpg?t=1777667815',
  },
  {
    appid: 1849000,
    name: 'SEX with HITLER',
    playtime: 'Played',
    image:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1849000/header.jpg?t=1740693153',
    capsule:
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1849000/capsule_231x87.jpg?t=1740693153',
  },
];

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
 * Resolve a game name (e.g., from Lanyard recent_games) to a Steam appid.
 */
async function lookupSteamAppId(name: string): Promise<number | null> {
  try {
    const res = await fetch(
      `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(name)}&l=english&cc=US`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    const first = data?.items?.[0];
    return typeof first?.id === 'number' ? first.id : null;
  } catch {
    return null;
  }
}

/**
 * Discover and verify all 100% completed games via the official Steam Web API.
 */
async function fetchAndVerifyAllPerfectGames(
  apiKey: string,
  steamId: string,
  upstashUrl?: string,
  upstashToken?: string,
): Promise<PerfectGame[]> {
  const candidateMap = new Map<number, CandidateMeta>();

  // 1. Seed with known candidates (includes Family Shared titles)
  for (const c of KNOWN_CANDIDATES) {
    candidateMap.set(c.appid, {
      name: c.name,
      playtime: c.playtime,
      image: c.image,
      capsule: c.capsule,
    });
  }

  // 2. Fetch all owned games + recently played games from Steam Web API
  const [ownedRes, recentRes] = await Promise.all([
    fetch(
      `https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?key=${encodeURIComponent(apiKey)}&steamid=${encodeURIComponent(steamId)}&include_appinfo=true&include_played_free_games=true`,
    ).catch(() => null),
    fetch(
      `https://api.steampowered.com/IPlayerService/GetRecentlyPlayedGames/v1/?key=${encodeURIComponent(apiKey)}&steamid=${encodeURIComponent(steamId)}&count=20`,
    ).catch(() => null),
  ]);

  const mergeSteamGame = (g: any) => {
    if (!g || typeof g.appid !== 'number') return;
    const existing = candidateMap.get(g.appid) || {};
    candidateMap.set(g.appid, {
      ...existing,
      name: existing.name || g.name,
      playtime: formatPlaytime(g.playtime_forever) || existing.playtime,
    });
  };

  if (ownedRes?.ok) {
    const ownedData = await ownedRes.json().catch(() => null);
    const ownedGames: any[] = ownedData?.response?.games ?? [];
    for (const g of ownedGames) {
      if (g.playtime_forever > 0) mergeSteamGame(g);
    }
  }

  if (recentRes?.ok) {
    const recentData = await recentRes.json().catch(() => null);
    const recentGames: any[] = recentData?.response?.games ?? [];
    for (const g of recentGames) {
      mergeSteamGame(g);
    }
  }

  // 3. Also pull Lanyard recent_games from Upstash to catch newly played Family Shared games
  if (upstashUrl && upstashToken) {
    try {
      const r = await fetch(`${upstashUrl}/get/recent_games`, {
        headers: { Authorization: `Bearer ${upstashToken}` },
      });
      const j = await r.json();
      const recentList: any[] = j?.result ? JSON.parse(j.result) : [];
      if (Array.isArray(recentList)) {
        const knownNames = new Set(
          Array.from(candidateMap.values())
            .map((m) => m.name?.toLowerCase().trim())
            .filter(Boolean),
        );
        const toLookup = recentList
          .filter((g) => g?.name && !knownNames.has(g.name.toLowerCase().trim()))
          .slice(0, 6);

        const resolved = await Promise.all(
          toLookup.map(async (g) => ({
            name: g.name as string,
            appid: await lookupSteamAppId(g.name),
          })),
        );
        for (const item of resolved) {
          if (item.appid && !candidateMap.has(item.appid)) {
            candidateMap.set(item.appid, { name: item.name });
          }
        }
      }
    } catch (err) {
      console.warn('[Steam Perfect] Lanyard recent_games discovery error:', err);
    }
  }

  // 4. Verify all candidates in batches of 15 via Steam Web API
  const entries = Array.from(candidateMap.entries());
  const perfectGames: PerfectGame[] = [];

  for (let i = 0; i < entries.length; i += 15) {
    const batch = entries.slice(i, i + 15);
    const results = await Promise.all(
      batch.map(([appid, meta]) => verifyViaSteamWebApi(appid, apiKey, steamId, meta)),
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

  // 3. Live verification via official Steam Web API
  if (STEAM_API_KEY) {
    try {
      const verifiedGames = await fetchAndVerifyAllPerfectGames(
        STEAM_API_KEY,
        STEAM_ID,
        UPSTASH_URL,
        UPSTASH_TOKEN,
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

  // 4. Fallback to known list if live fetching fails completely
  const fallback = KNOWN_CANDIDATES.map((c) => ({
    appid: c.appid,
    name: c.name || `App ${c.appid}`,
    achievements: { unlocked: 100, total: 100 },
    playtime: c.playtime,
    image:
      c.image ||
      `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${c.appid}/header.jpg`,
    capsule:
      c.capsule ||
      `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${c.appid}/capsule_184x69.jpg`,
    url: `${STEAM_PROFILE_URL}/stats/${c.appid}/?tab=achievements`,
    badge: '100% Complete',
  }));

  return new Response(
    JSON.stringify({ games: fallback, totalCount: fallback.length, cached: false }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, s-maxage=300',
      },
    },
  );
};

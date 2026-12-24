const LB_API = 'https://api.listenbrainz.org/1';

export interface NormalizedTrack {
  name: string;
  artist: string;
  album: string;
  image: string | null;
  url: string;
  nowPlaying: boolean;
  playedAt: number | null;
  when: string;
}

export function getListenBrainzConfig() {
  const user = (
    (import.meta.env?.LISTENBRAINZ_USER as string | undefined) ||
    process.env.LISTENBRAINZ_USER ||
    ''
  ).trim();
  const token = (
    (import.meta.env?.LISTENBRAINZ_TOKEN as string | undefined) ||
    process.env.LISTENBRAINZ_TOKEN ||
    ''
  ).trim();
  return { user, token };
}

export function buildHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'ChimerasRealm/1.0 (https://chimera-realm.foo)',
  };
  if (token) {
    headers.Authorization = `Token ${token}`;
  }
  return headers;
}

/** Fall back to iTunes cover art when Cover Art Archive metadata is absent. */
async function itunesArtwork(artist: string, track: string): Promise<string | null> {
  try {
    const term = `${artist} ${track}`.trim();
    if (!term) return null;
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=1`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    const art: string | undefined = data?.results?.[0]?.artworkUrl100;
    return art ? art.replace('100x100bb', '600x600bb').replace('100x100', '600x600') : null;
  } catch {
    return null;
  }
}

function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function formatRelativeTime(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export async function normalizeListen(
  raw: any,
  user: string,
  nowPlaying: boolean,
): Promise<NormalizedTrack | null> {
  const meta = raw?.track_metadata;
  if (!meta) return null;

  const name: string = meta.track_name ?? '';
  const artist: string = meta.artist_name ?? '';
  const album: string = meta.release_name ?? '';
  if (!name && !artist) return null;

  const mapping = meta.mbid_mapping ?? {};
  const info = meta.additional_info ?? {};

  let image: string | null = null;
  if (mapping.caa_id && mapping.caa_release_mbid) {
    image = `https://coverartarchive.org/release/${encodeURIComponent(mapping.caa_release_mbid)}/${encodeURIComponent(String(mapping.caa_id))}-500.jpg`;
  } else {
    image = await itunesArtwork(artist, name);
  }

  const recordingMbid = mapping.recording_mbid || info.recording_mbid;
  const originUrl = safeHttpUrl(info.origin_url) || safeHttpUrl(info.spotify_id);
  const url =
    originUrl ||
    (recordingMbid
      ? `https://musicbrainz.org/recording/${encodeURIComponent(recordingMbid)}`
      : `https://listenbrainz.org/user/${encodeURIComponent(user)}/`);

  const playedAt =
    !nowPlaying && typeof raw.listened_at === 'number' ? raw.listened_at * 1000 : null;

  return {
    name,
    artist,
    album,
    image,
    url,
    nowPlaying,
    playedAt,
    when: nowPlaying ? 'Listening now' : playedAt ? formatRelativeTime(playedAt) : '',
  };
}

export async function fetchPlayingNow(user: string, token?: string): Promise<any | null> {
  const res = await fetch(
    `${LB_API}/user/${encodeURIComponent(user)}/playing-now`,
    { headers: buildHeaders(token) },
  );
  if (!res.ok) {
    throw new Error(`ListenBrainz playing-now returned ${res.status}`);
  }
  const data = await res.json();
  return data?.payload?.listens?.[0] ?? null;
}

export async function fetchRecentListens(
  user: string,
  count: number,
  token?: string,
): Promise<any[]> {
  const res = await fetch(
    `${LB_API}/user/${encodeURIComponent(user)}/listens?count=${count}`,
    { headers: buildHeaders(token) },
  );
  if (!res.ok) {
    throw new Error(`ListenBrainz listens returned ${res.status}`);
  }
  const data = await res.json();
  return Array.isArray(data?.payload?.listens) ? data.payload.listens : [];
}

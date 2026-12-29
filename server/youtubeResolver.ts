import dns from 'node:dns/promises';
import net from 'node:net';
import crypto from 'node:crypto';
import type { TrackItem } from '../src/shared/types.js';

const YOUTUBE_ALLOWED_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtu.be',
]);

const VIDEO_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID_REGEX = /^[A-Za-z0-9_-]{10,64}$/;

export interface ResolvedMediaResult {
  tracks: TrackItem[];
  warnings: string[];
  errors: string[];
  requiresApiKeyForPlaylist: boolean;
  playlistDetected: boolean;
}

export function extractYouTubeIdentifiers(rawUrl: string): {
  videoId: string | null;
  playlistId: string | null;
  validUrl: boolean;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { videoId: null, playlistId: null, validUrl: false };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { videoId: null, playlistId: null, validUrl: false };
  }

  const host = parsed.hostname.toLowerCase();
  if (!YOUTUBE_ALLOWED_HOSTS.has(host)) {
    return { videoId: null, playlistId: null, validUrl: false };
  }

  let videoId: string | null = null;
  let playlistId: string | null = null;

  const listParam = parsed.searchParams.get('list');
  if (listParam && PLAYLIST_ID_REGEX.test(listParam)) {
    playlistId = listParam;
  }

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const candidate = parsed.pathname.split('/').filter(Boolean)[0] || '';
    if (VIDEO_ID_REGEX.test(candidate)) {
      videoId = candidate;
    }
  } else if (parsed.pathname === '/watch') {
    const vParam = parsed.searchParams.get('v') || '';
    if (VIDEO_ID_REGEX.test(vParam)) {
      videoId = vParam;
    }
  } else if (
    parsed.pathname.startsWith('/shorts/') ||
    parsed.pathname.startsWith('/embed/') ||
    parsed.pathname.startsWith('/live/')
  ) {
    const candidate = parsed.pathname.split('/').filter(Boolean)[1] || '';
    if (VIDEO_ID_REGEX.test(candidate)) {
      videoId = candidate;
    }
  }

  return { videoId, playlistId, validUrl: Boolean(videoId || playlistId) };
}

function parseIsoDurationToSec(iso: string | undefined): number {
  if (!iso) return 180;
  const match = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return 180;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) && total > 0 ? total : 180;
}

function splitArtistTitle(rawTitle: string, channelName: string): { title: string; artist: string; aliases: string[] } {
  const cleaned = rawTitle
    .replace(/\((official|lyric|lyrics|audio|music|hd|4k|remaster(ed)?|visualizer|mv)[^)]*\)/gi, '')
    .replace(/\[(official|lyric|lyrics|audio|music|hd|4k|remaster(ed)?|visualizer|mv)[^\]]*\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const aliases: string[] = [];
  if (cleaned && cleaned !== rawTitle) {
    aliases.push(rawTitle.trim());
  }

  const dashMatch = cleaned.match(/^(.{2,48}?)\s+[-–—]\s+(.{2,80})$/);
  if (dashMatch) {
    const artist = dashMatch[1].trim();
    const title = dashMatch[2].trim();
    aliases.push(cleaned);
    return { title, artist, aliases: Array.from(new Set(aliases)) };
  }

  const fallbackArtist = channelName.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim() || 'YouTube';
  return { title: cleaned || rawTitle.trim(), artist: fallbackArtist, aliases: Array.from(new Set(aliases)) };
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 8000): Promise<{ ok: boolean; status: number; data: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'NeedleDrop/1.0',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveVideoViaOEmbed(videoId: string): Promise<{ track?: TrackItem; error?: string }> {
  const canonicalUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
  const result = await fetchJsonWithTimeout(oembedUrl);

  if (!result.ok || !result.data || typeof result.data !== 'object') {
    if (result.status === 401 || result.status === 403) {
      return { error: `Video ${videoId} restricts embedding or is private.` };
    }
    if (result.status === 404) {
      return { error: `Video ${videoId} was not found or has been deleted.` };
    }
    return { error: `Could not verify video ${videoId}. It may be unavailable or region-restricted.` };
  }

  const info = result.data as {
    title?: string;
    author_name?: string;
    thumbnail_url?: string;
  };
  const rawTitle = String(info.title || '').trim();
  if (!rawTitle) {
    return { error: `Video ${videoId} returned incomplete metadata.` };
  }

  const { title, artist, aliases } = splitArtistTitle(rawTitle, String(info.author_name || ''));
  return {
    track: {
      id: `yt-${videoId}`,
      title,
      artist,
      aliases,
      sourceType: 'youtube',
      youtubeId: videoId,
      durationSec: 210, // Updated live by YouTube IFrame API when loaded
      thumbnailUrl:
        typeof info.thumbnail_url === 'string' && info.thumbnail_url.startsWith('https://')
          ? info.thumbnail_url
          : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    },
  };
}

async function resolveVideoViaDataApi(videoId: string, apiKey: string): Promise<{ track?: TrackItem; error?: string }> {
  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(apiKey)}`;
  const result = await fetchJsonWithTimeout(url);
  if (!result.ok || !result.data || typeof result.data !== 'object') {
    return resolveVideoViaOEmbed(videoId);
  }
  const items = (result.data as { items?: Array<Record<string, unknown>> }).items || [];
  if (items.length === 0) {
    return { error: `Video ${videoId} is unavailable, private, or deleted.` };
  }
  const item = items[0];
  const status = (item.status as Record<string, unknown>) || {};
  if (status.embeddable === false) {
    return { error: `Video ${videoId} cannot be embedded by its owner.` };
  }
  const snippet = (item.snippet as Record<string, unknown>) || {};
  const contentDetails = (item.contentDetails as Record<string, unknown>) || {};
  const rawTitle = String(snippet.title || '').trim();
  const channelTitle = String(snippet.channelTitle || '').trim();
  const thumbs = (snippet.thumbnails as Record<string, { url?: string }>) || {};
  const thumbUrl = thumbs.high?.url || thumbs.medium?.url || thumbs.default?.url;
  const { title, artist, aliases } = splitArtistTitle(rawTitle, channelTitle);

  return {
    track: {
      id: `yt-${videoId}`,
      title,
      artist,
      aliases,
      sourceType: 'youtube',
      youtubeId: videoId,
      durationSec: parseIsoDurationToSec(String(contentDetails.duration || '')),
      thumbnailUrl: thumbUrl && thumbUrl.startsWith('https://') ? thumbUrl : undefined,
    },
  };
}

async function resolvePlaylistViaDataApi(
  playlistId: string,
  apiKey: string
): Promise<{ tracks: TrackItem[]; warnings: string[]; errors: string[] }> {
  const tracks: TrackItem[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const videoIds: string[] = [];

  let pageToken = '';
  for (let page = 0; page < 2; page++) {
    const tokenPart = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
    const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,status&maxResults=50&playlistId=${encodeURIComponent(playlistId)}${tokenPart}&key=${encodeURIComponent(apiKey)}`;
    const result = await fetchJsonWithTimeout(url);

    if (!result.ok || !result.data || typeof result.data !== 'object') {
      if (result.status === 404) {
        errors.push('Playlist not found or set to private.');
      } else if (result.status === 403) {
        errors.push('YouTube API denied access to this playlist (check quota or privacy settings).');
      } else {
        errors.push('Could not retrieve playlist items from YouTube.');
      }
      return { tracks, warnings, errors };
    }

    const body = result.data as {
      items?: Array<{
        snippet?: { resourceId?: { videoId?: string }; title?: string };
        status?: { privacyStatus?: string };
      }>;
      nextPageToken?: string;
    };

    for (const item of body.items || []) {
      const vid = item.snippet?.resourceId?.videoId;
      const privacy = item.status?.privacyStatus;
      if (!vid || !VIDEO_ID_REGEX.test(vid)) continue;
      if (privacy === 'private') {
        warnings.push(`Skipped private video in playlist (${vid}).`);
        continue;
      }
      videoIds.push(vid);
    }

    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }

  // Batch fetch full video details (max 50 per request) to check embeddability & durations
  for (let i = 0; i < videoIds.length; i += 50) {
    const chunk = videoIds.slice(i, i + 50);
    const detailsUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status&id=${chunk.map(encodeURIComponent).join(',')}&key=${encodeURIComponent(apiKey)}`;
    const result = await fetchJsonWithTimeout(detailsUrl);
    if (!result.ok || !result.data || typeof result.data !== 'object') {
      continue;
    }
    const items = (result.data as { items?: Array<Record<string, unknown>> }).items || [];
    for (const item of items) {
      const id = String(item.id || '');
      if (!VIDEO_ID_REGEX.test(id)) continue;
      const status = (item.status as Record<string, unknown>) || {};
      const snippet = (item.snippet as Record<string, unknown>) || {};
      const contentDetails = (item.contentDetails as Record<string, unknown>) || {};
      const rawTitle = String(snippet.title || '').trim();
      if (status.embeddable === false) {
        warnings.push(`Skipped non-embeddable video: ${rawTitle || id}.`);
        continue;
      }
      if (status.privacyStatus === 'private') {
        warnings.push(`Skipped private video: ${rawTitle || id}.`);
        continue;
      }
      const restriction = contentDetails.regionRestriction as { blocked?: string[] } | undefined;
      if (restriction?.blocked && restriction.blocked.length > 0) {
        warnings.push(`Note: "${rawTitle || id}" has region restrictions in some countries.`);
      }
      const channelTitle = String(snippet.channelTitle || '').trim();
      const thumbs = (snippet.thumbnails as Record<string, { url?: string }>) || {};
      const thumbUrl = thumbs.high?.url || thumbs.medium?.url || thumbs.default?.url;
      const { title, artist, aliases } = splitArtistTitle(rawTitle, channelTitle);
      tracks.push({
        id: `yt-${id}`,
        title,
        artist,
        aliases,
        sourceType: 'youtube',
        youtubeId: id,
        durationSec: parseIsoDurationToSec(String(contentDetails.duration || '')),
        thumbnailUrl: thumbUrl && thumbUrl.startsWith('https://') ? thumbUrl : undefined,
      });
    }
  }

  return { tracks, warnings, errors };
}

export async function resolveYouTubeInput(rawInput: string): Promise<ResolvedMediaResult> {
  const lines = rawInput
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 40);

  if (lines.length === 0) {
    return {
      tracks: [],
      warnings: [],
      errors: ['Paste at least one valid YouTube video or playlist link.'],
      requiresApiKeyForPlaylist: false,
      playlistDetected: false,
    };
  }

  const apiKey = (process.env.YOUTUBE_API_KEY || '').trim();
  const tracks: TrackItem[] = [];
  const seenIds = new Set<string>();
  const warnings: string[] = [];
  const errors: string[] = [];
  let requiresApiKeyForPlaylist = false;
  let playlistDetected = false;

  for (const line of lines) {
    const parsed = extractYouTubeIdentifiers(line);
    if (!parsed.validUrl) {
      errors.push(`Unrecognized YouTube URL: "${line.slice(0, 64)}"`);
      continue;
    }

    if (parsed.playlistId) {
      playlistDetected = true;
      if (apiKey) {
        const res = await resolvePlaylistViaDataApi(parsed.playlistId, apiKey);
        for (const t of res.tracks) {
          if (!seenIds.has(t.id)) {
            seenIds.add(t.id);
            tracks.push(t);
          }
        }
        warnings.push(...res.warnings);
        errors.push(...res.errors);
        continue;
      } else {
        requiresApiKeyForPlaylist = true;
        warnings.push(
          'Full YouTube playlist expansion requires a YOUTUBE_API_KEY in server secrets. You can paste multiple individual YouTube video links (one per line) or add licensed audio files right away.'
        );
        // If the link also contains a single video ID (`watch?v=...&list=...`), resolve that video!
        if (!parsed.videoId) {
          continue;
        }
      }
    }

    if (parsed.videoId) {
      const idKey = `yt-${parsed.videoId}`;
      if (seenIds.has(idKey)) continue;
      const res = apiKey
        ? await resolveVideoViaDataApi(parsed.videoId, apiKey)
        : await resolveVideoViaOEmbed(parsed.videoId);
      if (res.track) {
        seenIds.add(idKey);
        tracks.push(res.track);
      } else if (res.error) {
        errors.push(res.error);
      }
    }
  }

  return {
    tracks,
    warnings: Array.from(new Set(warnings)),
    errors: Array.from(new Set(errors)),
    requiresApiKeyForPlaylist,
    playlistDetected,
  };
}

/** Reject loopback, link-local, private RFC1918, and IPv6 internal addresses to prevent SSRF. */
function isPrivateIpAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    if (normalized === '::1' || normalized === '::') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
    if (normalized.startsWith('fe80:')) return true;
    if (normalized.startsWith('::ffff:')) {
      return isPrivateIpAddress(normalized.slice(7));
    }
  }
  return false;
}

export async function validateSafeAudioUrl(rawUrl: string): Promise<{ ok: boolean; normalizedUrl?: string; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Enter a valid http:// or https:// audio URL.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Only http:// and https:// audio URLs are permitted.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, error: 'Local or internal audio URLs are not permitted.' };
  }

  if (net.isIP(host)) {
    if (isPrivateIpAddress(host)) {
      return { ok: false, error: 'Private network addresses are not permitted.' };
    }
  } else {
    try {
      const addresses = await dns.lookup(host, { all: true });
      if (addresses.length === 0 || addresses.some((a) => isPrivateIpAddress(a.address))) {
        return { ok: false, error: 'This hostname resolves to a restricted network address.' };
      }
    } catch {
      return { ok: false, error: 'Could not verify hostname for this audio URL.' };
    }
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

export function createTrackId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
}

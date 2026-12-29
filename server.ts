import dotenv from 'dotenv';
dotenv.config();

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { GameManager } from './server/gameManager.js';
import {
  createTrackId,
  resolveYouTubeInput,
  validateSafeAudioUrl,
} from './server/youtubeResolver.js';
import type { RoomSnapshot, TrackItem } from './src/shared/types.js';

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));

// Track WebSocket connections per room
interface SocketSession {
  ws: WebSocket;
  roomCode: string;
  playerId: string;
  token: string;
}

const roomSockets = new Map<string, Set<SocketSession>>();
const socketToSession = new Map<WebSocket, SocketSession>();

function broadcastRoomSnapshot(roomCode: string, snapshot: RoomSnapshot) {
  const sessions = roomSockets.get(roomCode);
  if (!sessions || sessions.size === 0) return;
  const payload = JSON.stringify({ type: 'room:state', state: snapshot });
  for (const s of sessions) {
    if (s.ws.readyState === WebSocket.OPEN) {
      s.ws.send(payload);
    }
  }
}

const gameManager = new GameManager(broadcastRoomSnapshot);

// --- REST API Routes ---

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    youtubeApiConfigured: Boolean((process.env.YOUTUBE_API_KEY || '').trim()),
  });
});

app.post('/api/rooms', (req, res) => {
  const { playerName, avatarId } = req.body || {};
  const { room, player } = gameManager.createRoom(String(playerName || 'Host'), avatarId);
  res.status(201).json({
    code: room.code,
    playerId: player.id,
    token: player.token,
    state: gameManager.buildSnapshot(room),
  });
});

app.get('/api/rooms/:code', (req, res) => {
  const room = gameManager.getRoom(req.params.code);
  if (!room) {
    res.status(404).json({ error: 'Room not found.' });
    return;
  }
  const activeCount = Array.from(room.players.values()).filter((p) => !p.isSpectator).length;
  res.json({
    code: room.code,
    phase: room.phase,
    playerCount: activeCount,
    maxPlayers: room.settings.maxPlayers,
    allowLateJoin: room.settings.allowLateJoin,
    allowSpectators: room.settings.allowSpectators,
    answerMode: room.settings.answerMode,
    songSourceType: room.settings.songSourceType,
  });
});

app.post('/api/rooms/:code/join', (req, res) => {
  const { playerName, avatarId, spectate } = req.body || {};
  const result = gameManager.joinRoom(
    req.params.code,
    String(playerName || 'Player'),
    avatarId,
    Boolean(spectate)
  );
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({
    code: result.room.code,
    playerId: result.player.id,
    token: result.player.token,
    state: gameManager.buildSnapshot(result.room),
  });
});

app.post('/api/resolve-youtube', async (req, res) => {
  const urlInput = String(req.body?.url || '').trim();
  if (!urlInput) {
    res.status(400).json({ error: 'Enter a YouTube video or playlist link.' });
    return;
  }
  if (urlInput.length > 4000) {
    res.status(400).json({ error: 'Input is too long. Limit to 40 links at a time.' });
    return;
  }
  const result = await resolveYouTubeInput(urlInput);
  res.json(result);
});

app.post('/api/validate-audio-url', async (req, res) => {
  const audioUrl = String(req.body?.url || '').trim();
  const title = String(req.body?.title || '').trim();
  const artist = String(req.body?.artist || 'Licensed Audio').trim();
  const aliases = Array.isArray(req.body?.aliases)
    ? req.body.aliases.map((a: unknown) => String(a || '').trim()).filter(Boolean)
    : [];
  const durationSec = Math.max(15, Math.min(3600, Math.round(Number(req.body?.durationSec) || 180)));

  if (!title) {
    res.status(400).json({ error: 'Enter a song title for this audio URL.' });
    return;
  }

  const check = await validateSafeAudioUrl(audioUrl);
  if (!check.ok || !check.normalizedUrl) {
    res.status(400).json({ error: check.error || 'Invalid audio URL.' });
    return;
  }

  const track: TrackItem = {
    id: createTrackId('aud'),
    title: title.slice(0, 120),
    artist: artist.slice(0, 80),
    aliases: aliases.slice(0, 12),
    sourceType: 'audio',
    audioUrl: check.normalizedUrl,
    durationSec,
  };
  res.json({ ok: true, track });
});

// Host uploads a licensed local audio file (raw binary body, max 12 MB) scoped strictly to the room
const ALLOWED_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/ogg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
  'audio/webm',
]);

app.post(
  '/api/rooms/:code/upload-audio',
  express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '12mb' }),
  (req, res) => {
    const code = String(req.params.code || '').toUpperCase();
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const playerId = String(req.headers['x-player-id'] || '').trim();

    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: 'Audio file body is missing or empty.' });
      return;
    }

    const rawMime = String(req.headers['content-type'] || 'audio/mpeg').split(';')[0].trim().toLowerCase();
    const contentType = ALLOWED_AUDIO_MIMES.has(rawMime) ? rawMime : 'audio/mpeg';

    const title = decodeURIComponent(String(req.headers['x-track-title'] || 'Untitled Track')).trim().slice(0, 120);
    const artist = decodeURIComponent(String(req.headers['x-track-artist'] || 'Uploaded Audio')).trim().slice(0, 80);
    const rawAliases = decodeURIComponent(String(req.headers['x-track-aliases'] || '')).trim();
    const aliases = rawAliases
      ? rawAliases
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 12)
      : [];
    const durationSec = Math.max(15, Math.min(3600, Math.round(Number(req.headers['x-track-duration']) || 180)));

    const trackId = createTrackId('upl');
    const track: TrackItem = {
      id: trackId,
      title: title || 'Untitled Track',
      artist: artist || 'Uploaded Audio',
      aliases,
      sourceType: 'audio',
      audioUrl: `internal://${trackId}`,
      durationSec,
    };

    const result = gameManager.addUploadedTrack(code, playerId, token, track, {
      trackId,
      buffer: req.body,
      contentType,
      fileName: track.title,
    });

    if (!result.ok) {
      res.status(403).json({ error: result.error });
      return;
    }
    res.status(201).json({ ok: true, track });
  }
);

// Opaque round audio stream endpoint: hides real track filename / URL from clients while playing!
app.get('/api/rooms/:code/round-audio/:roundNumber', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const roundNumber = Number(req.params.roundNumber);
  const found = gameManager.getRoundAudioTrack(code, roundNumber);
  if (!found || found.track.sourceType !== 'audio') {
    res.status(404).end();
    return;
  }

  const { track } = found;

  // Uploaded in-memory room asset with byte-range support for synchronized segment seeking
  const uploaded = gameManager.getUploadedAsset(code, track.id);
  if (uploaded) {
    const total = uploaded.buffer.length;
    const range = req.headers.range;
    res.setHeader('Content-Type', uploaded.contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store');

    if (range) {
      const match = range.match(/bytes=(\d*)-(\d*)/);
      if (match) {
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
        if (start >= 0 && start <= end && start < total) {
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
          res.setHeader('Content-Length', String(end - start + 1));
          res.end(uploaded.buffer.subarray(start, end + 1));
          return;
        }
      }
    }

    res.setHeader('Content-Length', String(total));
    res.end(uploaded.buffer);
    return;
  }

  // External licensed audio URL proxy with SSRF verification (including redirect hops)
  if (track.audioUrl && /^https?:\/\//i.test(track.audioUrl)) {
    try {
      const headers: Record<string, string> = {};
      if (req.headers.range) headers.Range = String(req.headers.range);

      let targetUrl = track.audioUrl;
      let upstream: Response | null = null;
      for (let hop = 0; hop < 3; hop++) {
        const check = await validateSafeAudioUrl(targetUrl);
        if (!check.ok || !check.normalizedUrl) {
          res.status(403).json({ error: 'Audio source blocked.' });
          return;
        }
        const attempt = await fetch(check.normalizedUrl, { headers, redirect: 'manual' });
        if (attempt.status >= 300 && attempt.status < 400) {
          const location = attempt.headers.get('location');
          if (!location) {
            res.status(502).end();
            return;
          }
          targetUrl = new URL(location, check.normalizedUrl).toString();
          continue;
        }
        upstream = attempt;
        break;
      }

      if (!upstream || (!upstream.ok && upstream.status !== 206)) {
        res.status(502).end();
        return;
      }
      const ctype = upstream.headers.get('content-type') || 'audio/mpeg';
      if (!ctype.startsWith('audio/') && !ctype.includes('octet-stream')) {
        res.status(415).end();
        return;
      }
      res.status(upstream.status);
      res.setHeader('Content-Type', ctype);
      res.setHeader('Cache-Control', 'no-store');
      const acceptRanges = upstream.headers.get('accept-ranges');
      if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);

      const reader = upstream.body?.getReader();
      if (!reader) {
        res.end();
        return;
      }
      req.on('close', () => {
        reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
    } catch {
      res.status(502).end();
    }
    return;
  }

  res.status(404).end();
});

// --- HTTP + WebSocket Server ---

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function detachSocket(ws: WebSocket) {
  const session = socketToSession.get(ws);
  if (!session) return;
  socketToSession.delete(ws);
  const set = roomSockets.get(session.roomCode);
  if (set) {
    set.delete(session);
    if (set.size === 0) roomSockets.delete(session.roomCode);
  }
  gameManager.setPlayerConnected(session.roomCode, session.playerId, false);
}

function sendJson(ws: WebSocket, data: unknown) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }

    const type = String(msg.type || '');

    if (type === 'ping') {
      sendJson(ws, { type: 'pong', serverNow: Date.now() });
      return;
    }

    if (type === 'room:subscribe') {
      const code = String(msg.code || '').toUpperCase();
      const playerId = String(msg.playerId || '');
      const token = String(msg.token || '');
      const auth = gameManager.authenticatePlayer(code, playerId, token);
      if (!auth) {
        sendJson(ws, { type: 'error', message: 'Your lobby session expired. Please rejoin.' });
        return;
      }

      // Detach any prior binding on this socket
      const prior = socketToSession.get(ws);
      if (prior) {
        const prevSet = roomSockets.get(prior.roomCode);
        prevSet?.delete(prior);
      }

      const session: SocketSession = { ws, roomCode: auth.room.code, playerId, token };
      socketToSession.set(ws, session);
      if (!roomSockets.has(auth.room.code)) {
        roomSockets.set(auth.room.code, new Set());
      }
      roomSockets.get(auth.room.code)!.add(session);

      gameManager.setPlayerConnected(auth.room.code, playerId, true);
      sendJson(ws, { type: 'room:state', state: gameManager.buildSnapshot(auth.room) });
      return;
    }

    const session = socketToSession.get(ws);
    if (!session) {
      sendJson(ws, { type: 'error', message: 'Not connected to a lobby.' });
      return;
    }

    const { roomCode, playerId, token } = session;

    switch (type) {
      case 'room:leave': {
        gameManager.leaveRoom(roomCode, playerId, token);
        const set = roomSockets.get(roomCode);
        set?.delete(session);
        socketToSession.delete(ws);
        sendJson(ws, { type: 'room:left' });
        break;
      }
      case 'player:update': {
        gameManager.updatePlayerProfile(roomCode, playerId, token, {
          name: typeof msg.name === 'string' ? msg.name : undefined,
          avatarId: typeof msg.avatarId === 'string' ? msg.avatarId : undefined,
          isSpectator: typeof msg.isSpectator === 'boolean' ? msg.isSpectator : undefined,
        });
        break;
      }
      case 'settings:update': {
        const result = gameManager.updateSettings(
          roomCode,
          playerId,
          token,
          (msg.settings as Record<string, unknown>) || {}
        );
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'tracks:set': {
        const result = gameManager.setTracks(
          roomCode,
          playerId,
          token,
          Array.isArray(msg.tracks) ? (msg.tracks as TrackItem[]) : [],
          msg.mode === 'append' ? 'append' : 'replace'
        );
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'tracks:remove': {
        const result = gameManager.removeTrack(roomCode, playerId, token, String(msg.trackId || ''));
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'tracks:update': {
        const result = gameManager.updateTrackAliases(
          roomCode,
          playerId,
          token,
          String(msg.trackId || ''),
          String(msg.title || ''),
          String(msg.artist || ''),
          Array.isArray(msg.aliases) ? (msg.aliases as string[]) : []
        );
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'tracks:load-pack': {
        gameManager.loadBuiltinPack(roomCode, playerId, token);
        break;
      }
      case 'game:start': {
        const result = gameManager.startGame(roomCode, playerId, token);
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'round:guess': {
        const feedback = gameManager.submitGuess(roomCode, playerId, token, {
          text: typeof msg.text === 'string' ? msg.text : undefined,
          choiceId: typeof msg.choiceId === 'string' ? msg.choiceId : undefined,
        });
        sendJson(ws, { type: 'guess:feedback', feedback });
        break;
      }
      case 'round:next-segment': {
        const result = gameManager.nextSegment(roomCode, playerId, token);
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'round:toggle-pause': {
        const result = gameManager.togglePause(roomCode, playerId, token);
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'round:reveal': {
        const result = gameManager.forceEndRound(roomCode, playerId, token);
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'round:next': {
        const result = gameManager.nextRound(roomCode, playerId, token);
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'game:end': {
        const result = gameManager.endGameNow(roomCode, playerId, token);
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'game:reset': {
        const result = gameManager.resetToLobby(roomCode, playerId, token);
        if (!result.ok && result.error) sendJson(ws, { type: 'error', message: result.error });
        break;
      }
      case 'playback:error': {
        gameManager.reportPlaybackError(roomCode, playerId, token, String(msg.message || ''));
        break;
      }
      case 'playback:duration': {
        gameManager.updateTrackDurationFromClient(roomCode, playerId, token, Number(msg.durationSec));
        break;
      }
    }
  });

  ws.on('close', () => detachSocket(ws));
  ws.on('error', () => detachSocket(ws));
});

// --- Vite dev middleware / Static production serving ---

async function boot() {
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/ws') {
        next();
        return;
      }
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  if (!process.env.VERCEL) {
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`SongGuess server listening on http://localhost:${PORT}`);
    });
  }
}

if (!process.env.VERCEL) {
  boot().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

export default app;

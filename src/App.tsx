/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { LogOut } from 'lucide-react';
import type {
  AvatarId,
  RoomSettings,
  RoomSnapshot,
  SubmitFeedback,
  TrackItem,
} from './shared/types';
import { LandingView } from './components/LandingView';
import { LobbyView } from './components/LobbyView';
import { GameplayView } from './components/GameplayView';
import { GameOverView } from './components/GameOverView';
import { synthEngine } from './lib/synthEngine';

interface SessionAuth {
  code: string;
  playerId: string;
  token: string;
}

const PREF_NAME_KEY = 'needledrop_pref_name';
const PREF_AVATAR_KEY = 'needledrop_pref_avatar';

export default function App() {
  const [session, setSession] = useState<SessionAuth | null>(null);
  const [room, setRoom] = useState<RoomSnapshot | null>(null);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [busy, setBusy] = useState(false);
  const [entryError, setEntryError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ id: number; text: string; kind: 'info' | 'warning' | 'error' } | null>(null);
  const [feedback, setFeedback] = useState<SubmitFeedback | null>(null);
  const [youtubeApiConfigured, setYoutubeApiConfigured] = useState(false);
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [initialRoomCode, setInitialRoomCode] = useState('');

  const [prefName, setPrefName] = useState(() => {
    try {
      return localStorage.getItem(PREF_NAME_KEY) || '';
    } catch {
      return '';
    }
  });
  const [prefAvatar, setPrefAvatar] = useState<AvatarId>(() => {
    try {
      return (localStorage.getItem(PREF_AVATAR_KEY) as AvatarId) || 'vinyl_owl';
    } catch {
      return 'vinyl_owl';
    }
  });

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(0);
  const lastNoticeIdRef = useRef(0);
  const prevPhaseRef = useRef<string | null>(null);
  const prevSegmentRef = useRef<number | null>(null);

  const showToast = useCallback((text: string, kind: 'info' | 'warning' | 'error' = 'info') => {
    const id = ++toastSeqRef.current;
    setToast({ id, text, kind });
    window.setTimeout(() => {
      setToast((curr) => (curr?.id === id ? null : curr));
    }, 3600);
  }, []);

  // Read `?room=CODE` invite link + check server health
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const codeParam = params.get('room');
    if (codeParam) {
      setInitialRoomCode(codeParam.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6));
    }

    fetch('/api/health')
      .then((r) => r.json())
      .then((data) => {
        if (typeof data?.youtubeApiConfigured === 'boolean') {
          setYoutubeApiConfigured(data.youtubeApiConfigured);
        }
      })
      .catch(() => {});
  }, []);

  // Keep WebSocket connected and subscribed whenever session is active
  useEffect(() => {
    if (!session) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      return;
    }

    let closedByEffect = false;

    const connect = () => {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'room:subscribe',
            code: session.code,
            playerId: session.playerId,
            token: session.token,
          })
        );
      };

      ws.onmessage = (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }

        if (msg.type === 'room:state' && msg.state) {
          const next = msg.state as RoomSnapshot;
          if (typeof next.serverNow === 'number') {
            setServerOffsetMs(next.serverNow - Date.now());
          }
          setRoom(next);
          if (next.lastNotice && next.lastNotice.text && next.lastNotice.id !== lastNoticeIdRef.current) {
            lastNoticeIdRef.current = next.lastNotice.id;
            showToast(next.lastNotice.text, next.lastNotice.kind);
          }
          return;
        }

        if (msg.type === 'guess:feedback' && msg.feedback) {
          const fb = msg.feedback as SubmitFeedback;
          setFeedback(fb);
          if (fb.accepted) {
            synthEngine.playSfx(fb.correct ? 'correct' : 'wrong');
          }
          return;
        }

        if (msg.type === 'error' && typeof msg.message === 'string') {
          showToast(msg.message, 'error');
          if (msg.message.toLowerCase().includes('session expired')) {
            setSession(null);
            setRoom(null);
          }
          return;
        }

        if (msg.type === 'room:left') {
          setSession(null);
          setRoom(null);
          setFeedback(null);
        }
      };

      ws.onclose = () => {
        if (!closedByEffect) {
          reconnectTimerRef.current = window.setTimeout(connect, 1500);
        }
      };
    };

    connect();

    return () => {
      closedByEffect = true;
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [session, showToast]);

  // Subtle SFX on round transitions and new segments
  useEffect(() => {
    if (!room) return;
    if (room.phase === 'GAME_OVER' && prevPhaseRef.current !== 'GAME_OVER') {
      synthEngine.playSfx('win');
    }
    if (room.phase === 'PLAYING' && room.round) {
      if (prevPhaseRef.current !== 'PLAYING' || prevSegmentRef.current !== room.round.segmentIndex) {
        if (room.round.segmentIndex > 0) {
          synthEngine.playSfx('segment');
        }
        setFeedback((curr) => (curr?.correct && curr.locked ? curr : null));
      }
      prevSegmentRef.current = room.round.segmentIndex;
    } else if (room.phase !== 'PLAYING') {
      prevSegmentRef.current = null;
      setFeedback(null);
    }
    prevPhaseRef.current = room.phase;
  }, [room]);

  const sendWs = useCallback((payload: Record<string, unknown>) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
    }
  }, []);

  const persistPrefs = (name: string, avatarId: AvatarId) => {
    setPrefName(name);
    setPrefAvatar(avatarId);
    try {
      localStorage.setItem(PREF_NAME_KEY, name);
      localStorage.setItem(PREF_AVATAR_KEY, avatarId);
    } catch {
      // ignore storage quota errors
    }
  };

  const handleCreateRoom = async (name: string, avatarId: AvatarId) => {
    setEntryError(null);
    setBusy(true);
    lastNoticeIdRef.current = 0;
    persistPrefs(name, avatarId);
    await synthEngine.unlock();
    setAudioUnlocked(synthEngine.isUnlocked());

    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerName: name, avatarId }),
      });
      const data = await res.json();
      if (!res.ok) {
        setEntryError(data.error || 'Could not create lobby.');
        return;
      }
      setSession({ code: data.code, playerId: data.playerId, token: data.token });
      setRoom(data.state);
      const url = new URL(window.location.href);
      url.searchParams.set('room', data.code);
      window.history.replaceState({}, '', url.toString());
    } catch {
      setEntryError('Network error while creating lobby.');
    } finally {
      setBusy(false);
    }
  };

  const handleJoinRoom = async (code: string, name: string, avatarId: AvatarId, spectate: boolean) => {
    setEntryError(null);
    setBusy(true);
    lastNoticeIdRef.current = 0;
    persistPrefs(name, avatarId);
    await synthEngine.unlock();
    setAudioUnlocked(synthEngine.isUnlocked());

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(code)}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerName: name, avatarId, spectate }),
      });
      const data = await res.json();
      if (!res.ok) {
        setEntryError(data.error || 'Could not join lobby.');
        return;
      }
      setSession({ code: data.code, playerId: data.playerId, token: data.token });
      setRoom(data.state);
      const url = new URL(window.location.href);
      url.searchParams.set('room', data.code);
      window.history.replaceState({}, '', url.toString());
    } catch {
      setEntryError('Network error while joining lobby.');
    } finally {
      setBusy(false);
    }
  };

  const handleLeaveRoom = () => {
    synthEngine.stop();
    lastNoticeIdRef.current = 0;
    sendWs({ type: 'room:leave' });
    setSession(null);
    setRoom(null);
    setFeedback(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('room');
    window.history.replaceState({}, '', url.toString());
  };

  const isHost = Boolean(room && session && room.hostId === session.playerId);

  return (
    <div className="min-h-screen bg-[#090B12] text-[#F5F7FA] flex flex-col">
      {/* Clean Three-Zone Top Bar */}
      <header className="border-b border-white/[0.08] bg-[#090B12]/90 backdrop-blur-md sticky top-0 z-30">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-8">
          <button
            type="button"
            onClick={() => {
              if (!room) {
                setEntryError(null);
              }
            }}
            className="font-display text-xl font-extrabold tracking-tight text-[#F5F7FA] whitespace-nowrap shrink-0 cursor-pointer"
          >
            Song<span className="text-[#A3E635]">Guess</span>
          </button>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-[#94A3B8]">
            {room ? (
              <>
                <span className="whitespace-nowrap shrink-0 text-[#F5F7FA]">Room {room.code}</span>
                <span className="whitespace-nowrap shrink-0">
                  {room.phase === 'LOBBY'
                    ? 'Lobby Setup'
                    : room.phase === 'GAME_OVER'
                      ? 'Final Results'
                      : `Round ${room.round?.number ?? 1}`}
                </span>
                <span className="whitespace-nowrap shrink-0 tabular-nums">
                  {room.players.length} Players
                </span>
              </>
            ) : (
              <>
                <span className="whitespace-nowrap shrink-0">4-Segment Reveals</span>
                <span className="whitespace-nowrap shrink-0">YouTube & Audio</span>
                <span className="whitespace-nowrap shrink-0">Live Leaderboard</span>
              </>
            )}
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            {room ? (
              <button
                type="button"
                onClick={handleLeaveRoom}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#191E2F] border border-white/10 text-xs font-semibold text-[#F5F7FA] hover:bg-[#232A40] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <LogOut className="w-3.5 h-3.5" />
                Leave Lobby
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  const input = document.getElementById('player-name');
                  input?.focus();
                }}
                className="px-4 py-2 rounded-lg bg-[#A3E635] text-[#090B12] text-xs font-bold hover:bg-[#bef264] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Play Now
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content View */}
      <div className="flex-1">
        {!room || !session ? (
          <LandingView
            initialRoomCode={initialRoomCode}
            defaultName={prefName}
            defaultAvatar={prefAvatar}
            busy={busy}
            error={entryError}
            onCreateRoom={handleCreateRoom}
            onJoinRoom={handleJoinRoom}
          />
        ) : room.phase === 'LOBBY' ? (
          <LobbyView
            room={room}
            currentPlayerId={session.playerId}
            sessionToken={session.token}
            isHost={isHost}
            youtubeApiConfigured={youtubeApiConfigured}
            onUpdateSettings={(patch: Partial<RoomSettings>) => sendWs({ type: 'settings:update', settings: patch })}
            onSetTracks={(tracks: TrackItem[], mode: 'replace' | 'append') =>
              sendWs({ type: 'tracks:set', tracks, mode })
            }
            onRemoveTrack={(trackId: string) => sendWs({ type: 'tracks:remove', trackId })}
            onUpdateTrack={(trackId: string, title: string, artist: string, aliases: string[]) =>
              sendWs({ type: 'tracks:update', trackId, title, artist, aliases })
            }
            onUpdateProfile={(patch) => {
              if (patch.name || patch.avatarId) {
                persistPrefs(patch.name || prefName, patch.avatarId || prefAvatar);
              }
              sendWs({ type: 'player:update', ...patch });
            }}
            onStartGame={async () => {
              await synthEngine.unlock();
              setAudioUnlocked(synthEngine.isUnlocked());
              sendWs({ type: 'game:start' });
            }}
            onNotify={(msg) => showToast(msg, 'info')}
          />
        ) : room.phase === 'PLAYING' || room.phase === 'ROUND_REVEAL' ? (
          <GameplayView
            room={room}
            currentPlayerId={session.playerId}
            isHost={isHost}
            serverOffsetMs={serverOffsetMs}
            feedback={feedback}
            audioUnlocked={audioUnlocked}
            onUnlockAudio={() => setAudioUnlocked(true)}
            onSubmitGuess={(payload) => sendWs({ type: 'round:guess', ...payload })}
            onNextSegment={() => sendWs({ type: 'round:next-segment' })}
            onTogglePause={() => sendWs({ type: 'round:toggle-pause' })}
            onRevealRound={() => sendWs({ type: 'round:reveal' })}
            onNextRound={() => sendWs({ type: 'round:next' })}
            onEndGame={() => sendWs({ type: 'game:end' })}
            onReportPlaybackError={(message) => sendWs({ type: 'playback:error', message })}
            onReportDuration={(durationSec) => sendWs({ type: 'playback:duration', durationSec })}
          />
        ) : (
          <GameOverView
            room={room}
            currentPlayerId={session.playerId}
            isHost={isHost}
            onPlayAgain={() => sendWs({ type: 'game:start' })}
            onBackToLobby={() => sendWs({ type: 'game:reset' })}
          />
        )}
      </div>

      {/* Transient Toast Notifications */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 max-w-sm rounded-xl border px-4 py-3 text-xs font-medium shadow-xl animate-soft-pop ${
            toast.kind === 'error'
              ? 'bg-[#2a1218] border-[#FF4D6D]/50 text-[#fecdd3]'
              : toast.kind === 'warning'
                ? 'bg-[#261f10] border-[#FBBF24]/50 text-[#fde68a]'
                : 'bg-[#121622] border-white/15 text-[#F5F7FA]'
          }`}
        >
          {toast.text}
        </div>
      )}

      {/* Minimal Footer */}
      <footer className="border-t border-white/[0.06] py-5 px-4 sm:px-6 lg:px-8 text-center text-xs text-[#64748B]">
        SongGuess · Synchronized Multiplayer Music Guessing Game
      </footer>
    </div>
  );
}

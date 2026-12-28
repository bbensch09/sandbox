'use client';

import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { Play, Pause, Trash2, Clock, AlertCircle, Loader2, Zap, Sparkles, RotateCcw, Mic2, Mail, AlertTriangle, FileText, ListStart, ListEnd, ListX } from 'lucide-react';
import { usePlayer, Episode } from './PlayerContext';

const ELEVENLABS_COST_PER_CHAR = 0.00025; // $0.25 per 1000 chars
const OPENAI_COST_PER_CHAR = 0.00004;     // $0.04 per 1000 chars
const INWORLD_COST_PER_CHAR = 0.000025;   // $0.025 per 1000 chars (TTS-2)

const IN_PROGRESS = new Set(['pending', 'extracting', 'processing']);
const TEN_MIN_MS = 10 * 60 * 1000;
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10; // finger drift allowed before it counts as a scroll

function formatCost(chars: number, perChar: number): string {
  const cost = chars * perChar;
  return cost < 0.01 ? '<$0.01' : `$${cost.toFixed(2)}`;
}

function formatDuration(seconds?: number): string {
  if (!seconds) return '';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function StatusBadge({ status }: { status: string }) {
  if (status === 'ready' || status === 'awaiting_confirmation') return null;
  if (status === 'needs_review') {
    return (
      <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full font-medium text-amber-400 bg-amber-400/10">
        <AlertTriangle size={12} />
        Needs review
      </span>
    );
  }
  const map: Record<string, { label: string; color: string; icon: React.ReactNode }> = {
    pending: {
      label: 'Queued',
      color: 'text-yellow-400 bg-yellow-400/10',
      icon: <Clock size={12} />,
    },
    extracting: {
      label: 'Extracting…',
      color: 'text-sky-400 bg-sky-400/10',
      icon: <Loader2 size={12} className="animate-spin" />,
    },
    processing: {
      label: 'Generating…',
      color: 'text-blue-400 bg-blue-400/10',
      icon: <Loader2 size={12} className="animate-spin" />,
    },
    failed: {
      label: 'Failed',
      color: 'text-red-400 bg-red-400/10',
      icon: <AlertCircle size={12} />,
    },
  };
  const info = map[status] ?? map.pending;
  return (
    <span className={`inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full font-medium ${info.color}`}>
      {info.icon}
      {info.label}
    </span>
  );
}

interface Props {
  episode: Episode;
  onDelete: (id: string) => void;
  canEdit: boolean;
}

export default function EpisodeCard({ episode, onDelete, canEdit }: Props) {
  const {
    play, togglePlay, episode: current, isPlaying, queue, playNext, addToQueue, removeFromQueue,
    resumePosition, currentTime, duration: activeDuration,
  } = usePlayer();
  const [deleting, setDeleting] = useState(false);
  const [generating, setGenerating] = useState<'elevenlabs' | 'openai' | 'inworld' | null>(null);
  const [genError, setGenError] = useState('');
  const [showFullError, setShowFullError] = useState(false);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [showActions, setShowActions] = useState(false);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressStartRef = useRef<{ x: number; y: number } | null>(null);
  // The click that ends a long press must not also toggle playback.
  const suppressClickRef = useRef(false);

  const isActive = current?.id === episode.id;
  const canPlay = episode.status === 'ready' && episode.audio_url;
  const awaitingConfirmation = episode.status === 'awaiting_confirmation';
  const needsReview = episode.status === 'needs_review';

  const inProgress = IN_PROGRESS.has(episode.status);
  const [oldEnoughToRetry, setOldEnoughToRetry] = useState(false);

  // Arm the 10-minute retry threshold on a timer rather than reading the clock
  // during render. Polling stops after ~5 minutes, so a stuck episode produces
  // no further re-renders — a render-time age check would leave the Retry
  // button hidden forever until a manual page refresh.
  useEffect(() => {
    if (!inProgress) return;
    const remaining = TEN_MIN_MS - (Date.now() - new Date(episode.created_at).getTime());
    const id = setTimeout(() => setOldEnoughToRetry(true), Math.max(remaining, 0));
    return () => clearTimeout(id);
  }, [inProgress, episode.created_at]);

  const canRetry = canEdit && (episode.status === 'failed' || (inProgress && oldEnoughToRetry));

  // Where this episode was left off. duration_seconds is only an estimate from
  // word count, so prefer the real duration once the file is loaded.
  const listened = isActive ? currentTime : canPlay ? resumePosition(episode) : 0;
  const totalSeconds = (isActive && activeDuration > 0 ? activeDuration : episode.duration_seconds) ?? 0;
  const inProgressListen = listened > 5 && totalSeconds > 0;
  const minutesLeft = Math.max(1, Math.round((totalSeconds - listened) / 60));

  const queuePosition = queue.findIndex((e) => e.id === episode.id); // -1 if not queued

  const cancelPress = () => {
    if (pressTimerRef.current) clearTimeout(pressTimerRef.current);
    pressTimerRef.current = null;
    pressStartRef.current = null;
  };

  const openActions = () => {
    suppressClickRef.current = true;
    navigator.vibrate?.(10);
    setShowActions(true);
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    if (!canPlay || e.button !== 0) return;
    suppressClickRef.current = false;
    pressStartRef.current = { x: e.clientX, y: e.clientY };
    pressTimerRef.current = setTimeout(() => {
      pressTimerRef.current = null;
      openActions();
    }, LONG_PRESS_MS);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const start = pressStartRef.current;
    if (!start) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > LONG_PRESS_SLOP_PX) cancelPress();
  };

  useEffect(() => cancelPress, []);

  const runAction = (action: () => void) => {
    action();
    setShowActions(false);
  };

  const handlePlay = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (!canPlay) return;
    if (isActive) {
      togglePlay();
    } else {
      play(episode);
    }
  };

  const handleDelete = async () => {
    if (!confirm('Delete this episode?')) return;
    setDeleting(true);
    const res = await fetch(`/api/episodes/${episode.id}`, { method: 'DELETE' });
    if (!res.ok) {
      setDeleting(false);
      alert('Could not delete. Try signing in again.');
      return;
    }
    onDelete(episode.id);
  };

  const handleGenerate = async (provider: 'elevenlabs' | 'openai' | 'inworld') => {
    setGenerating(provider);
    setGenError('');
    setNeedsSignIn(false);
    try {
      const res = await fetch(`/api/episodes/${episode.id}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider }),
      });
      if (!res.ok) {
        const raw = await res.text();
        let message = '';
        try {
          message = JSON.parse(raw)?.error ?? '';
        } catch {
          message = raw.trim().slice(0, 200);
        }

        // Generation is gated behind sign-in so scrapers can't spend TTS
        // credits. A bare "Unauthorized" reads like a provider key problem.
        if (res.status === 401) {
          setNeedsSignIn(true);
          throw new Error('Not signed in — generating audio requires a signed-in session.');
        }
        if (res.status === 403) {
          setNeedsSignIn(true);
          throw new Error('This Google account is not in the allowed-emails list.');
        }
        throw new Error(message || `Request failed (HTTP ${res.status})`);
      }
    } catch (err) {
      setGenError(err instanceof Error ? err.message : 'Failed to start generation');
      setGenerating(null);
    }
  };

  const handleRetry = async () => {
    setRetrying(true);
    try {
      await fetch(`/api/episodes/${episode.id}/retry`, { method: 'POST' });
    } finally {
      setRetrying(false);
    }
  };

  const chars = episode.character_count ?? 0;

  return (
    <div
      className={`group flex items-start gap-4 p-4 rounded-xl border transition-colors
        ${awaitingConfirmation || needsReview
          ? 'bg-amber-950/20 border-amber-700/50'
          : isActive
            ? 'bg-violet-950/40 border-violet-700'
            : 'bg-slate-800/50 border-slate-700 hover:border-slate-600'
        } ${canPlay ? 'cursor-pointer' : ''}`}
      // Stop iOS from popping its text-selection callout on long press.
      style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none', userSelect: 'none' }}
      onClick={handlePlay}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={cancelPress}
      onPointerCancel={cancelPress}
      onPointerLeave={cancelPress}
      onContextMenu={(e) => {
        // Right-click on desktop; also some Android browsers' long press.
        if (!canPlay) return;
        e.preventDefault();
        cancelPress();
        openActions();
      }}
    >
      {/* Play button */}
      <button
        className={`mt-0.5 flex-shrink-0 w-10 h-10 rounded-full flex items-center justify-center transition-colors
          ${canPlay
            ? isActive
              ? 'bg-violet-600 text-white'
              : 'bg-slate-700 group-hover:bg-violet-600 text-slate-300 group-hover:text-white'
            : 'bg-slate-700/50 text-slate-600 cursor-default'
          }`}
        onClick={(e) => { e.stopPropagation(); handlePlay(); }}
        disabled={!canPlay}
        aria-label={isActive && isPlaying ? 'Pause' : 'Play'}
      >
        {isActive && isPlaying ? <Pause size={16} /> : <Play size={16} className="ml-0.5" />}
      </button>

      {/* Meta */}
      <div className="flex-1 min-w-0">
        <p className="font-medium text-white leading-snug line-clamp-2">{episode.title}</p>
        {inProgressListen && (
          <div className="h-1 mt-1.5 rounded-full overflow-hidden" style={{ backgroundColor: 'rgb(51,65,85)' }}>
            <div className="h-full rounded-full" style={{ width: `${Math.min(100, (listened / totalSeconds) * 100)}%`, backgroundColor: '#7c3aed' }} />
          </div>
        )}
        <div className="flex items-center gap-2 mt-1 flex-wrap">
          {episode.source_url && (
            <span className="text-xs text-slate-400">
              {new URL(episode.source_url).hostname.replace('www.', '')}
            </span>
          )}
          {inProgressListen ? (
            <span className="text-xs" style={{ color: '#a78bfa' }}>{minutesLeft} min left</span>
          ) : episode.duration_seconds ? (
            <span className="text-xs text-slate-500">{formatDuration(episode.duration_seconds)}</span>
          ) : null}
          <span className="text-xs text-slate-600">{formatDate(episode.created_at)}</span>
          {episode.is_interview && (
            <span className="inline-flex items-center gap-0.5 text-xs px-1.5 py-0.5 rounded-full" style={{ color: '#a78bfa', backgroundColor: 'rgba(167,139,250,0.1)' }}>
              <Mic2 size={10} />
              Interview
            </span>
          )}
          {episode.source_type === 'email' && (
            <span className="inline-flex items-center gap-0.5 text-xs px-1.5 py-0.5 rounded-full" style={{ color: '#5eead4', backgroundColor: 'rgba(94,234,212,0.1)' }}>
              <Mail size={10} />
              Emailed
            </span>
          )}
          <StatusBadge status={episode.status} />
          {queuePosition >= 0 && (
            <span className="inline-flex items-center gap-0.5 text-xs px-1.5 py-0.5 rounded-full" style={{ color: '#a78bfa', backgroundColor: 'rgba(167,139,250,0.1)' }}>
              <ListStart size={10} />
              {queuePosition === 0 ? 'Up next' : `#${queuePosition + 1} in queue`}
            </span>
          )}
        </div>

        {episode.status === 'failed' && episode.error_message && (
          <p
            onClick={(e) => { e.stopPropagation(); setShowFullError((v) => !v); }}
            className={`text-xs text-red-400 mt-1 cursor-pointer break-words ${showFullError ? 'select-text' : 'line-clamp-1'}`}
            title="Tap to show the full error"
          >
            {episode.error_message}
          </p>
        )}

        {/* Retry button */}
        {canRetry && (
          <button
            onClick={(e) => { e.stopPropagation(); handleRetry(); }}
            disabled={retrying}
            className="inline-flex items-center gap-1.5 mt-2 text-xs px-2.5 py-1 rounded-lg transition-colors disabled:opacity-50"
            style={{ color: '#94a3b8', backgroundColor: 'rgba(148,163,184,0.1)', border: '1px solid rgba(148,163,184,0.2)' }}
          >
            {retrying ? <Loader2 size={11} className="animate-spin" /> : <RotateCcw size={11} />}
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
        )}

        {/* Transcript check flagged this one — read it before spending credits */}
        {needsReview && (
          <div
            className="mt-3 rounded-xl p-3 space-y-2"
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'rgba(0,0,0,0.3)', border: '1px solid rgba(251,191,36,0.3)' }}
          >
            <ul className="text-xs space-y-1 list-disc pl-4" style={{ color: '#fde68a' }}>
              {(episode.review_notes ?? []).slice(0, 2).map((n) => <li key={n} className="line-clamp-2">{n}</li>)}
            </ul>
            <Link
              href={`/episodes/${episode.id}`}
              className="w-full flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg text-xs font-medium"
              style={{ backgroundColor: 'rgba(251,191,36,0.15)', color: '#fbbf24', border: '1px solid rgba(251,191,36,0.35)' }}
            >
              <FileText size={12} />
              Review text before generating
            </Link>
          </div>
        )}

        {/* Cost confirmation UI */}
        {awaitingConfirmation && (
          <div
            className="mt-3 rounded-xl p-3 space-y-2.5"
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'rgba(0,0,0,0.3)', border: '1px solid rgba(251,191,36,0.2)' }}
          >
            {/* Summary line */}
            <div className="flex items-center gap-1.5 flex-wrap">
              {episode.is_interview && <Mic2 size={12} style={{ color: '#fbbf24' }} />}
              <p className="text-xs font-medium" style={{ color: '#fbbf24' }}>
                Ready to convert · {chars.toLocaleString()} chars
                {episode.is_interview && episode.speaker_count
                  ? ` · ${episode.speaker_count} speaker${episode.speaker_count !== 1 ? 's' : ''}`
                  : ''}
              </p>
              <Link
                href={`/episodes/${episode.id}`}
                className="ml-auto inline-flex items-center gap-1 text-xs underline-offset-2 hover:underline"
                style={{ color: '#94a3b8' }}
              >
                <FileText size={11} />
                Preview text
              </Link>
            </div>

            {/* Warning for >4 speakers */}
            {episode.is_interview && episode.speaker_count && episode.speaker_count > 4 && (
              <p className="text-xs rounded-lg px-2.5 py-1.5" style={{ color: '#fbbf24', backgroundColor: 'rgba(251,191,36,0.1)', border: '1px solid rgba(251,191,36,0.25)' }}>
                ⚠ {episode.speaker_count} speakers detected — Inworld supports 4 distinct voices; OpenAI & ElevenLabs support 3. Extra speakers will reuse the first voice.
              </p>
            )}

            {genError && (
              <div className="text-xs" style={{ color: '#f87171' }}>
                <p className="break-words">{genError}</p>
                {needsSignIn && (
                  <Link
                    href="/login"
                    className="underline font-medium mt-1 inline-block"
                    style={{ color: '#fca5a5' }}
                  >
                    Sign in →
                  </Link>
                )}
              </div>
            )}

            <div className="flex flex-col gap-2">
              <div className="flex gap-2">
                <button
                  onClick={() => handleGenerate('inworld')}
                  disabled={generating !== null}
                  className="flex-1 flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                  style={{ backgroundColor: 'rgba(20,184,166,0.15)', color: '#5eead4', border: '1px solid rgba(20,184,166,0.3)' }}
                >
                  {generating === 'inworld' ? <Loader2 size={12} className="animate-spin" /> : <Zap size={12} />}
                  Inworld · {formatCost(chars, INWORLD_COST_PER_CHAR)}
                </button>

                <button
                  onClick={() => handleGenerate('openai')}
                  disabled={generating !== null}
                  className="flex-1 flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                  style={{ backgroundColor: 'rgba(99,102,241,0.2)', color: '#a5b4fc', border: '1px solid rgba(99,102,241,0.3)' }}
                >
                  {generating === 'openai' ? <Loader2 size={12} className="animate-spin" /> : <Zap size={12} />}
                  OpenAI · {formatCost(chars, OPENAI_COST_PER_CHAR)}
                </button>
              </div>

              <button
                onClick={() => handleGenerate('elevenlabs')}
                disabled={generating !== null}
                className="w-full flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                style={{ backgroundColor: 'rgba(124,58,237,0.2)', color: '#c4b5fd', border: '1px solid rgba(124,58,237,0.3)' }}
              >
                {generating === 'elevenlabs' ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                ElevenLabs · {formatCost(chars, ELEVENLABS_COST_PER_CHAR)}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Delete */}
      {canEdit && <button
        className="opacity-0 group-hover:opacity-100 text-slate-500 hover:text-red-400 transition-all p-1"
        onClick={(e) => { e.stopPropagation(); handleDelete(); }}
        disabled={deleting}
        aria-label="Delete episode"
      >
        <Trash2 size={16} />
      </button>}

      {/* Long-press action sheet. Portaled out of the card so it can cover the
          screen, but React still bubbles its events to the card — stop them. */}
      {showActions && createPortal(
        <div
          className="fixed inset-0 z-[60] flex items-end justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.55)' }}
          onClick={(e) => { e.stopPropagation(); setShowActions(false); }}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => { e.stopPropagation(); e.preventDefault(); }}
        >
          <div
            className="w-full max-w-md px-3 safe-bottom space-y-2"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rounded-2xl overflow-hidden" style={{ backgroundColor: 'rgb(30,41,59)' }}>
              <p className="px-4 py-3 text-xs text-center line-clamp-2" style={{ color: '#94a3b8' }}>
                {episode.title}
              </p>
              {!isActive && (
                <>
                  <ActionRow icon={<ListStart size={18} />} label="Play Next" onClick={() => runAction(() => playNext(episode))} />
                  {queuePosition >= 0 ? (
                    <ActionRow icon={<ListX size={18} />} label="Remove from Queue" onClick={() => runAction(() => removeFromQueue(episode.id))} />
                  ) : (
                    <ActionRow icon={<ListEnd size={18} />} label="Add to Queue" onClick={() => runAction(() => addToQueue(episode))} />
                  )}
                </>
              )}
              {canEdit && <ActionRow icon={<Trash2 size={18} />} label="Delete" danger onClick={() => runAction(handleDelete)} />}
            </div>
            <button
              onClick={() => setShowActions(false)}
              className="w-full py-3.5 rounded-2xl text-base font-semibold"
              style={{ backgroundColor: 'rgb(30,41,59)', color: '#a78bfa' }}
            >
              Cancel
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

function ActionRow({
  icon,
  label,
  onClick,
  danger,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className="w-full flex items-center justify-between px-4 py-3.5 text-base border-t"
      style={{ color: danger ? '#f87171' : '#e2e8f0', borderColor: 'rgb(51,65,85)' }}
    >
      {label}
      {icon}
    </button>
  );
}

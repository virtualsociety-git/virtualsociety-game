import React, { useEffect, useRef, useState } from 'react';
import {
  MessageSquare,
  Send,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import { pokoAudio } from '../game/audio';
import {
  ChatMessage,
  RemotePlayerState,
  Web3Identity,
  WsConnectionStatus,
} from '../web3/types';

interface CommunityChatDrawerProps {
  open: boolean;
  identity: Web3Identity | null;
  currentLevel: number;
  messages: ChatMessage[];
  onlinePlayers: RemotePlayerState[];
  wsStatus: WsConnectionStatus;
  onSendMessage: (text: string, channel: 'global' | 'district') => void;
  onSendEmote: (emote: string) => void;
  onClose: () => void;
}

const QUICK_EMOTES = ['👋', '🔥', '🚀', '💎', '⚡', '🏆'];

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export const CommunityChatDrawer: React.FC<CommunityChatDrawerProps> = ({
  open,
  identity,
  currentLevel,
  messages,
  onlinePlayers,
  wsStatus,
  onSendMessage,
  onSendEmote,
  onClose,
}) => {
  const [tab, setTab] = useState<'global' | 'district' | 'online'>('global');
  const [draft, setDraft] = useState<string>('');
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const visibleMessages = messages.filter((m) =>
    tab === 'district'
      ? (m.channel === 'district' && m.roomLevel === currentLevel) ||
        m.kind === 'milestone'
      : m.channel === 'global',
  );

  useEffect(() => {
    if (!open) return;
    const el = listRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, visibleMessages.length, tab]);

  if (!open) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!identity || wsStatus !== 'connected') return;
    const trimmed = draft.trim();
    if (!trimmed) return;
    onSendMessage(trimmed, tab === 'district' ? 'district' : 'global');
    setDraft('');
    pokoAudio.playUiClick();
  };

  const totalOnline = onlinePlayers.length + (identity ? 1 : 0);

  return (
    <aside
      className="fixed bottom-4 right-4 z-40 w-[calc(100vw-2rem)] sm:w-[370px] h-[440px] max-h-[75vh] vs-panel rounded-2xl flex flex-col overflow-hidden pointer-events-auto"
      aria-label="VirtualSociety Community Chat"
    >
      {/* Header */}
      <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2 bg-slate-950/85">
        <div className="min-w-0">
          <div className="font-display text-base font-bold text-white flex items-center gap-2">
            <MessageSquare className="w-4 h-4 text-cyan-400 shrink-0" />
            <span className="truncate">.virtualsociety Lounge</span>
          </div>
          <div className="text-[11px] text-slate-400 font-mono-num">
            {wsStatus === 'connected'
              ? `${totalOnline} online · District ${currentLevel}`
              : 'Reconnecting...'}
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            pokoAudio.playUiClick();
            onClose();
          }}
          aria-label="Close community chat"
          className="vs-btn-secondary w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer shrink-0"
        >
          <X className="w-4 h-4 text-slate-300" />
        </button>
      </div>

      {/* Tabs */}
      <div className="px-3 py-2 border-b border-slate-800 flex items-center gap-1 bg-slate-950/60">
        {(
          [
            { id: 'global', label: 'Global Chat' },
            { id: 'district', label: `District ${currentLevel}` },
            { id: 'online', label: `Citizens (${totalOnline})` },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => {
              pokoAudio.playUiClick();
              setTab(item.id);
            }}
            className={`flex-1 py-1.5 px-2 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
              tab === item.id
                ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-400/40'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Body */}
      {tab === 'online' ? (
        <div className="flex-1 overflow-y-auto vs-scroll p-3 flex flex-col gap-2">
          {identity && (
            <div className="rounded-lg bg-cyan-500/10 border border-cyan-500/30 px-3 py-2 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-bold text-white flex items-center gap-1.5">
                  <span className="truncate">{identity.displayName}</span>
                  {identity.domainVerified && (
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  )}
                  <span className="text-cyan-300 font-normal">(You)</span>
                </div>
                <div className="text-[11px] text-slate-400 font-mono-num">
                  District {currentLevel}
                </div>
              </div>
              <span
                className="w-2.5 h-2.5 rounded-sm shrink-0"
                style={{ backgroundColor: identity.accentColor }}
              />
            </div>
          )}

          {onlinePlayers.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-400 flex flex-col items-center gap-2">
              <Users className="w-5 h-5 text-slate-500" />
              <span>
                Invite fellow .virtualsociety owners to drive together in real time.
              </span>
            </div>
          ) : (
            onlinePlayers.map((p) => (
              <div
                key={p.id}
                className="rounded-lg bg-slate-900/80 border border-slate-800 px-3 py-2 flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-slate-100 flex items-center gap-1.5">
                    <span className="truncate">{p.displayName}</span>
                    {p.domainVerified && (
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    )}
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono-num">
                    District {p.roomLevel} · {p.score.toLocaleString()} pts
                  </div>
                </div>
                <span
                  className="w-2.5 h-2.5 rounded-sm shrink-0"
                  style={{ backgroundColor: p.accentColor }}
                />
              </div>
            ))
          )}
        </div>
      ) : (
        <>
          <div
            ref={listRef}
            className="flex-1 overflow-y-auto vs-scroll p-3 flex flex-col gap-2.5 select-text"
          >
            {visibleMessages.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-400">
                Say hello to the .virtualsociety community!
              </div>
            ) : (
              visibleMessages.map((msg) => (
                <div
                  key={msg.id}
                  className={`text-xs leading-relaxed ${
                    msg.kind === 'system'
                      ? 'rounded-lg bg-slate-900/80 border border-cyan-500/25 px-3 py-2 text-slate-300'
                      : msg.kind === 'milestone'
                        ? 'rounded-lg bg-amber-500/10 border border-amber-400/25 px-3 py-2 text-amber-100'
                        : 'flex flex-col gap-0.5'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold flex items-center gap-1 min-w-0">
                      <span
                        className="truncate"
                        style={{ color: msg.accentColor }}
                      >
                        {msg.senderName}
                      </span>
                      {msg.domainVerified && (
                        <ShieldCheck className="w-3 h-3 text-emerald-400 shrink-0" />
                      )}
                    </span>
                    <span className="text-[10px] text-slate-500 font-mono-num shrink-0">
                      {formatTime(msg.timestamp)}
                    </span>
                  </div>
                  <p className="text-slate-200 break-words">{msg.text}</p>
                </div>
              ))
            )}
          </div>

          {/* Quick 3D World Emote Bar */}
          <div className="px-3 py-1.5 border-t border-slate-800/80 bg-slate-950/70 flex items-center justify-between gap-1">
            <span className="text-[11px] text-slate-400 whitespace-nowrap">
              3D Emote:
            </span>
            <div className="flex items-center gap-1">
              {QUICK_EMOTES.map((em) => (
                <button
                  key={em}
                  type="button"
                  disabled={!identity || wsStatus !== 'connected'}
                  onClick={() => {
                    onSendEmote(em);
                    pokoAudio.playUiClick();
                  }}
                  title={`Pop ${em} above your vehicle`}
                  className="w-7 h-7 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-700/80 flex items-center justify-center text-sm cursor-pointer disabled:opacity-40"
                >
                  {em}
                </button>
              ))}
            </div>
          </div>

          {/* Input Bar */}
          <form
            onSubmit={handleSubmit}
            className="p-2.5 border-t border-slate-800 bg-slate-950/90 flex items-center gap-2"
          >
            <input
              ref={inputRef}
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={240}
              disabled={!identity || wsStatus !== 'connected'}
              placeholder={
                !identity
                  ? 'Sign in on Lobby to chat...'
                  : wsStatus !== 'connected'
                    ? 'Reconnecting to live chat...'
                    : `Message as ${identity.displayName}...`
              }
              className="flex-1 h-9 rounded-lg bg-slate-900 border border-slate-700 focus:border-cyan-400 focus:outline-none px-3 text-xs text-white placeholder:text-slate-500 disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={!identity || wsStatus !== 'connected' || !draft.trim()}
              aria-label="Send message"
              className="vs-btn-primary w-9 h-9 rounded-lg flex items-center justify-center cursor-pointer disabled:opacity-40 shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </>
      )}
    </aside>
  );
};

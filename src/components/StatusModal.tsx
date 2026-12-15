import React from 'react';
import {
  AlertTriangle,
  Info,
  Maximize2,
  Minimize2,
  ShieldCheck,
  Trophy,
} from 'lucide-react';
import { pokoAudio } from '../game/audio';
import { GamePhase, OutcomeKind, RunSnapshot } from '../game/types';
import { useFullscreen } from '../game/useFullscreen';
import {
  LeaderboardSubmissionResult,
  StorageStatus,
  Web3Identity,
} from '../web3/types';

interface StatusModalProps {
  phase: GamePhase;
  snapshot: RunSnapshot | null;
  currentLevel: number;
  identity: Web3Identity | null;
  submissionResult: LeaderboardSubmissionResult | null;
  submissionError?: string | null;
  submittingResult?: boolean;
  storageStatus?: StorageStatus;
  onRetrySubmit?: () => void;
  onResume: () => void;
  onRestart: () => void;
  onNextLevel: () => void;
  onOpenShop: () => void;
  onOpenLeaderboard: () => void;
  onBackToTitle: () => void;
}

export const StatusModal: React.FC<StatusModalProps> = ({
  phase,
  snapshot,
  currentLevel,
  identity,
  submissionResult,
  submissionError = null,
  submittingResult = false,
  storageStatus = 'ok',
  onRetrySubmit,
  onResume,
  onRestart,
  onNextLevel,
  onOpenShop,
  onOpenLeaderboard,
  onBackToTitle,
}) => {
  const {
    supported: fullscreenSupported,
    isFullscreen,
    toggleFullscreen,
  } = useFullscreen();

  if (phase !== GamePhase.Paused && phase !== GamePhase.GameOver) {
    return null;
  }

  const isPaused = phase === GamePhase.Paused;
  const isVictory = snapshot?.outcome === OutcomeKind.Victory;
  const isBreakdown = snapshot?.outcome === OutcomeKind.Breakdown;
  const starsEarned = snapshot?.starsEarned ?? 0;
  const isReadOnlyStorage =
    submissionResult?.storage === 'read-only' ||
    submissionResult?.persisted === false ||
    storageStatus === 'read-only';

  return (
    <div
      className="fixed inset-0 z-30 flex items-center justify-center p-4 bg-black/65 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-heading"
    >
      <div className="pointer-events-auto arcade-panel rounded-2xl p-4 sm:p-6 w-full max-w-md my-auto flex flex-col gap-4">
        {isPaused ? (
          <>
            <div className="arcade-pill-brown rounded-xl px-4 py-3 text-center">
              <div className="text-xs font-semibold text-cyan-300 tracking-wide">
                District {currentLevel} Paused
              </div>
              <h2
                id="modal-heading"
                className="arcade-stroke text-white text-2xl sm:text-3xl mt-0.5 leading-tight"
              >
                Arena Pause &amp; Controls
              </h2>
            </div>

            <div className="bg-slate-900/95 border border-slate-700/80 rounded-xl p-3.5 text-xs text-slate-200 flex flex-col gap-2 leading-relaxed">
              <div>
                <strong className="font-display text-sm text-cyan-300">
                  1. Forward Drive &amp; Horn [Q]:
                </strong>{' '}
                <strong>W / ↑</strong> Drive · <strong>S / ↓</strong> Brake ·{' '}
                <strong>A / D</strong> Steer · <strong>Q</strong> Horn calms scooters!
              </div>
              <div>
                <strong className="font-display text-sm text-violet-300">
                  2. Right Lane, Ramps &amp; Pit-Stops:
                </strong>{' '}
                Keep Right, hit <strong>Jump Ramps</strong> over canal gates, and visit{' '}
                <strong>Espresso</strong> or <strong>Wrench</strong> bays!
              </div>
              <div>
                <strong className="font-display text-sm text-emerald-300">
                  3. Multiplayer &amp; Parcels [Space / C / L]:
                </strong>{' '}
                Press <strong>Space</strong> on Gold Bullseyes, <strong>C</strong> for live{' '}
                <strong>.virtualsociety Chat</strong>, and <strong>L</strong> for Rankings!
              </div>
            </div>

            <div className="flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => {
                  pokoAudio.playUiClick();
                  onResume();
                }}
                className="arcade-btn-gold w-full py-3 px-4 rounded-xl cursor-pointer text-center"
              >
                <span className="arcade-stroke text-white text-lg">
                  RESUME ARENA
                </span>
              </button>
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    pokoAudio.playUiClick();
                    onOpenShop();
                  }}
                  className="arcade-btn-green py-2.5 px-3 rounded-xl cursor-pointer text-center"
                >
                  <span className="arcade-stroke-sm text-white text-sm">
                    GARAGE SHOP
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    pokoAudio.playUiClick();
                    onRestart();
                  }}
                  className="arcade-btn-cream py-2.5 px-3 rounded-xl cursor-pointer text-center"
                >
                  <span className="arcade-stroke-sm text-white text-sm">
                    RESTART STAGE
                  </span>
                </button>
              </div>
              {fullscreenSupported && (
                <button
                  type="button"
                  onClick={() => {
                    pokoAudio.playUiClick();
                    toggleFullscreen();
                  }}
                  aria-pressed={isFullscreen}
                  className="arcade-btn-cream w-full py-2.5 px-4 rounded-xl cursor-pointer flex items-center justify-center gap-2 text-center"
                >
                  {isFullscreen ? (
                    <Minimize2 className="w-4 h-4 text-cyan-300 shrink-0" />
                  ) : (
                    <Maximize2 className="w-4 h-4 text-cyan-300 shrink-0" />
                  )}
                  <span className="arcade-stroke-sm text-slate-100 text-sm">
                    {isFullscreen ? 'EXIT FULLSCREEN' : 'ENTER FULLSCREEN'}
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  pokoAudio.playUiClick();
                  onBackToTitle();
                }}
                className="arcade-btn-cream w-full py-2.5 px-4 rounded-xl cursor-pointer text-center"
              >
                <span className="arcade-stroke-sm text-slate-200 text-sm">
                  VIRTUALSOCIETY LOBBY
                </span>
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="arcade-pill-brown rounded-xl px-4 py-3 text-center">
              <div className="text-xs font-semibold text-cyan-300 tracking-wide">
                District {snapshot?.level ?? currentLevel} ·{' '}
                {snapshot?.districtName ?? 'VirtualSociety Harbor'}
              </div>
              <h2
                id="modal-heading"
                className="arcade-stroke text-white text-2xl sm:text-3xl mt-0.5 leading-tight"
              >
                {isVictory
                  ? 'ALL PARCELS DELIVERED!'
                  : isBreakdown
                    ? 'VEHICLE NEEDS REPAIRS!'
                    : 'SHIFT TIME UP!'}
              </h2>
              <div
                className="flex items-center justify-center gap-2 mt-2"
                aria-label={`${starsEarned} of 3 mastery stars earned`}
              >
                {[1, 2, 3].map((st) => (
                  <svg
                    key={st}
                    viewBox="0 0 36 36"
                    className="w-7 h-7"
                    aria-hidden="true"
                  >
                    <path
                      d="M18 3l4.6 8.9 9.8 1.6-7 7.1 1.6 9.8L18 25.9 9 30.4l1.6-9.8-7-7.1 9.8-1.6L18 3z"
                      fill={st <= starsEarned ? '#fbbf24' : '#1e293b'}
                      stroke="#0f172a"
                      strokeWidth="2.2"
                      strokeLinejoin="round"
                    />
                  </svg>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2.5 text-center">
              <div className="arcade-pill-brown rounded-xl p-2.5">
                <div className="text-[11px] font-semibold text-cyan-300">
                  {isVictory ? 'Time Left' : 'Deliveries'}
                </div>
                <div className="font-mono-num font-bold text-white text-lg mt-0.5">
                  {isVictory
                    ? `${snapshot?.timeRemainingSec ?? 0}s`
                    : `${snapshot?.deliveredCount ?? 0}/${snapshot?.totalStops ?? 0}`}
                </div>
              </div>

              <div className="arcade-pill-brown rounded-xl p-2.5">
                <div className="text-[11px] font-semibold text-amber-300">
                  Final Score
                </div>
                <div className="font-mono-num font-bold text-amber-300 text-lg mt-0.5">
                  {(
                    submissionResult?.recordedScore ??
                    snapshot?.score ??
                    0
                  ).toLocaleString()}
                </div>
              </div>

              <div className="arcade-pill-brown rounded-xl p-2.5">
                <div className="text-[11px] font-semibold text-emerald-300">
                  Coins Won
                </div>
                <div className="font-mono-num font-bold text-emerald-300 text-lg mt-0.5">
                  +{snapshot?.coinsEarned ?? 0}
                </div>
              </div>
            </div>

            {/* Domain-Owner Ranked Match vs Casual Run vs Submission Error Callout */}
            {submittingResult ? (
              <div className="rounded-xl bg-slate-900/90 border border-cyan-500/35 px-3.5 py-2.5 flex items-center gap-2 text-xs text-slate-200">
                <Info className="w-4 h-4 text-cyan-300 shrink-0" />
                <span>Recording shift result with VirtualSociety server...</span>
              </div>
            ) : submissionError ? (
              <div className="rounded-xl bg-rose-950/75 border border-rose-500/45 px-3.5 py-2.5 flex items-start gap-2 text-xs">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-rose-100">
                    Rank Submission Failed
                  </div>
                  <p className="text-[11px] text-rose-200/90 leading-snug mt-0.5 break-words">
                    {submissionError}
                  </p>
                </div>
                {onRetrySubmit && identity && (
                  <button
                    type="button"
                    onClick={() => {
                      pokoAudio.playUiClick();
                      onRetrySubmit();
                    }}
                    className="text-cyan-300 hover:text-cyan-200 font-semibold cursor-pointer whitespace-nowrap shrink-0"
                  >
                    Retry
                  </button>
                )}
              </div>
            ) : submissionResult?.ranked ? (
              <div className="rounded-xl bg-slate-900/95 border border-emerald-500/45 px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <Trophy className="w-4 h-4 text-amber-400 shrink-0" />
                  <div className="min-w-0">
                    <div className="font-semibold text-white truncate">
                      Ranked #{submissionResult.rank} of{' '}
                      {submissionResult.totalEntries} Domain Owners
                    </div>
                    <div className="text-emerald-400 flex items-center gap-1 text-[11px] truncate">
                      <ShieldCheck className="w-3 h-3 shrink-0" />
                      <span className="truncate">
                        1.25x Boost · Matched vs{' '}
                        {submissionResult.opponents?.join(', ') ||
                          'Verified Owner'}
                      </span>
                    </div>
                    {isReadOnlyStorage && (
                      <div className="text-[11px] text-amber-300 mt-0.5">
                        In-memory only: server storage is read-only.
                      </div>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    pokoAudio.playUiClick();
                    onOpenLeaderboard();
                  }}
                  className="text-cyan-300 hover:text-cyan-200 font-semibold cursor-pointer whitespace-nowrap shrink-0"
                >
                  View Board
                </button>
              </div>
            ) : submissionResult ? (
              <div className="rounded-xl bg-slate-900/90 border border-slate-700/80 px-3.5 py-2.5 flex items-start gap-2 text-xs">
                <Info className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-slate-200">
                    Casual Run · Leaderboard Unaffected
                  </div>
                  <p className="text-[11px] text-slate-400 leading-snug mt-0.5">
                    {submissionResult.reason}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    pokoAudio.playUiClick();
                    onOpenLeaderboard();
                  }}
                  className="text-cyan-300 hover:text-cyan-200 font-semibold cursor-pointer whitespace-nowrap shrink-0"
                >
                  Board
                </button>
              </div>
            ) : null}

            <div className="text-center text-xs font-medium text-slate-300 -mt-1">
              Traffic Record:{' '}
              {(snapshot?.ticketsCount ?? 0) === 0 ? (
                <span className="text-emerald-400">Clean Driving · 0 Tickets</span>
              ) : (
                <span className="text-rose-400">
                  {snapshot?.ticketsCount}{' '}
                  {snapshot?.ticketsCount === 1 ? 'Ticket' : 'Tickets'} Issued
                </span>
              )}
              {snapshot?.earnedSpinToken ? (
                <span className="text-violet-300"> · +1 Spin Token!</span>
              ) : null}
            </div>

            <div className="flex flex-col gap-2.5">
              {isVictory ? (
                <>
                  <button
                    type="button"
                    data-start="true"
                    onClick={() => {
                      pokoAudio.playUiClick();
                      onNextLevel();
                    }}
                    className="arcade-btn-gold w-full py-3.5 px-4 rounded-xl cursor-pointer text-center"
                  >
                    <span className="arcade-stroke text-white text-lg">
                      NEXT DISTRICT (STAGE {(snapshot?.level ?? currentLevel) + 1})
                    </span>
                  </button>
                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        pokoAudio.playUiClick();
                        onOpenShop();
                      }}
                      className="arcade-btn-green py-2.5 px-3 rounded-xl cursor-pointer text-center"
                    >
                      <span className="arcade-stroke-sm text-white text-sm">
                        GARAGE &amp; SPIN
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        pokoAudio.playUiClick();
                        onBackToTitle();
                      }}
                      className="arcade-btn-cream py-2.5 px-3 rounded-xl cursor-pointer text-center"
                    >
                      <span className="arcade-stroke-sm text-white text-sm">
                        LOBBY
                      </span>
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    data-start="true"
                    onClick={() => {
                      pokoAudio.playUiClick();
                      onRestart();
                    }}
                    className="arcade-btn-gold w-full py-3.5 px-4 rounded-xl cursor-pointer text-center"
                  >
                    <span className="arcade-stroke text-white text-lg">
                      TRY AGAIN
                    </span>
                  </button>
                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        pokoAudio.playUiClick();
                        onOpenShop();
                      }}
                      className="arcade-btn-green py-2.5 px-3 rounded-xl cursor-pointer text-center"
                    >
                      <span className="arcade-stroke-sm text-white text-sm">
                        GARAGE SHOP
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        pokoAudio.playUiClick();
                        onBackToTitle();
                      }}
                      className="arcade-btn-cream py-2.5 px-3 rounded-xl cursor-pointer text-center"
                    >
                      <span className="arcade-stroke-sm text-white text-sm">
                        LOBBY
                      </span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};


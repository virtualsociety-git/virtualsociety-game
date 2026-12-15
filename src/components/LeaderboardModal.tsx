import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  History,
  RefreshCw,
  ShieldCheck,
  Swords,
  Trophy,
  X,
} from 'lucide-react';
import { pokoAudio } from '../game/audio';
import {
  LeaderboardEntry,
  StorageStatus,
  Web3Identity,
} from '../web3/types';
import { fetchLeaderboard } from '../web3/walletClient';

interface LeaderboardModalProps {
  open: boolean;
  identity: Web3Identity | null;
  onlineCount: number;
  storageStatus?: StorageStatus;
  onClose: () => void;
}

function formatHistoryDate(ts: number): string {
  try {
    return new Date(ts).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export const LeaderboardModal: React.FC<LeaderboardModalProps> = ({
  open,
  identity,
  onlineCount,
  storageStatus = 'ok',
  onClose,
}) => {
  const [entries, setEntries] = useState<LeaderboardEntry[]>([]);
  const [verifiedOnline, setVerifiedOnline] = useState<number>(0);
  const [serverStorage, setServerStorage] = useState<StorageStatus>(storageStatus);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchLeaderboard();
      setEntries(data.entries);
      setVerifiedOnline(data.verifiedOnline);
      if (data.storage === 'read-only' || data.storage === 'ok') {
        setServerStorage(data.storage);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Unable to fetch leaderboard.',
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    loadData();
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center p-3 sm:p-5 bg-black/75 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vs-leaderboard-heading"
    >
      <div className="pointer-events-auto vs-panel rounded-2xl p-5 sm:p-6 w-full max-w-3xl my-auto flex flex-col gap-4 max-h-[88vh]">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <div className="text-xs font-medium text-cyan-300 font-mono-num">
              VirtualSociety.top Ranked Arena · {verifiedOnline} Domain Owners
              Online ({onlineCount} Total)
            </div>
            <h2
              id="vs-leaderboard-heading"
              className="font-display text-2xl font-bold text-white flex items-center gap-2 mt-0.5"
            >
              <Trophy className="w-6 h-6 text-amber-400" />
              <span>.virtualsociety Domain-Owner Leaderboard</span>
            </h2>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                pokoAudio.playUiClick();
                loadData();
              }}
              aria-label="Refresh leaderboard"
              className="vs-btn-secondary w-9 h-9 rounded-lg flex items-center justify-center cursor-pointer"
            >
              <RefreshCw
                className={`w-4 h-4 text-slate-300 ${loading ? 'animate-spin' : ''}`}
              />
            </button>
            <button
              type="button"
              onClick={() => {
                pokoAudio.playUiClick();
                onClose();
              }}
              aria-label="Close leaderboard"
              className="vs-btn-secondary w-9 h-9 rounded-lg flex items-center justify-center cursor-pointer"
            >
              <X className="w-4 h-4 text-slate-300" />
            </button>
          </div>
        </div>

        {/* Strict Domain-Owner Ranked Match Rule Banner */}
        <div className="rounded-xl bg-slate-900/90 border border-cyan-500/30 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-slate-300">
          <div className="flex items-start gap-2.5">
            <Swords className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
            <p className="leading-relaxed">
              <strong className="text-white">Verified Domain Matches Only:</strong>{' '}
              Rankings exclusively record matches played{' '}
              <strong className="text-emerald-300">
                between verified .virtualsociety domain owners
              </strong>
              . Guest, free, and solo/AI runs are casual and never affect the
              Leaderboard.
            </p>
          </div>
          <span className="font-mono-num text-emerald-400 font-semibold whitespace-nowrap shrink-0">
            1.25x Owner Boost
          </span>
        </div>

        {serverStorage === 'read-only' && (
          <div className="rounded-xl bg-amber-950/70 border border-amber-500/40 px-4 py-2.5 flex items-center gap-2 text-xs text-amber-200">
            <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0" />
            <span>
              Server storage is read-only — current rankings live in memory only and will not survive a server restart.
            </span>
          </div>
        )}

        {/* Table Body */}
        <div className="flex-1 overflow-auto vs-scroll border border-slate-800 rounded-xl bg-slate-950/75">
          {error ? (
            <div className="p-8 text-center text-sm text-rose-300">{error}</div>
          ) : loading && entries.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-400">
              Loading domain-owner rankings...
            </div>
          ) : entries.length === 0 ? (
            <div className="p-8 text-center flex flex-col items-center gap-2">
              <div className="text-sm font-semibold text-slate-200">
                No ranked .virtualsociety domain matches recorded yet
              </div>
              <p className="text-xs text-slate-400 max-w-md leading-relaxed">
                Sign in with a verified{' '}
                <strong className="text-cyan-300">.virtualsociety</strong>{' '}
                domain and race in the same City District alongside another
                verified domain owner to claim #1 on the official rankings.
              </p>
            </div>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] font-semibold text-slate-400">
                  <th className="py-2.5 px-3 w-11">#</th>
                  <th className="py-2.5 px-3">Assigned .virtualsociety Name</th>
                  <th className="py-2.5 px-3 text-right">Matches</th>
                  <th className="py-2.5 px-3 text-right">Best Score</th>
                  <th className="py-2.5 px-3 text-right hidden sm:table-cell">
                    Drops
                  </th>
                  <th className="py-2.5 px-3 text-right">History</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 text-sm">
                {entries.map((row, idx) => {
                  const isSelf = identity?.id === row.playerId;
                  const rank = idx + 1;
                  const sld = row.domain.replace(/\.virtualsociety$/, '');
                  const isExpanded = expandedRowId === row.id;
                  const historyList = [...(row.nameHistory ?? [])].reverse();

                  return (
                    <React.Fragment key={row.id}>
                      <tr
                        className={
                          isSelf
                            ? 'bg-cyan-500/12 text-white'
                            : 'hover:bg-slate-900/70 text-slate-200'
                        }
                      >
                        <td className="py-2.5 px-3 font-mono-num font-bold">
                          <span
                            className={
                              rank === 1
                                ? 'text-amber-400'
                                : rank === 2
                                  ? 'text-slate-200'
                                  : rank === 3
                                    ? 'text-amber-600'
                                    : 'text-slate-400'
                            }
                          >
                            {rank}
                          </span>
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className="w-2.5 h-2.5 rounded-sm shrink-0"
                              style={{ backgroundColor: row.accentColor }}
                              aria-hidden="true"
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="font-display font-bold truncate max-w-[160px] sm:max-w-[220px]">
                                  {row.displayName}
                                </span>
                                <ShieldCheck
                                  className="w-4 h-4 text-emerald-400 shrink-0"
                                  aria-label="Verified .virtualsociety owner"
                                />
                                {isSelf && (
                                  <span className="text-[11px] font-semibold text-cyan-300">
                                    (You)
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-slate-400 font-mono-num flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                {row.walletShort && (
                                  <span>{row.walletShort}</span>
                                )}
                                <a
                                  href={`https://${sld}.virtualsociety.top`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-cyan-400 hover:underline inline-flex items-center gap-0.5"
                                >
                                  <span>{row.domain}</span>
                                  <ExternalLink className="w-2.5 h-2.5" />
                                </a>
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-num text-xs text-slate-300">
                          {row.domainMatchesPlayed}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-num font-bold text-amber-300">
                          {row.bestScore.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-num text-slate-300 hidden sm:table-cell">
                          {row.totalDeliveries}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => {
                              pokoAudio.playUiClick();
                              setExpandedRowId(isExpanded ? null : row.id);
                            }}
                            className="vs-btn-secondary px-2.5 py-1 rounded-md text-[11px] font-semibold text-cyan-300 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                          >
                            <History className="w-3 h-3" />
                            <span>{Math.max(1, historyList.length)}</span>
                            {isExpanded ? (
                              <ChevronUp className="w-3 h-3" />
                            ) : (
                              <ChevronDown className="w-3 h-3" />
                            )}
                          </button>
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-slate-900/90">
                          <td colSpan={6} className="px-4 py-3">
                            <div className="flex flex-col gap-2 text-xs">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-slate-300">
                                <span className="font-semibold text-white flex items-center gap-1.5">
                                  <History className="w-3.5 h-3.5 text-violet-400" />
                                  <span>
                                    Public .virtualsociety Name History
                                  </span>
                                </span>
                                <span className="font-mono-num text-[11px] text-slate-400">
                                  Attached Domains:{' '}
                                  {row.ownedDomains?.length
                                    ? row.ownedDomains.join(', ')
                                    : row.domain}
                                </span>
                              </div>

                              <div className="rounded-lg bg-slate-950/90 border border-slate-800 divide-y divide-slate-800/70">
                                {historyList.length > 0 ? (
                                  historyList.map((entry, hIdx) => (
                                    <div
                                      key={`${entry.domain}-${entry.assignedAt}-${hIdx}`}
                                      className="px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                                    >
                                      <div className="flex items-center gap-2">
                                        <Clock className="w-3 h-3 text-slate-500" />
                                        <span className="font-bold text-white">
                                          {entry.name}
                                        </span>
                                        <span className="font-mono-num text-[11px] text-slate-400">
                                          ({entry.domain})
                                        </span>
                                      </div>
                                      <div className="font-mono-num text-[11px] text-slate-400">
                                        Assigned{' '}
                                        {formatHistoryDate(entry.assignedAt)} ·{' '}
                                        {entry.switchedOutAt === null ? (
                                          <span className="text-emerald-400 font-semibold">
                                            Active
                                          </span>
                                        ) : (
                                          <span>
                                            Switched{' '}
                                            {formatHistoryDate(
                                              entry.switchedOutAt,
                                            )}
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  ))
                                ) : (
                                  <div className="px-3 py-2 text-slate-400">
                                    Active name: <strong>{row.displayName}</strong>{' '}
                                    ({row.domain})
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 pt-1">
          <span className="text-xs text-slate-400">
            Click <strong className="text-cyan-300">History</strong> on any
            ranked owner to inspect past .virtualsociety names.
          </span>
          <button
            type="button"
            onClick={() => {
              pokoAudio.playUiClick();
              onClose();
            }}
            className="vs-btn-primary px-5 py-2 rounded-xl text-sm font-bold cursor-pointer whitespace-nowrap"
          >
            Back to City
          </button>
        </div>
      </div>
    </div>
  );
};

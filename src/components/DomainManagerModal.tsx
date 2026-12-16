import React, { useState } from 'react';
import {
  Check,
  Clock,
  ExternalLink,
  Globe,
  History,
  Plus,
  RefreshCw,
  ShieldCheck,
  Wallet,
  X,
} from 'lucide-react';
import { pokoAudio } from '../game/audio';
import { Web3Identity } from '../web3/types';
import {
  addWalletDomain,
  extractDomainLabel,
  FREENAME_DISCOVER_URL,
  FREENAME_OPENSEA_COLLECTION_URL,
  FREENAME_POLYGON_CONTRACT,
  normalizeDomainInput,
  selectWalletDomain,
  syncWalletPolygonDomains,
} from '../web3/walletClient';

interface DomainManagerModalProps {
  open: boolean;
  identity: Web3Identity | null;
  onIdentityUpdated: (next: Web3Identity) => void;
  onClose: () => void;
}

function formatDateTime(ts: number): string {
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

export const DomainManagerModal: React.FC<DomainManagerModalProps> = ({
  open,
  identity,
  onIdentityUpdated,
  onClose,
}) => {
  const [newDomainInput, setNewDomainInput] = useState<string>('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  if (!open || !identity) return null;

  const isWalletUser = Boolean(identity.walletAddress);
  const previewLabel = newDomainInput.trim()
    ? extractDomainLabel(newDomainInput)
    : '';
  const historyNewestFirst = [...(identity.nameHistory ?? [])].reverse();

  const handleSelectDomain = async (domain: string) => {
    if (identity.domain === domain) return;
    setBusyAction(`select:${domain}`);
    setFeedback(null);
    try {
      const { identity: nextIdentity, message } = await selectWalletDomain(
        identity,
        domain,
      );
      onIdentityUpdated(nextIdentity);
      setFeedback({ kind: 'success', text: message });
      pokoAudio.playStartChime();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Could not switch active .virtualsociety name.',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    const normalized = normalizeDomainInput(newDomainInput);
    if (!normalized) return;

    setBusyAction('add');
    setFeedback(null);
    try {
      const { identity: nextIdentity, message } = await addWalletDomain(
        identity,
        normalized,
        true,
      );
      onIdentityUpdated(nextIdentity);
      setNewDomainInput('');
      setFeedback({ kind: 'success', text: message });
      pokoAudio.playStartChime();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Domain ownership verification failed.',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncPolygon = async () => {
    setBusyAction('sync');
    setFeedback(null);
    try {
      const { identity: nextIdentity, message } =
        await syncWalletPolygonDomains(identity);
      onIdentityUpdated(nextIdentity);
      setFeedback({ kind: 'success', text: message });
      pokoAudio.playUiClick();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Could not sync Polygon .virtualsociety domains.',
      });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center p-3 sm:p-5 bg-black/75 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vs-domains-heading"
    >
      <div className="pointer-events-auto vs-panel rounded-2xl p-5 sm:p-6 w-full max-w-2xl my-auto flex flex-col gap-5 max-h-[88vh]">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
          <div className="min-w-0">
            <div className="text-xs font-medium text-cyan-300 flex items-center gap-1.5">
              <Wallet className="w-3.5 h-3.5" />
              <span className="font-mono-num truncate">
                {identity.walletAddress ?? 'Guest Session'}
              </span>
            </div>
            <h2
              id="vs-domains-heading"
              className="font-display text-2xl font-bold text-white flex items-center gap-2 mt-0.5"
            >
              <Globe className="w-6 h-6 text-cyan-400 shrink-0" />
              <span>.virtualsociety Identity &amp; Name History</span>
            </h2>
          </div>

          <button
            type="button"
            onClick={() => {
              pokoAudio.playUiClick();
              onClose();
            }}
            aria-label="Close domain manager"
            className="vs-btn-secondary w-9 h-9 rounded-lg flex items-center justify-center cursor-pointer shrink-0"
          >
            <X className="w-4 h-4 text-slate-300" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto vs-scroll flex flex-col gap-5 pr-1">
          {/* Active Assigned Name Summary */}
          <div className="rounded-xl bg-slate-900/90 border border-cyan-500/35 p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs text-slate-400">
                Active Assigned Player Name
              </div>
              <div className="flex items-center gap-2 mt-0.5 min-w-0">
                {identity.domainVerified && (
                  <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0" />
                )}
                <span className="font-display text-2xl font-bold text-white break-words">
                  {identity.displayName}
                </span>
              </div>
              <div className="text-xs text-slate-400 font-mono-num mt-0.5 break-words">
                {identity.domain
                  ? `Attached from ${identity.domain} · Ranked Domain Leaderboard Eligible`
                  : 'No .virtualsociety domain attached yet · Casual play only'}
              </div>
            </div>

            {identity.domain && (
              <a
                href={`https://${extractDomainLabel(identity.domain)}.virtualsociety.top`}
                target="_blank"
                rel="noopener noreferrer"
                className="vs-btn-secondary px-3 py-2 rounded-lg text-xs font-semibold text-cyan-300 flex items-center gap-1.5 min-w-0 max-w-full"
              >
                <span className="truncate">
                  {extractDomainLabel(identity.domain)}.virtualsociety.top
                </span>
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
              </a>
            )}
          </div>

          <div className="rounded-lg bg-slate-900/80 border border-slate-800 px-3.5 py-2 text-[11px] text-slate-300 flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-cyan-300">
              Polygon Chain Supported Currently · More Coming Soon
            </span>
            <a
              href={FREENAME_OPENSEA_COLLECTION_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="font-mono-num text-slate-400 hover:text-cyan-300 inline-flex items-center gap-1"
            >
              <span>
                Freename Collection ({FREENAME_POLYGON_CONTRACT.slice(0, 6)}...
                {FREENAME_POLYGON_CONTRACT.slice(-4)})
              </span>
              <ExternalLink className="w-3 h-3 shrink-0" />
            </a>
          </div>

          {feedback && (
            <div
              className={`rounded-lg px-3.5 py-2.5 text-xs border ${
                feedback.kind === 'success'
                  ? 'bg-emerald-950/70 border-emerald-500/40 text-emerald-200'
                  : 'bg-rose-950/70 border-rose-500/40 text-rose-200'
              }`}
            >
              {feedback.text}
            </div>
          )}

          {!isWalletUser ? (
            <div className="rounded-xl bg-slate-900/80 border border-slate-800 p-4 text-xs text-slate-300 leading-relaxed">
              Sign in with your Web3 wallet from the Lobby to attach your{' '}
              <strong className="text-cyan-300">.virtualsociety</strong> Freename
              domains, switch between multiple names you own, and qualify for the
              official Domain-Owner Ranked Leaderboard.
            </div>
          ) : (
            <>
              {/* Owned Domains Picker */}
              <section className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="font-display text-base font-bold text-white">
                      Verified .virtualsociety Domains on This Wallet (
                      {identity.ownedDomains.length})
                    </h3>
                    <span className="text-[11px] text-slate-400">
                      Each switch verifies live Polygon ownership &amp; logs to history
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={handleSyncPolygon}
                    className="vs-btn-secondary px-3 py-1.5 rounded-lg text-xs font-semibold text-cyan-300 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${busyAction === 'sync' ? 'animate-spin' : ''}`}
                    />
                    <span>{busyAction === 'sync' ? 'Syncing...' : 'Sync Polygon'}</span>
                  </button>
                </div>

                {identity.ownedDomains.length === 0 ? (
                  <div className="rounded-xl bg-slate-950/75 border border-slate-800 p-4 text-xs text-slate-400">
                    No verified .virtualsociety domains are linked to this wallet
                    yet. Sync your Polygon wallet or verify one below.
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {identity.ownedDomains.map((dom) => {
                      const isActive = identity.domain === dom.domain;
                      const isSelecting = busyAction === `select:${dom.domain}`;
                      return (
                        <div
                          key={dom.domain}
                          className={`rounded-xl px-4 py-3 border flex flex-wrap items-center justify-between gap-3 ${
                            isActive
                              ? 'bg-cyan-500/12 border-cyan-400/50'
                              : 'bg-slate-950/75 border-slate-800'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
                              <span className="font-display text-base font-bold text-white break-words">
                                {dom.name}
                              </span>
                              <span className="text-xs font-mono-num text-slate-400 break-all">
                                ({dom.domain})
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-400 font-mono-num mt-0.5">
                              {dom.network} · Verified{' '}
                              {formatDateTime(dom.verifiedAt)}
                            </div>
                          </div>

                          {isActive ? (
                            <span className="text-xs font-semibold text-emerald-400 flex items-center gap-1 whitespace-nowrap">
                              <Check className="w-4 h-4" />
                              <span>Active Name</span>
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() => handleSelectDomain(dom.domain)}
                              className="vs-btn-primary px-3.5 py-1.5 rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap disabled:opacity-50"
                            >
                              {isSelecting
                                ? 'Switching...'
                                : `Use "${dom.name}"`}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Verify & Attach Another Domain */}
              <section className="rounded-xl bg-slate-950/75 border border-slate-800 p-4 flex flex-col gap-2.5">
                <div>
                  <h3 className="font-display text-sm font-bold text-white">
                    Verify &amp; Attach Another .virtualsociety Domain
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Own multiple domains on this wallet? Verify them via Freename
                    to switch your active name anytime.
                  </p>
                </div>

                <form
                  onSubmit={handleAddDomain}
                  className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2"
                >
                  <input
                    type="text"
                    value={newDomainInput}
                    onChange={(e) => setNewDomainInput(e.target.value)}
                    placeholder="e.g. corporates.virtualsociety"
                    className="flex-1 h-10 rounded-lg bg-slate-900 border border-slate-700 focus:border-cyan-400 focus:outline-none px-3 text-sm text-white placeholder:text-slate-500 font-mono-num"
                  />
                  <button
                    type="submit"
                    disabled={busyAction !== null || !newDomainInput.trim()}
                    className="vs-btn-primary h-10 px-4 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50"
                  >
                    <Plus className="w-4 h-4" />
                    <span>
                      {busyAction === 'add'
                        ? 'Verifying...'
                        : 'Verify & Attach'}
                    </span>
                  </button>
                </form>

                {previewLabel && (
                  <div className="text-xs text-slate-300">
                    Assigned player name preview:{' '}
                    <strong className="text-cyan-300 font-mono-num">
                      {previewLabel}
                    </strong>
                  </div>
                )}
              </section>

              {/* Permanent Public Name History */}
              <section className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-display text-base font-bold text-white flex items-center gap-2">
                    <History className="w-4 h-4 text-violet-400" />
                    <span>
                      Public Name History ({historyNewestFirst.length})
                    </span>
                  </h3>
                  <span className="text-[11px] text-slate-400">
                    Permanently recorded &amp; visible on the Leaderboard
                  </span>
                </div>

                {historyNewestFirst.length === 0 ? (
                  <div className="rounded-xl bg-slate-950/75 border border-slate-800 p-4 text-xs text-slate-400">
                    No .virtualsociety name assignments recorded for this wallet
                    yet.
                  </div>
                ) : (
                  <div className="rounded-xl bg-slate-950/75 border border-slate-800 divide-y divide-slate-800/80">
                    {historyNewestFirst.map((entry, idx) => (
                      <div
                        key={`${entry.domain}-${entry.assignedAt}-${idx}`}
                        className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <Clock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                          <span className="font-bold text-white break-words">
                            {entry.name}
                          </span>
                          <span className="font-mono-num text-slate-400 break-all">
                            {entry.domain}
                          </span>
                        </div>
                        <div className="font-mono-num text-[11px] text-slate-400 flex items-center gap-2">
                          <span>Assigned {formatDateTime(entry.assignedAt)}</span>
                          <span aria-hidden="true">·</span>
                          {entry.switchedOutAt === null ? (
                            <span className="text-emerald-400 font-semibold">
                              Active Now
                            </span>
                          ) : (
                            <span>
                              Switched {formatDateTime(entry.switchedOutAt)}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 pt-2 border-t border-slate-800">
          <a
            href={FREENAME_DISCOVER_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-1"
          >
            <span>Register more .virtualsociety names on Freename</span>
            <ExternalLink className="w-3 h-3" />
          </a>
          <button
            type="button"
            onClick={() => {
              pokoAudio.playUiClick();
              onClose();
            }}
            className="vs-btn-secondary px-5 py-2 rounded-xl text-sm font-semibold text-white cursor-pointer whitespace-nowrap"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};

import React, { useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  Globe,
  History,
  Maximize2,
  MessageSquare,
  Minimize2,
  ShieldCheck,
  Trophy,
  User,
  Volume2,
  VolumeX,
  Wallet,
  Zap,
} from 'lucide-react';
import { pokoAudio } from '../game/audio';
import { getLevelConfig } from '../game/proceduralCity';
import { useFullscreen } from '../game/useFullscreen';
import { useIsTouchDevice } from '../game/useIsTouchDevice';
import {
  FreenameResolutionResult,
  RemotePlayerState,
  StorageStatus,
  Web3Identity,
  WsConnectionStatus,
} from '../web3/types';
import {
  extractDomainLabel,
  FREENAME_DISCOVER_URL,
  FREENAME_OPENSEA_COLLECTION_URL,
  FREENAME_POLYGON_CONTRACT,
  freenameSearchUrl,
  getWalletProviderName,
  hasInjectedWallet,
  normalizeDomainInput,
  resolveVirtualSocietyDomain,
  signInAsGuest,
  signInWithWeb3Wallet,
} from '../web3/walletClient';

const LOBBY_CONTROLS: ReadonlyArray<{ keys: string; label: string }> = [
  { keys: 'W / ↑', label: 'Drive' },
  { keys: 'A / D', label: 'Steer' },
  { keys: 'S / ↓', label: 'Brake' },
  { keys: 'Space', label: 'Drop' },
  { keys: 'Shift', label: 'Boost' },
  { keys: 'C', label: 'Chat' },
  { keys: 'L', label: 'Leaderboard' },
];

const TOUCH_CONTROLS: ReadonlyArray<{ keys: string; label: string }> = [
  { keys: 'Hold GAS', label: 'Drive' },
  { keys: 'LEFT / RIGHT', label: 'Steer' },
  { keys: 'BRAKE', label: 'Stop' },
  { keys: 'BOOST', label: 'Turbo' },
  { keys: 'DELIVER', label: 'Tap Banner' },
  { keys: 'Touch Buttons', label: 'Horn · Chat · Ranks' },
];

interface TitleOverlayProps {
  selectedLevel: number;
  highestUnlockedLevel: number;
  muted: boolean;
  identity: Web3Identity | null;
  onlinePlayers: RemotePlayerState[];
  wsStatus: WsConnectionStatus;
  storageStatus?: StorageStatus;
  onIdentityChange: (identity: Web3Identity | null) => void;
  onSelectLevel: (lvl: number) => void;
  onStart: () => void;
  onToggleMute: () => void;
  onOpenLeaderboard: () => void;
  onOpenChat: () => void;
  onOpenDomains: () => void;
}

export const TitleOverlay: React.FC<TitleOverlayProps> = ({
  selectedLevel,
  highestUnlockedLevel,
  muted,
  identity,
  onlinePlayers,
  wsStatus,
  storageStatus = 'ok',
  onIdentityChange,
  onSelectLevel,
  onStart,
  onToggleMute,
  onOpenLeaderboard,
  onOpenChat,
  onOpenDomains,
}) => {
  const [domainInput, setDomainInput] = useState<string>(
    identity?.domain ?? '',
  );
  const [guestHandle, setGuestHandle] = useState<string>('');
  const [showGuestForm, setShowGuestForm] = useState<boolean>(false);
  const [loadingAuth, setLoadingAuth] = useState<boolean>(false);
  const [loadingLookup, setLoadingLookup] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [lookupResult, setLookupResult] =
    useState<FreenameResolutionResult | null>(null);

  const {
    supported: fullscreenSupported,
    isFullscreen,
    toggleFullscreen,
  } = useFullscreen();

  const isTouchDevice = useIsTouchDevice();
  const walletAvailable = hasInjectedWallet();
  const providerName = getWalletProviderName();
  const levelCfg = getLevelConfig(selectedLevel);
  const maxSelectable = Math.max(4, highestUnlockedLevel);
  const onlineCount = onlinePlayers.length + (identity ? 1 : 0);
  const isVerifiedUser = Boolean(identity?.domainVerified);
  const verifiedOpponentsInDistrict = onlinePlayers.filter(
    (p) =>
      p.roomLevel === selectedLevel &&
      p.domainVerified &&
      (!identity || p.id !== identity.id),
  );
  const isRankedMatchAvailable =
    isVerifiedUser && verifiedOpponentsInDistrict.length > 0;

  const handleLookupDomain = async () => {
    const cleaned = normalizeDomainInput(domainInput);
    if (!cleaned) {
      setAuthError('Enter a name like neo.virtualsociety to look up on Freename.');
      return;
    }
    setAuthError(null);
    setStatusNote(null);
    setLoadingLookup(true);
    try {
      const res = await resolveVirtualSocietyDomain(cleaned);
      setLookupResult(res);
      setDomainInput(res.domain);
    } catch (err) {
      setAuthError(
        err instanceof Error ? err.message : 'Domain lookup failed.',
      );
    } finally {
      setLoadingLookup(false);
    }
  };

  const handleWalletSignIn = async () => {
    setAuthError(null);
    setStatusNote(null);
    setLoadingAuth(true);
    try {
      const { identity: nextIdentity, resolutionNote } =
        await signInWithWeb3Wallet(domainInput);
      onIdentityChange(nextIdentity);
      if (resolutionNote) setStatusNote(resolutionNote);
      pokoAudio.playStartChime();
    } catch (err) {
      setAuthError(
        err instanceof Error ? err.message : 'Wallet sign-in cancelled or failed.',
      );
    } finally {
      setLoadingAuth(false);
    }
  };

  const handleGuestSignIn = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setAuthError(null);
    setStatusNote(null);
    setLoadingAuth(true);
    try {
      const nextIdentity = await signInAsGuest(guestHandle);
      onIdentityChange(nextIdentity);
      setShowGuestForm(false);
      pokoAudio.playUiClick();
    } catch (err) {
      setAuthError(
        err instanceof Error ? err.message : 'Could not create guest pass.',
      );
    } finally {
      setLoadingAuth(false);
    }
  };

  const handleEnterCity = async () => {
    pokoAudio.playUiClick();
    if (!identity) {
      // Auto-create an instant guest pass if they press Enter City without signing in yet
      try {
        const guest = await signInAsGuest('');
        onIdentityChange(guest);
      } catch {
        // Proceed even if offline
      }
    }
    onStart();
  };

  return (
    <div
      className="fixed inset-0 z-20 flex flex-col justify-between p-4 sm:p-6 bg-[#050812]/80 overflow-y-auto vs-scroll"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vs-lobby-heading"
    >
      {/* Top Bar: Clean 3-Zone VirtualSociety.top Contract */}
      <header className="w-full max-w-6xl mx-auto flex items-center justify-between gap-3 sm:gap-6 py-1">
        <a
          href="https://virtualsociety.top"
          target="_blank"
          rel="noopener noreferrer"
          className="font-display text-base sm:text-xl font-bold tracking-tight text-white flex items-center gap-2 min-w-0 shrink hover:text-cyan-300 transition-colors"
        >
          <span className="w-7 h-7 rounded-lg bg-gradient-to-br from-cyan-400 to-violet-600 flex items-center justify-center text-xs font-bold text-slate-950 shrink-0">
            VS
          </span>
          <span className="truncate">
            VirtualSociety<span className="text-cyan-400">.top</span>
          </span>
        </a>

        <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-300">
          <button
            type="button"
            onClick={() => {
              pokoAudio.playUiClick();
              onOpenLeaderboard();
            }}
            className="hover:text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            Leaderboard
          </button>
          <button
            type="button"
            onClick={() => {
              pokoAudio.playUiClick();
              onOpenChat();
            }}
            className="hover:text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            Community Chat
          </button>
          <a
            href={FREENAME_DISCOVER_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-white transition-colors whitespace-nowrap shrink-0 flex items-center gap-1"
          >
            <span>Freename TLD</span>
            <ExternalLink className="w-3.5 h-3.5 opacity-70" />
          </a>
          <a
            href="https://virtualsociety.top"
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-white transition-colors whitespace-nowrap shrink-0 flex items-center gap-1"
          >
            <span>Gateway</span>
            <ExternalLink className="w-3.5 h-3.5 opacity-70" />
          </a>
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          {fullscreenSupported && (
            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                pokoAudio.playUiClick();
                toggleFullscreen();
              }}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
              aria-pressed={isFullscreen}
              className="vs-btn-secondary w-10 h-10 rounded-lg flex items-center justify-center cursor-pointer"
            >
              {isFullscreen ? (
                <Minimize2 className="w-4 h-4 text-cyan-300" />
              ) : (
                <Maximize2 className="w-4 h-4 text-slate-300" />
              )}
            </button>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleMute();
            }}
            aria-label={muted ? 'Unmute audio' : 'Mute audio'}
            className="vs-btn-secondary w-10 h-10 rounded-lg flex items-center justify-center cursor-pointer"
          >
            {muted ? (
              <VolumeX className="w-4 h-4 text-slate-300" />
            ) : (
              <Volume2 className="w-4 h-4 text-cyan-300" />
            )}
          </button>
        </div>
      </header>

      {/* Center Lobby Panel */}
      <div className="w-full max-w-5xl mx-auto my-auto py-4 grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        {/* Left Column: Hero Identity & Live Multiplayer Arena Entry */}
        <section className="lg:col-span-7 vs-panel rounded-2xl p-4 sm:p-7 flex flex-col justify-between gap-6 min-w-0">
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-400">
              <span className="text-cyan-300 font-semibold">
                .virtualsociety Freename TLD
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {wsStatus === 'connected'
                  ? `${onlineCount} Online Now`
                  : 'Connecting to Live Arena'}
              </span>
              <span aria-hidden="true">·</span>
              <span>Multiplayer 3D City</span>
            </div>

            <h1
              id="vs-lobby-heading"
              className="font-display text-3xl sm:text-4xl lg:text-[42px] font-bold text-white leading-[1.08] tracking-tight text-balance"
            >
              Race, Deliver &amp; Hang Out Across{' '}
              <span className="text-cyan-400">.virtualsociety</span>
            </h1>

            <p className="text-sm sm:text-[15px] text-slate-300 leading-relaxed max-w-xl">
              The 3D Web3 community arena for{' '}
              <span className="text-white font-semibold">virtualsociety.top</span>{' '}
              domain holders. Your{' '}
              <span className="text-cyan-300 font-mono-num">.virtualsociety</span>{' '}
              name becomes your player name (e.g.{' '}
              <span className="text-white font-mono-num">
                corporates.virtualsociety
              </span>{' '}
              → <strong className="text-cyan-300">corporates</strong>). Guests
              and free players can race casually with anyone or AI; the official
              Leaderboard exclusively ranks live matches between verified domain
              owners.
            </p>
          </div>

          {/* District / Stage Selector */}
          <div className="flex flex-col gap-2.5 border-t border-slate-800 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-300">
                Select City District Room
              </span>
              <span className="font-mono-num text-cyan-300">
                Stage {selectedLevel} · {levelCfg.districtName}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {Array.from({ length: Math.min(8, maxSelectable) }, (_, i) => i + 1).map(
                (lvl) => {
                  const active = lvl === selectedLevel;
                  const roomPlayers = onlinePlayers.filter(
                    (p) => p.roomLevel === lvl && (!identity || p.id !== identity.id),
                  );
                  const roomCount = roomPlayers.length;
                  const verifiedRoomCount = roomPlayers.filter(
                    (p) => p.domainVerified,
                  ).length;
                  return (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => {
                        pokoAudio.playUiClick();
                        onSelectLevel(lvl);
                      }}
                      className={`min-w-0 px-3 py-2 rounded-lg text-left transition-colors cursor-pointer border ${
                        active
                          ? 'bg-cyan-500/18 border-cyan-400 text-white'
                          : 'bg-slate-900/80 border-slate-800 text-slate-300 hover:border-slate-600'
                      }`}
                    >
                      <div className="font-display text-sm font-bold truncate">
                        District {lvl}
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono-num truncate">
                        {verifiedRoomCount > 0
                          ? `${verifiedRoomCount} verified · ${roomCount} live`
                          : roomCount > 0
                            ? `${roomCount} live`
                            : 'Open room'}
                      </div>
                    </button>
                  );
                },
              )}
            </div>

            <div
              data-testid="lobby-district-match-status"
              className={`rounded-lg px-3 py-2 text-xs border flex items-center gap-2 ${
                isRankedMatchAvailable
                  ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-200'
                  : 'bg-slate-900/80 border-slate-800 text-slate-300'
              }`}
            >
              <ShieldCheck
                className={`w-4 h-4 shrink-0 ${
                  isRankedMatchAvailable
                    ? 'text-emerald-400'
                    : 'text-slate-400'
                }`}
              />
              <span>
                {!isVerifiedUser ? (
                  <strong className="text-slate-200">
                    Casual run — sign in with a verified{' '}
                    <span className="font-mono-num">.virtualsociety</span>{' '}
                    domain to rank.
                  </strong>
                ) : verifiedOpponentsInDistrict.length > 0 ? (
                  <>
                    <strong className="text-emerald-300">
                      Ranked match available
                    </strong>{' '}
                    — {verifiedOpponentsInDistrict.length} other verified{' '}
                    <span className="font-mono-num">.virtualsociety</span>{' '}
                    {verifiedOpponentsInDistrict.length === 1 ? 'owner' : 'owners'}{' '}
                    in District {selectedLevel} right now (current live snapshot; not guaranteed).
                  </>
                ) : (
                  <>
                    <strong className="text-slate-200">
                      Casual run — no verified opponent in this district
                    </strong>{' '}
                    right now (current live snapshot; updates if a verified owner joins).
                  </>
                )}
              </span>
            </div>
          </div>

          {/* Primary Play & Community Actions */}
          <div className="flex flex-col gap-3">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
              <button
                type="button"
                data-start="true"
                onClick={handleEnterCity}
                className="vs-btn-primary flex-1 min-w-0 min-h-13 h-auto py-2.5 px-4 sm:px-6 rounded-xl font-display text-base sm:text-lg font-bold tracking-wide flex items-center justify-center gap-2.5 cursor-pointer text-center"
              >
                <Zap className="w-5 h-5 shrink-0" />
                <span className="min-w-0 break-words leading-snug">
                  {identity
                    ? `Enter Arena as ${identity.displayName}`
                    : 'Enter VirtualSociety Arena'}
                </span>
              </button>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    pokoAudio.playUiClick();
                    onOpenLeaderboard();
                  }}
                  className="vs-btn-secondary h-13 px-4 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap flex-1 sm:flex-none"
                >
                  <Trophy className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>Rankings</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    pokoAudio.playUiClick();
                    onOpenChat();
                  }}
                  className="vs-btn-secondary h-13 px-4 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap flex-1 sm:flex-none"
                >
                  <MessageSquare className="w-4 h-4 text-cyan-400 shrink-0" />
                  <span>Chat</span>
                </button>
              </div>
            </div>

            {/* Labeled Controls Panel with Key Caps (Keyboard on desktop, Touch on coarse/touch devices) */}
            <div
              className="rounded-xl bg-slate-900/80 border border-slate-800 px-3.5 py-2.5 flex flex-col gap-2"
              data-testid="lobby-controls-panel"
            >
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                {isTouchDevice ? 'Touch Controls' : 'Controls'}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-slate-300">
                {(isTouchDevice ? TOUCH_CONTROLS : LOBBY_CONTROLS).map((ctrl) => (
                  <span
                    key={ctrl.label}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <kbd className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] font-mono-num font-semibold text-cyan-300">
                      {ctrl.keys}
                    </kbd>
                    <span>{ctrl.label}</span>
                  </span>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Right Column: Web3 Wallet Sign-In & Freename .virtualsociety Verification */}
        <section className="lg:col-span-5 vs-panel rounded-2xl p-4 sm:p-6 flex flex-col justify-between gap-5 min-w-0">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <div>
                <h2 className="font-display text-xl font-bold text-white">
                  Citizen Wallet Sign-In
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Attach your Freename{' '}
                  <span className="text-cyan-300 font-mono-num">
                    .virtualsociety
                  </span>{' '}
                  domain to claim your assigned name, switch owned names with
                  recorded history, and enter Ranked Domain Matches.
                </p>
              </div>
              <div className="rounded-lg bg-slate-900/80 border border-slate-800 px-3 py-2 text-[11px] text-slate-300 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <span className="font-semibold text-cyan-300">
                  Polygon Chain Supported Currently · More Coming Soon
                </span>
                <a
                  href={FREENAME_OPENSEA_COLLECTION_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-mono-num text-slate-400 hover:text-cyan-300 inline-flex items-center gap-1"
                  title={`Official Freename Domains Collection (${FREENAME_POLYGON_CONTRACT})`}
                >
                  <span>
                    {FREENAME_POLYGON_CONTRACT.slice(0, 6)}...
                    {FREENAME_POLYGON_CONTRACT.slice(-4)}
                  </span>
                  <ExternalLink className="w-3 h-3 shrink-0" />
                </a>
              </div>
            </div>

            {identity ? (
              <div className="rounded-xl bg-slate-900/90 border border-cyan-500/35 p-4 flex flex-col gap-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      {identity.domainVerified ? (
                        <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                      ) : identity.walletAddress ? (
                        <Wallet className="w-4 h-4 text-cyan-400 shrink-0" />
                      ) : (
                        <User className="w-4 h-4 text-slate-400 shrink-0" />
                      )}
                      <span className="font-display text-lg font-bold text-white truncate">
                        {identity.displayName}
                      </span>
                    </div>
                    <div className="text-xs text-slate-400 mt-0.5 font-mono-num break-words">
                      {identity.domainVerified
                        ? `${identity.domain} · ${identity.domainNetwork ?? 'Freename'}`
                        : identity.walletAddress
                          ? `${identity.walletAddress.slice(0, 8)}...${identity.walletAddress.slice(-6)} · Casual Wallet (No Domain)`
                          : 'Guest Session · Casual Play Only (Unranked)'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      pokoAudio.playUiClick();
                      onIdentityChange(null);
                      setStatusNote(null);
                    }}
                    className="text-xs font-semibold text-slate-400 hover:text-white cursor-pointer whitespace-nowrap"
                  >
                    Switch
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs border-t border-slate-800 pt-2.5 text-slate-300">
                  <span>
                    Leaderboard:{' '}
                    <strong
                      className={
                        identity.domainVerified
                          ? 'text-emerald-400'
                          : 'text-slate-400'
                      }
                    >
                      {identity.domainVerified
                        ? 'Ranked Eligible (1.25x)'
                        : 'Casual Only'}
                    </strong>
                  </span>
                  {identity.walletAddress && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-num text-cyan-300">
                        {identity.ownedDomains.length}{' '}
                        {identity.ownedDomains.length === 1
                          ? 'Domain'
                          : 'Domains'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-num text-slate-300">
                        {identity.nameHistory.length} History
                      </span>
                    </>
                  )}
                </div>

                {identity.walletAddress && (
                  <button
                    type="button"
                    onClick={() => {
                      pokoAudio.playUiClick();
                      onOpenDomains();
                    }}
                    className="vs-btn-secondary w-full py-2 px-3 rounded-lg text-xs font-semibold text-cyan-300 flex items-center justify-center gap-2 cursor-pointer text-center whitespace-normal leading-snug"
                  >
                    <History className="w-3.5 h-3.5 shrink-0" />
                    <span>Manage .virtualsociety Domains &amp; Name History</span>
                  </button>
                )}

                {identity.domain && (
                  <a
                    href={`https://${extractDomainLabel(identity.domain)}.virtualsociety.top`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-cyan-300 hover:text-cyan-200 flex items-center gap-1.5 font-mono-num min-w-0"
                  >
                    <Globe className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">
                      {extractDomainLabel(identity.domain)}.virtualsociety.top
                    </span>
                    <ExternalLink className="w-3 h-3 shrink-0" />
                  </a>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-3.5">
                {/* Freename .virtualsociety Domain Field + Live Resolver */}
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="vs-domain-input"
                    className="text-xs font-semibold text-slate-300"
                  >
                    Your .virtualsociety Domain (optional — auto-checked on Polygon)
                  </label>
                  <div className="flex items-stretch gap-2">
                    <div className="relative flex-1 min-w-0">
                      <input
                        id="vs-domain-input"
                        type="text"
                        value={domainInput}
                        onChange={(e) => {
                          setDomainInput(e.target.value);
                          setLookupResult(null);
                        }}
                        placeholder="corporates.virtualsociety"
                        className="w-full min-w-0 h-11 rounded-lg bg-slate-950 border border-slate-700 focus:border-cyan-400 focus:outline-none px-3 text-sm text-white placeholder:text-slate-500 font-mono-num"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={loadingLookup || !domainInput.trim()}
                      onClick={handleLookupDomain}
                      className="vs-btn-secondary h-11 px-3.5 rounded-lg text-xs font-semibold cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                    >
                      {loadingLookup ? 'Checking...' : 'Check TLD'}
                    </button>
                  </div>
                  {domainInput.trim() && (
                    <div className="text-[11px] text-slate-400">
                      Assigned player name:{' '}
                      <strong className="text-cyan-300 font-mono-num">
                        {extractDomainLabel(domainInput)}
                      </strong>
                    </div>
                  )}
                </div>

                {/* Live Freename Lookup Result */}
                {lookupResult && (
                  <div className="rounded-lg bg-slate-900/90 border border-slate-700 p-3 text-xs flex flex-col gap-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono-num font-semibold text-white break-all">
                        {lookupResult.domain}
                      </span>
                      <span
                        className={
                          lookupResult.exists
                            ? 'text-emerald-400 font-semibold'
                            : lookupResult.status === 'not_found'
                              ? 'text-amber-300 font-semibold'
                              : 'text-rose-300 font-semibold'
                        }
                      >
                        {lookupResult.exists
                          ? `Minted · ${lookupResult.network ?? 'Freename'}`
                          : lookupResult.status === 'not_found'
                            ? 'Not Registered'
                            : lookupResult.status === 'unreadable'
                              ? 'Unreadable Response'
                              : 'Resolver Unreachable'}
                      </span>
                    </div>
                    {lookupResult.exists ? (
                      <div className="text-slate-400">
                        {lookupResult.ownerAddresses.length > 0
                          ? `Linked wallet: ${lookupResult.ownerAddresses[0].slice(0, 8)}...${lookupResult.ownerAddresses[0].slice(-6)}`
                          : 'On-chain domain detected. Connect owning wallet to sign in.'}
                      </div>
                    ) : lookupResult.status === 'not_found' ? (
                      <a
                        href={freenameSearchUrl(lookupResult.domain)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-cyan-300 hover:underline inline-flex items-center gap-1"
                      >
                        <span>Mint {lookupResult.domain} on Freename</span>
                        <ExternalLink className="w-3 h-3 shrink-0" />
                      </a>
                    ) : (
                      <div className="text-slate-400">
                        Freename resolver could not confirm registration status right now.
                      </div>
                    )}
                  </div>
                )}

                {/* Wallet Sign-In Button */}
                <button
                  type="button"
                  disabled={loadingAuth}
                  onClick={handleWalletSignIn}
                  className="vs-btn-primary min-h-12 h-auto py-2.5 px-4 rounded-xl text-sm font-bold flex items-center justify-center gap-2 cursor-pointer text-center disabled:opacity-60"
                >
                  <Wallet className="w-4 h-4 shrink-0" />
                  <span className="min-w-0 break-words">
                    {loadingAuth
                      ? 'Waiting for Signature...'
                      : walletAvailable
                        ? `Sign In with ${providerName}`
                        : 'Connect Web3 Wallet'}
                  </span>
                </button>

                {/* Guest Pass Toggle */}
                {!showGuestForm ? (
                  <button
                    type="button"
                    onClick={() => setShowGuestForm(true)}
                    className="vs-btn-secondary min-h-10 h-auto py-2 px-4 rounded-xl text-xs font-semibold text-slate-300 cursor-pointer text-center"
                  >
                    Continue as Guest Explorer (No Wallet Required)
                  </button>
                ) : (
                  <form
                    onSubmit={handleGuestSignIn}
                    className="flex items-stretch gap-2"
                  >
                    <input
                      type="text"
                      value={guestHandle}
                      onChange={(e) => setGuestHandle(e.target.value)}
                      placeholder="Choose handle (e.g. CyberRider)"
                      maxLength={18}
                      className="flex-1 min-w-0 h-10 rounded-lg bg-slate-950 border border-slate-700 focus:border-cyan-400 focus:outline-none px-3 text-xs text-white placeholder:text-slate-500"
                    />
                    <button
                      type="submit"
                      disabled={loadingAuth}
                      className="vs-btn-secondary h-10 px-3.5 rounded-lg text-xs font-semibold text-cyan-300 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      Join Guest
                    </button>
                  </form>
                )}
              </div>
            )}

            {storageStatus === 'read-only' && (
              <div className="rounded-lg bg-amber-950/70 border border-amber-500/40 px-3 py-2 text-xs text-amber-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                <span>
                  Server storage is currently read-only — rankings and domain history will not persist across server restarts.
                </span>
              </div>
            )}

            {statusNote && (
              <div className="rounded-lg bg-emerald-950/70 border border-emerald-500/40 px-3 py-2 text-xs text-emerald-200">
                {statusNote}
              </div>
            )}

            {authError && (
              <div className="rounded-lg bg-rose-950/70 border border-rose-500/40 px-3 py-2 text-xs text-rose-200">
                {authError}
              </div>
            )}
          </div>

          {/* Community Domain Perks Footer */}
          <div className="border-t border-slate-800 pt-3.5 flex items-center justify-between text-xs text-slate-400">
            <span>Own a .virtualsociety name?</span>
            <a
              href={FREENAME_DISCOVER_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-cyan-300 hover:text-cyan-200 font-semibold inline-flex items-center gap-1"
            >
              <span>Mint on Freename</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        </section>
      </div>

      {/* Quiet Footer */}
      <footer className="w-full max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 py-1">
        <span>VirtualSociety.top Community Space · Powered by Freename Web3 Domains</span>
        <span>Zero-Gas EIP-191 Wallet Verification</span>
      </footer>
    </div>
  );
};

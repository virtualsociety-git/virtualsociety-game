/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { CommunityChatDrawer } from './components/CommunityChatDrawer';
import { DomainManagerModal } from './components/DomainManagerModal';
import { GameCanvas } from './components/GameCanvas';
import { GameHud, MinimapSnapshot } from './components/GameHud';
import { GarageShopModal } from './components/GarageShopModal';
import { LeaderboardModal } from './components/LeaderboardModal';
import { QuestsRulesModal } from './components/QuestsRulesModal';
import { StatusModal } from './components/StatusModal';
import { TitleOverlay } from './components/TitleOverlay';
import { pokoAudio } from './game/audio';
import { getLevelConfig } from './game/proceduralCity';
import {
  SpinWheelSlice,
  VEHICLE_SPECS,
  claimQuest,
  executeLuckySpin,
  incrementQuestProgress,
  loadProgression,
  purchaseOrSelectTopper,
  purchaseOrSelectVehicle,
  saveProgression,
} from './game/progression';
import {
  GamePhase,
  HudState,
  OutcomeKind,
  ParcelKind,
  PlayerProgression,
  QuestKind,
  RunSnapshot,
  TopperId,
  VehicleId,
} from './game/types';
import { multiplayerClient } from './web3/multiplayerClient';
import {
  ChatMessage,
  LeaderboardSubmissionResult,
  RankedMatchStatus,
  RemotePlayerState,
  StorageStatus,
  Web3Identity,
  WsConnectionStatus,
} from './web3/types';
import {
  fetchCommunityStatus,
  submitLeaderboardRun,
} from './web3/walletClient';

function readInitialPhase(): GamePhase {
  if (typeof window === 'undefined') return GamePhase.Title;
  const params = new URLSearchParams(window.location.search);
  return params.get('autostart') === '1' ? GamePhase.Playing : GamePhase.Title;
}

function readInitialLevel(): number {
  if (typeof window === 'undefined') return 1;
  const params = new URLSearchParams(window.location.search);
  const parsed = Number(params.get('level'));
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

export default function App() {
  const [phase, setPhase] = useState<GamePhase>(readInitialPhase);
  const [activeLevel, setActiveLevel] = useState<number>(readInitialLevel);
  const [progression, setProgression] =
    useState<PlayerProgression>(loadProgression);
  const [highestUnlockedLevel, setHighestUnlockedLevel] = useState<number>(() => {
    const savedProg = loadProgression();
    const maxStarLvl = Object.keys(savedProg.districtStars).reduce(
      (acc, k) => Math.max(acc, Number(k) + 1),
      1,
    );
    return Math.max(1, readInitialLevel(), maxStarLvl);
  });
  const [runNonce, setRunNonce] = useState<number>(0);
  const [bestScore, setBestScore] = useState<number>(0);
  const [muted, setMuted] = useState<boolean>(false);
  const [snapshot, setSnapshot] = useState<RunSnapshot | null>(null);
  const [shopOpen, setShopOpen] = useState<boolean>(false);
  const [questsOpen, setQuestsOpen] = useState<boolean>(false);
  const [leaderboardOpen, setLeaderboardOpen] = useState<boolean>(false);
  const [domainsOpen, setDomainsOpen] = useState<boolean>(false);
  const [chatOpen, setChatOpen] = useState<boolean>(false);
  const [unreadChatCount, setUnreadChatCount] = useState<number>(0);

  // Web3 Identity (in-memory Bearer session) & Real-Time Multiplayer State
  const [identity, setIdentity] = useState<Web3Identity | null>(null);
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>('disconnected');
  const [onlinePlayers, setOnlinePlayers] = useState<RemotePlayerState[]>([]);
  const [matchStatus, setMatchStatus] = useState<RankedMatchStatus | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [localEmote, setLocalEmote] = useState<{
    emoji: string;
    expiresAt: number;
  } | null>(null);
  const [submissionResult, setSubmissionResult] =
    useState<LeaderboardSubmissionResult | null>(null);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [submittingResult, setSubmittingResult] = useState<boolean>(false);
  const [storageStatus, setStorageStatus] = useState<StorageStatus>('ok');
  const submissionSeqRef = useRef<number>(0);

  const chatOpenRef = useRef(chatOpen);
  chatOpenRef.current = chatOpen;
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const progressionRef = useRef(progression);
  progressionRef.current = progression;
  const vehicleRef = useRef(progression.selectedVehicle);
  vehicleRef.current = progression.selectedVehicle;

  const minimapRef = useRef<MinimapSnapshot>({
    city: null,
    truckX: 0,
    truckZ: 0,
    truckYaw: Math.PI / 2,
    activeStopIndex: 1,
  });

  // Connect live WebSocket multiplayer & chat on mount
  useEffect(() => {
    multiplayerClient.setCallbacks({
      onStatusChange: (status) => setWsStatus(status),
      onPlayersChange: (players) => setOnlinePlayers(players),
      onMatchStatus: (status) => setMatchStatus(status),
      onChatHistory: (history) => setChatMessages(history),
      onChatMessage: (msg) => {
        setChatMessages((prev) => {
          if (prev.some((m) => m.id === msg.id)) return prev;
          return [...prev.slice(-99), msg];
        });
        if (!chatOpenRef.current && msg.senderId !== identityRef.current?.id) {
          setUnreadChatCount((c) => Math.min(99, c + 1));
        }
      },
    });
    multiplayerClient.connect(null, activeLevel);
    fetchCommunityStatus()
      .then((st) => {
        if (st.storage === 'read-only' || st.storage === 'ok') {
          setStorageStatus(st.storage);
        }
      })
      .catch(() => {
        // Status banner defaults cleanly if unreachable before first request
      });

    return () => {
      multiplayerClient.disconnect();
    };
  }, []);

  // Re-authenticate WebSocket session whenever Web3 identity, district, or vehicle changes
  useEffect(() => {
    multiplayerClient.updateIdentity(
      identity,
      activeLevel,
      progression.selectedVehicle,
      progression.selectedTopper,
    );
  }, [
    identity,
    activeLevel,
    progression.selectedVehicle,
    progression.selectedTopper,
  ]);

  // Clear wallet session automatically if user switches accounts inside MetaMask/Rabby/Coinbase Wallet
  useEffect(() => {
    const eth = typeof window !== 'undefined' ? window.ethereum : undefined;
    if (!eth?.on) return;
    const handleAccountsChanged = (accounts: unknown) => {
      const current = identityRef.current;
      if (!current?.walletAddress) return;
      const list = Array.isArray(accounts) ? (accounts as string[]) : [];
      const activeAddr = list[0]?.toLowerCase() ?? '';
      if (activeAddr !== current.walletAddress.toLowerCase()) {
        setIdentity(null);
        setDomainsOpen(false);
      }
    };
    eth.on('accountsChanged', handleAccountsChanged);
    return () => {
      eth.removeListener?.('accountsChanged', handleAccountsChanged);
    };
  }, []);

  // Clear unread chat count when opening chat
  useEffect(() => {
    if (chatOpen) {
      setUnreadChatCount(0);
    }
  }, [chatOpen]);

  // Persist progression whenever wallet coins, quests, stars, or cosmetics update
  useEffect(() => {
    saveProgression(progression);
  }, [progression]);

  const initialCfg = getLevelConfig(activeLevel);
  const initialVehSpec =
    VEHICLE_SPECS[progression.selectedVehicle] ??
    VEHICLE_SPECS[VehicleId.ClassicVan];

  const [hud, setHud] = useState<HudState>({
    level: initialCfg.level,
    districtName: initialCfg.districtName,
    atmosphere: initialCfg.atmosphere,
    deliveredCount: 0,
    totalStops: initialCfg.stopCount,
    timeRemainingSec: initialCfg.timeLimitSec,
    score: 0,
    coins: progression.coins,
    bestScore: 0,
    combo: 0,
    comboTimer: 0,
    isFever: false,
    health: initialVehSpec.maxHealth,
    maxHealth: initialVehSpec.maxHealth,
    hasBumperShield: progression.nextFreeShield,
    greenWaveTimer: 0,
    nextStopIndex: 1,
    nextCustomerName: 'Maya',
    nextParcelLabel: 'Matcha Pocket Tin',
    nextParcelKind: ParcelKind.Small,
    nextVipRole: 'none',
    thermalPct: 0,
    fragileIntact: true,
    nextStopAppearance: null,
    distanceToStopMeters: 24,
    bearingToStopRad: 0,
    canExpressToss: false,
    canBullseyeToss: false,
    needsBrakeForLarge: false,
    isWrongWay: false,
    wrongWayProgress: 0,
    ticketsCount: 0,
    boostReady: true,
    boostCharge: 1,
    isBoosting: false,
    isDrifting: false,
    speedKmh: 0,
    bannerEvent: null,
    countdownStage: null,
    rocketStartStatus: 'idle',
    demoActive: false,
    demoRemainingSec: 0,
  });

  // Pause simulation cleanly while Garage Shop, Quests, Leaderboard, or Domain Manager modal is open
  // (Live Chat Drawer stays non-blocking so citizens can watch the 3D city & chat!)
  const effectiveCanvasPhase =
    (shopOpen || questsOpen || leaderboardOpen || domainsOpen) &&
    phase === GamePhase.Playing
      ? GamePhase.Paused
      : phase;

  // Mirror state machine to document.body.dataset.state & sync background music loop
  useEffect(() => {
    document.body.dataset.state = effectiveCanvasPhase;
    pokoAudio.setMusicPlaying(effectiveCanvasPhase === GamePhase.Playing);
  }, [effectiveCanvasPhase]);

  const startPlaying = useCallback(
    (targetLevel?: number) => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      const nextLvl = targetLevel ?? activeLevel;
      setShopOpen(false);
      setQuestsOpen(false);
      setLeaderboardOpen(false);
      setDomainsOpen(false);
      submissionSeqRef.current += 1;
      setSubmissionResult(null);
      setSubmissionError(null);
      setSubmittingResult(false);
      document.body.dataset.state = GamePhase.Playing;
      if (targetLevel !== undefined) {
        setActiveLevel(targetLevel);
      }
      multiplayerClient.notifyRunStart(nextLvl);
      setSnapshot(null);
      setRunNonce((n) => n + 1);
      setPhase(GamePhase.Playing);
      pokoAudio.playStartChime();
      pokoAudio.setMusicPlaying(true);
      const canvas = document.querySelector('canvas');
      if (canvas instanceof HTMLElement) {
        canvas.focus();
      }
    },
    [activeLevel],
  );

  const handleRestart = useCallback(() => {
    startPlaying(activeLevel);
  }, [activeLevel, startPlaying]);

  const handleNextLevel = useCallback(() => {
    const nextLvl = (snapshot?.level ?? activeLevel) + 1;
    setHighestUnlockedLevel((prev) => Math.max(prev, nextLvl));
    startPlaying(nextLvl);
  }, [activeLevel, snapshot, startPlaying]);

  const handleToggleMute = useCallback(() => {
    const nextMuted = pokoAudio.toggleMute();
    setMuted(nextMuted);
  }, []);

  const handleAwardLiveCoins = useCallback((delta: number) => {
    if (delta <= 0) return;
    setProgression((prev) => ({
      ...prev,
      coins: prev.coins + delta,
    }));
  }, []);

  const handleQuestEvent = useCallback(
    (kind: QuestKind, amount: number = 1) => {
      setProgression((prev) => incrementQuestProgress(prev, kind, amount));
    },
    [],
  );

  const handleConsumeStartShield = useCallback(() => {
    setProgression((prev) =>
      prev.nextFreeShield ? { ...prev, nextFreeShield: false } : prev,
    );
  }, []);

  const handleSelectOrBuyVehicle = useCallback((id: VehicleId) => {
    setProgression((prev) => purchaseOrSelectVehicle(prev, id).next);
  }, []);

  const handleSelectOrBuyTopper = useCallback((id: TopperId) => {
    setProgression((prev) => purchaseOrSelectTopper(prev, id).next);
  }, []);

  const handleClaimQuest = useCallback((questId: string) => {
    setProgression((prev) => claimQuest(prev, questId));
  }, []);

  const handleSpinWheel = useCallback((): {
    slice: SpinWheelSlice | null;
    usedToken: boolean;
  } => {
    const res = executeLuckySpin(progressionRef.current);
    progressionRef.current = res.next;
    setProgression(res.next);
    return { slice: res.slice, usedToken: res.usedToken };
  }, []);

  const handleSendChat = useCallback(
    (text: string, channel: 'global' | 'district') => {
      multiplayerClient.sendChat(text, channel);
    },
    [],
  );

  const handleSendEmote = useCallback((emote: string) => {
    setLocalEmote({ emoji: emote, expiresAt: Date.now() + 3500 });
    multiplayerClient.sendEmote(emote);
  }, []);

  const submitRunToServer = useCallback(
    (snap: RunSnapshot, activeId: Web3Identity) => {
      const seq = ++submissionSeqRef.current;
      setSubmittingResult(true);
      setSubmissionError(null);
      setSubmissionResult(null);

      submitLeaderboardRun(activeId, {
        score: snap.score,
        level: snap.level,
        deliveredCount: snap.deliveredCount,
        maxCombo: snap.maxCombo,
        vehicleId: vehicleRef.current,
      })
        .then((res) => {
          if (submissionSeqRef.current !== seq) return;
          setSubmissionResult(res);
          if (res.storage === 'read-only' || res.storage === 'ok') {
            setStorageStatus(res.storage);
          }
        })
        .catch((err) => {
          if (submissionSeqRef.current !== seq) return;
          setSubmissionError(
            err instanceof Error
              ? err.message
              : 'Could not submit match result to the server.',
          );
        })
        .finally(() => {
          if (submissionSeqRef.current === seq) {
            setSubmittingResult(false);
          }
        });
    },
    [],
  );

  const handleRunFinished = useCallback(
    (snap: RunSnapshot) => {
      setSnapshot(snap);
      setBestScore((prev) => Math.max(prev, snap.score));
      setProgression((prev) => {
        const prevStars = prev.districtStars[snap.level] ?? 0;
        const nextStars = Math.max(prevStars, snap.starsEarned);
        return {
          ...prev,
          coins: prev.coins + snap.coinsEarned,
          spinTokens: prev.spinTokens + (snap.earnedSpinToken ? 1 : 0),
          districtStars:
            nextStars > prevStars
              ? { ...prev.districtStars, [snap.level]: nextStars }
              : prev.districtStars,
        };
      });
      if (snap.outcome === OutcomeKind.Victory) {
        setHighestUnlockedLevel((prev) => Math.max(prev, snap.level + 1));
      }

      // Submit run to server; only verified .virtualsociety domain-owner vs domain-owner matches update the Leaderboard
      const activeId = identityRef.current;
      if (activeId) {
        submitRunToServer(snap, activeId);
      } else {
        submissionSeqRef.current += 1;
        setSubmittingResult(false);
        setSubmissionError(null);
        setSubmissionResult({
          ranked: false,
          reason:
            'Guest and free sessions are casual only. Sign in with a verified .virtualsociety domain and play against another domain owner to rank.',
        });
      }

      setShopOpen(false);
      setQuestsOpen(false);
      pokoAudio.setMusicPlaying(false);
      document.body.dataset.state = GamePhase.GameOver;
      setPhase(GamePhase.GameOver);
    },
    [submitRunToServer],
  );

  // Global keyboard shortcuts (strictly ignored when typing inside Chat or Domain inputs!)
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if (e.repeat) return;

      if (e.code === 'Escape') {
        if (
          shopOpen ||
          questsOpen ||
          leaderboardOpen ||
          domainsOpen ||
          chatOpen
        ) {
          e.preventDefault();
          e.stopImmediatePropagation();
          pokoAudio.playUiClick();
          setShopOpen(false);
          setQuestsOpen(false);
          setLeaderboardOpen(false);
          setDomainsOpen(false);
          setChatOpen(false);
          return;
        }
      }

      if (isTypingTarget(e.target) || isTypingTarget(document.activeElement)) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }

      if (
        phase === GamePhase.GameOver &&
        !shopOpen &&
        !questsOpen &&
        !leaderboardOpen &&
        !domainsOpen &&
        !chatOpen &&
        (e.code === 'Enter' || e.code === 'Space')
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (snapshot?.outcome === OutcomeKind.Victory) {
          handleNextLevel();
        } else {
          handleRestart();
        }
        return;
      }

      if (e.code === 'KeyM') {
        handleToggleMute();
      } else if (e.code === 'KeyC') {
        pokoAudio.playUiClick();
        setChatOpen((v) => !v);
      } else if (e.code === 'KeyL') {
        pokoAudio.playUiClick();
        setShopOpen(false);
        setQuestsOpen(false);
        setDomainsOpen(false);
        setLeaderboardOpen((v) => !v);
      } else if (
        e.code === 'KeyG' &&
        (phase === GamePhase.Playing ||
          phase === GamePhase.Paused ||
          phase === GamePhase.GameOver)
      ) {
        pokoAudio.playUiClick();
        setQuestsOpen(false);
        setLeaderboardOpen(false);
        setDomainsOpen(false);
        setShopOpen((v) => !v);
      } else if (
        e.code === 'KeyJ' &&
        (phase === GamePhase.Playing || phase === GamePhase.Paused)
      ) {
        pokoAudio.playUiClick();
        setShopOpen(false);
        setLeaderboardOpen(false);
        setDomainsOpen(false);
        setQuestsOpen((v) => !v);
      } else if (
        e.code === 'KeyR' &&
        phase === GamePhase.Playing &&
        !shopOpen &&
        !questsOpen &&
        !leaderboardOpen &&
        !domainsOpen
      ) {
        handleRestart();
      }
    };
    window.addEventListener('keydown', onGlobalKey, true);
    return () => window.removeEventListener('keydown', onGlobalKey, true);
  }, [
    phase,
    activeLevel,
    snapshot,
    shopOpen,
    questsOpen,
    leaderboardOpen,
    domainsOpen,
    chatOpen,
    startPlaying,
    handleNextLevel,
    handleRestart,
    handleToggleMute,
  ]);

  const hasClaimableQuest = progression.quests.some(
    (q) => q.progress >= q.target && !q.claimed,
  );
  const hasFreeSpin = progression.spinTokens > 0;
  const syncedHud: HudState = {
    ...hud,
    coins: hud.demoActive ? hud.coins : progression.coins,
  };
  const onlineCount = onlinePlayers.length + (identity ? 1 : 0);

  return (
    <main className="relative w-full h-full overflow-hidden select-none bg-[#070b14]">
      <GameCanvas
        phase={effectiveCanvasPhase}
        activeLevel={activeLevel}
        runNonce={runNonce}
        bestScore={bestScore}
        selectedVehicle={progression.selectedVehicle}
        selectedTopper={progression.selectedTopper}
        walletCoins={progression.coins}
        startWithShield={progression.nextFreeShield}
        identity={identity}
        localEmote={localEmote}
        minimapRef={minimapRef}
        onHudUpdate={setHud}
        onPhaseChange={setPhase}
        onRunFinished={handleRunFinished}
        onAwardLiveCoins={handleAwardLiveCoins}
        onQuestEvent={handleQuestEvent}
        onConsumeStartShield={handleConsumeStartShield}
      />

      {phase === GamePhase.Title && (
        <TitleOverlay
          selectedLevel={activeLevel}
          highestUnlockedLevel={highestUnlockedLevel}
          muted={muted}
          identity={identity}
          onlinePlayers={onlinePlayers}
          wsStatus={wsStatus}
          storageStatus={storageStatus}
          onIdentityChange={setIdentity}
          onSelectLevel={(lvl) => setActiveLevel(lvl)}
          onStart={() => startPlaying(activeLevel)}
          onToggleMute={handleToggleMute}
          onOpenLeaderboard={() => setLeaderboardOpen(true)}
          onOpenChat={() => setChatOpen(true)}
          onOpenDomains={() => setDomainsOpen(true)}
        />
      )}

      {phase === GamePhase.Playing && (
        <GameHud
          hud={syncedHud}
          minimapRef={minimapRef}
          muted={muted}
          identity={identity}
          matchStatus={matchStatus}
          onlineCount={onlineCount}
          unreadChatCount={unreadChatCount}
          hasClaimableQuest={hasClaimableQuest}
          hasFreeSpin={hasFreeSpin}
          onToggleMute={handleToggleMute}
          onPause={() => {
            pokoAudio.playUiClick();
            setShopOpen(false);
            setQuestsOpen(false);
            setLeaderboardOpen(false);
            setDomainsOpen(false);
            setPhase(GamePhase.Paused);
          }}
          onOpenQuests={() => {
            pokoAudio.playUiClick();
            setShopOpen(false);
            setLeaderboardOpen(false);
            setDomainsOpen(false);
            setQuestsOpen(true);
          }}
          onOpenShop={() => {
            pokoAudio.playUiClick();
            setQuestsOpen(false);
            setLeaderboardOpen(false);
            setDomainsOpen(false);
            setShopOpen(true);
          }}
          onOpenLeaderboard={() => {
            pokoAudio.playUiClick();
            setShopOpen(false);
            setQuestsOpen(false);
            setDomainsOpen(false);
            setLeaderboardOpen(true);
          }}
          onOpenChat={() => {
            pokoAudio.playUiClick();
            setChatOpen((v) => !v);
          }}
          onOpenDomains={() => {
            pokoAudio.playUiClick();
            setShopOpen(false);
            setQuestsOpen(false);
            setLeaderboardOpen(false);
            setDomainsOpen(true);
          }}
          onRestart={handleRestart}
        />
      )}

      {!shopOpen && !questsOpen && !leaderboardOpen && !domainsOpen && (
        <StatusModal
          phase={phase}
          snapshot={snapshot}
          currentLevel={activeLevel}
          identity={identity}
          submissionResult={submissionResult}
          submissionError={submissionError}
          submittingResult={submittingResult}
          storageStatus={storageStatus}
          onRetrySubmit={() => {
            if (snapshot && identityRef.current) {
              submitRunToServer(snapshot, identityRef.current);
            }
          }}
          onResume={() => {
            document.body.dataset.state = GamePhase.Playing;
            setPhase(GamePhase.Playing);
          }}
          onRestart={handleRestart}
          onNextLevel={handleNextLevel}
          onOpenShop={() => {
            pokoAudio.playUiClick();
            setShopOpen(true);
          }}
          onOpenLeaderboard={() => {
            pokoAudio.playUiClick();
            setLeaderboardOpen(true);
          }}
          onBackToTitle={() => {
            document.body.dataset.state = GamePhase.Title;
            setPhase(GamePhase.Title);
          }}
        />
      )}

      <GarageShopModal
        open={shopOpen}
        progression={progression}
        onSelectOrBuyVehicle={handleSelectOrBuyVehicle}
        onSelectOrBuyTopper={handleSelectOrBuyTopper}
        onSpinWheel={handleSpinWheel}
        onClose={() => setShopOpen(false)}
      />

      <QuestsRulesModal
        open={questsOpen}
        progression={progression}
        onClaimQuest={handleClaimQuest}
        onClose={() => setQuestsOpen(false)}
      />

      <LeaderboardModal
        open={leaderboardOpen}
        identity={identity}
        onlineCount={onlineCount}
        storageStatus={storageStatus}
        onClose={() => setLeaderboardOpen(false)}
      />

      <DomainManagerModal
        open={domainsOpen}
        identity={identity}
        onIdentityUpdated={setIdentity}
        onClose={() => setDomainsOpen(false)}
      />

      <CommunityChatDrawer
        open={chatOpen}
        identity={identity}
        currentLevel={activeLevel}
        messages={chatMessages}
        onlinePlayers={onlinePlayers}
        wsStatus={wsStatus}
        onSendMessage={handleSendChat}
        onSendEmote={handleSendEmote}
        onClose={() => setChatOpen(false)}
      />
    </main>
  );
}

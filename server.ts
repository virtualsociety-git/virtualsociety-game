import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { ethers } from 'ethers';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

dotenv.config();

const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const DEFAULT_FREENAME_API_BASE =
  process.env.FREENAME_API_BASE || 'https://apis.freename.io';
const DEFAULT_FREENAME_METADATA_BASE = 'https://metadata.freename.io';
export const FREENAME_POLYGON_CONTRACT =
  '0x465ea4967479a96d4490d575b5a6cc2b4a4bee65';
export const FREENAME_OPENSEA_COLLECTION_URL =
  'https://opensea.io/collection/freename-domains';
const DEFAULT_POLYGON_RPC_URLS = [
  'https://polygon-bor-rpc.publicnode.com',
  'https://1rpc.io/matic',
  'https://polygon.llamarpc.com',
];
const TLD = 'virtualsociety';
/** The owner's Freename referral: a sale through these links pays the royalty. */
const FREENAME_REFERRAL_CODE = 'analyze-alan-okay';
/**
 * No keyword typed: Freename's per-TLD page. The extension is in its route, so a
 * visitor cannot register the word on a different TLD. Keyword links go to
 * Freename's result page for that exact name, never here.
 */
const FREENAME_DISCOVER_URL = `https://freename.com/discover/${TLD}?ref=${FREENAME_REFERRAL_CODE}`;
const MAX_LEADERBOARD_ENTRIES = 200;
const DEFAULT_RECONNECT_GRACE_MS = 120_000;
const DEFAULT_MIN_RUN_DURATION_MS = 6_000;

export interface DiscoveredPolygonDomain {
  domain: string;
  name: string;
  tokenId: string;
  network: 'POLYGON';
  gatewayUrl: string;
}

export type TokenOwnerCheckResult =
  | { status: 'ok'; owner: string }
  | { status: 'not_found' }
  | { status: 'unavailable' };

export interface PolygonCollectionVerifier {
  discoverOwnedDomains(
    walletAddress: string,
    opts?: { bypassCache?: boolean },
  ): Promise<{
    status: 'ok' | 'unavailable';
    domains: DiscoveredPolygonDomain[];
  }>;
  verifyTokenOwner(
    tokenId: string,
    opts?: { bypassCache?: boolean },
  ): Promise<TokenOwnerCheckResult>;
}

export interface ServerLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface ServerOptions {
  port?: number;
  isProd?: boolean;
  dataDir?: string;
  distDir?: string;
  sessionSecret?: string;
  freenameApiBase?: string;
  freenameTimeoutMs?: number;
  polygonRpcUrls?: string[] | null;
  polygonVerifier?: PolygonCollectionVerifier | null;
  trustProxy?: boolean | number | string;
  reconnectGraceMs?: number;
  minRunDurationMs?: number;
  logger?: ServerLogger;
  mountVite?: boolean;
  frameAncestors?: string;
}

export type StorageStatus = 'ok' | 'read-only';

/**
 * Pure plausibility ceiling derived directly from src/game/rules.ts (calculateDeliveryScore)
 * and src/components/GameCanvas.tsx non-delivery bonuses.
 */
export function computeMaxPlausibleRawScore(params: {
  deliveredCount: number;
  level: number;
  maxCombo: number;
  runDurationMs?: number;
}): number {
  const safeDeliveries = Math.max(
    0,
    Math.min(30, Math.floor(Number(params.deliveredCount) || 0)),
  );
  const safeLevel = Math.max(
    1,
    Math.min(50, Math.floor(Number(params.level) || 1)),
  );
  const submittedMaxCombo = Math.max(
    0,
    Math.min(60, Math.floor(Number(params.maxCombo) || 0)),
  );

  const hasDuration =
    params.runDurationMs !== undefined && Number.isFinite(params.runDurationMs);
  const durationSec = hasDuration
    ? Math.max(0, Number(params.runDurationMs) / 1000)
    : null;
  const effectiveDeliveries =
    durationSec !== null
      ? Math.min(safeDeliveries, Math.max(1, Math.floor(durationSec / 1.2) + 2))
      : safeDeliveries;

  // Per-delivery constants from src/game/rules.ts calculateDeliveryScore():
  // - Highest kindBase + parcel-specific bonus: HotExpress = 210 + 110 (thermal) = 320
  //   (Large = 260, Fragile = 185 + 90 pristine = 275, Small = 150)
  // - Level bonus = (level - 1) * 25
  // - Toss bonus = 75, Bullseye bonus = 85, VIP bonus (Mayor w/ 0 tickets) = 120
  // -> preComboPerParcel = 320 + 75 + 85 + 120 + (level - 1) * 25 = 600 + (level - 1) * 25
  // - Each delivery advances combo by +1 (normal) or +2 (bullseye), so after i deliveries
  //   combo is at most 2 * i (and bounded by submittedMaxCombo when positive).
  // - comboMultiplier(c) = (1 + (c - 1) * 0.25) * (c >= 4 ? 1.25 : 1.0)
  // - GameCanvas.tsx also awards +150 boomerang bonus on boomerang stops.
  const preComboPerParcel = 600 + (safeLevel - 1) * 25;
  const maxReachableCombo = Math.max(
    effectiveDeliveries,
    Math.min(
      effectiveDeliveries * 2,
      submittedMaxCombo > 0 ? submittedMaxCombo : effectiveDeliveries * 2,
    ),
  );

  let deliveryPointsCap = 0;
  for (let i = 1; i <= effectiveDeliveries; i++) {
    const c = Math.min(maxReachableCombo, 2 * i);
    const isFever = c >= 4;
    const mult = (1 + (c - 1) * 0.25) * (isFever ? 1.25 : 1.0);
    deliveryPointsCap += Math.round(preComboPerParcel * mult) + 150;
  }

  // Non-delivery points in GameCanvas.tsx:
  // Rocket Start (75) + Rival Courier Zoomy Blitz (250) + Time-Left mastery (<= ~190s * 15 = 2,850)
  // + Canal Ramps (80), Green Wave (75), Espresso (65), Garage (55), Ducks (95), Hydrants (40), Near-Misses (45 each)
  const nonDeliveryBonusCap =
    durationSec !== null
      ? Math.min(6_000, 3_000 + Math.round(durationSec * 200))
      : 6_000;
  return deliveryPointsCap + nonDeliveryBonusCap;
}

interface OwnedDomainInfo {
  name: string;
  domain: string;
  network: string;
  tokenId?: string | null;
  verifiedAt: number;
  gatewayUrl: string;
}

interface DomainNameHistoryEntry {
  name: string;
  domain: string;
  assignedAt: number;
  switchedOutAt: number | null;
  network?: string | null;
}

interface WalletProfile {
  walletAddress: string; // Checksummed address
  walletKey: string; // Lowercase address
  activeDomain: string | null;
  activeName: string | null;
  ownedDomains: OwnedDomainInfo[];
  nameHistory: DomainNameHistoryEntry[];
  accentColor: string;
  updatedAt: number;
}

interface SessionPayload {
  id: string;
  displayName: string;
  walletAddress: string | null;
  domain: string | null;
  domainVerified: boolean;
  domainNetwork: string | null;
  domainTokenId: string | null;
  authKind: 'verified_domain' | 'wallet' | 'guest';
  accentColor: string;
  scoreMultiplier: number;
  exp: number;
}

interface StoredLeaderboardEntry {
  id: string;
  playerId: string;
  displayName: string;
  domain: string;
  domainVerified: true;
  walletShort: string | null;
  accentColor: string;
  bestScore: number;
  totalScore: number;
  totalDeliveries: number;
  bestCombo: number;
  highestLevel: number;
  domainMatchesPlayed: number;
  opponentsFaced: number;
  ownedDomains: string[];
  nameHistory: DomainNameHistoryEntry[];
  vehicleId: string;
  updatedAt: number;
}

interface StoredChatMessage {
  id: string;
  channel: 'global' | 'district';
  roomLevel?: number;
  senderId: string;
  senderName: string;
  domain: string | null;
  domainVerified: boolean;
  accentColor: string;
  text: string;
  kind: 'chat' | 'system' | 'milestone';
  timestamp: number;
}

interface PersistedState {
  walletProfiles: Record<string, WalletProfile>;
  leaderboard: StoredLeaderboardEntry[];
  chatHistory: StoredChatMessage[];
}

interface ActivePlayer {
  id: string;
  displayName: string;
  domain: string | null;
  domainVerified: boolean;
  walletShort: string | null;
  accentColor: string;
  roomLevel: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  speed: number;
  vehicleId: string;
  topperId: string;
  isBoosting: boolean;
  score: number;
  deliveredCount: number;
  emote: string | null;
  emoteExpiresAt: number;
  lastUpdated: number;
}

const ACCENT_PALETTE = [
  '#22d3ee', // electric cyan
  '#a78bfa', // sovereign violet
  '#34d399', // emerald trust
  '#fbbf24', // cyber gold
  '#f472b6', // neon rose
  '#38bdf8', // sky laser
];

function pickAccentColor(seedStr: string): string {
  let hash = 0;
  for (let i = 0; i < seedStr.length; i++) {
    hash = (hash * 31 + seedStr.charCodeAt(i)) >>> 0;
  }
  return ACCENT_PALETTE[hash % ACCENT_PALETTE.length];
}

function shortenWallet(addr: string | null): string | null {
  if (!addr || addr.length < 10) return null;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function normalizeVirtualSocietyDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (cleaned.endsWith(`.${TLD}.top`)) {
    cleaned = cleaned.slice(0, -4);
  } else if (!cleaned.includes('.')) {
    cleaned = `${cleaned}.${TLD}`;
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?\.virtualsociety$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

const ALLOWED_VEHICLES = new Set([
  'classic_van',
  'kei_truck',
  'vespa_trike',
  'armored_van',
]);
const ALLOWED_TOPPERS = new Set(['beacon', 'crown', 'cat_ears', 'jet_fin']);

function sanitizeVehicleId(raw: unknown): string {
  return typeof raw === 'string' && ALLOWED_VEHICLES.has(raw)
    ? raw
    : 'classic_van';
}

function sanitizeTopperId(raw: unknown): string {
  return typeof raw === 'string' && ALLOWED_TOPPERS.has(raw) ? raw : 'beacon';
}

/**
 * Extracts the assigned player name (SLD) from a .virtualsociety domain.
 * Example: "corporates.virtualsociety" -> "corporates"
 */
function extractAssignedDomainName(domain: string): string {
  return domain.replace(/\.virtualsociety$/i, '');
}

/**
 * Lightweight per-IP sliding-window HTTP rate limiter to protect public auth,
 * Freename resolution, and leaderboard endpoints from abuse/DoS.
 * Uses Express req.ip (respecting app.set('trust proxy', ...)) rather than spoofable X-Forwarded-For[0].
 */
function createHttpRateLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    if (buckets.size >= 5000) {
      for (const [k, v] of buckets.entries()) {
        if (now > v.resetAt) buckets.delete(k);
      }
      while (buckets.size >= 5000) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey === undefined) break;
        buckets.delete(oldestKey);
      }
    }
    const existing = buckets.get(ip);
    if (!existing || now > existing.resetAt) {
      buckets.set(ip, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }
    if (existing.count >= maxRequests) {
      res.status(429).json({
        error: 'Too many requests. Please wait a few seconds and try again.',
      });
      return;
    }
    existing.count += 1;
    next();
  };
}

function sanitizeChatText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

// HMAC-SHA256 stateless Bearer token helpers
function signSessionToken(payload: SessionPayload, secret: string): string {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(data)
    .digest('base64url');
  return `${data}.${sig}`;
}

function verifySessionToken(
  token: string | undefined | null,
  secret: string,
): SessionPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(data)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(data, 'base64url').toString('utf8'),
    ) as SessionPayload;
    if (!parsed || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

interface ResolvedFreenameData {
  domain: string;
  exists: boolean;
  status: 'resolved' | 'not_found' | 'unreadable' | 'unreachable';
  network?: string;
  tokenId?: string;
  tld?: string;
  sld?: string;
  records: { key: string; type: string; value: string }[];
  ownerAddresses: string[];
  gatewayUrl: string;
  source: 'freename_api' | 'fallback';
}

function loadStateFromDisk(dbFile: string, logger: ServerLogger): PersistedState {
  try {
    if (fs.existsSync(dbFile)) {
      const raw = fs.readFileSync(dbFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      const validBoard = Array.isArray(parsed.leaderboard)
        ? parsed.leaderboard
            .filter(
              (e) => e && e.domainVerified === true && typeof e.domain === 'string',
            )
            .sort(
              (a, b) =>
                b.bestScore - a.bestScore ||
                b.domainMatchesPlayed - a.domainMatchesPlayed ||
                b.totalDeliveries - a.totalDeliveries,
            )
            .slice(0, MAX_LEADERBOARD_ENTRIES)
        : [];
      return {
        walletProfiles:
          parsed.walletProfiles && typeof parsed.walletProfiles === 'object'
            ? parsed.walletProfiles
            : {},
        leaderboard: validBoard,
        chatHistory: Array.isArray(parsed.chatHistory) ? parsed.chatHistory : [],
      };
    }
  } catch (err) {
    logger.error('[VirtualSociety][STORAGE] Could not read persisted state:', err);
  }
  return {
    walletProfiles: {},
    leaderboard: [],
    chatHistory: [
      {
        id: 'sys-welcome-1',
        channel: 'global',
        senderId: 'system',
        senderName: 'VirtualSociety HQ',
        domain: 'hq.virtualsociety',
        domainVerified: true,
        accentColor: '#22d3ee',
        text: 'Welcome to VirtualSociety.top! Verified .virtualsociety domain owners receive their domain name as their player identity (e.g. corporates.virtualsociety -> corporates) and compete in live domain-owner matches for the official Leaderboard.',
        kind: 'system',
        timestamp: Date.now(),
      },
    ],
  };
}

export async function createAppServer(options: ServerOptions = {}) {
  const logger: ServerLogger = options.logger ?? console;
  const isProd = options.isProd ?? process.env.NODE_ENV === 'production';
  const port = options.port ?? DEFAULT_PORT;
  const dataDir = path.resolve(
    options.dataDir ??
      (process.env.DATA_DIR ? process.env.DATA_DIR : path.resolve(process.cwd(), 'data')),
  );
  const dbFile = path.resolve(dataDir, 'virtualsociety-state.json');
  const distPath = path.resolve(options.distDir ?? path.resolve(process.cwd(), 'dist'));
  const freenameApiBase = (options.freenameApiBase ?? DEFAULT_FREENAME_API_BASE).replace(
    /\/+$/,
    '',
  );
  const freenameTimeoutMs = options.freenameTimeoutMs ?? 5500;
  const reconnectGraceMs = options.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
  const minRunDurationMs = options.minRunDurationMs ?? DEFAULT_MIN_RUN_DURATION_MS;

  const rawSecret = options.sessionSecret ?? process.env.SESSION_SECRET ?? '';
  if (isProd && rawSecret.length < 32) {
    const errMsg =
      '[VirtualSociety][FATAL] SESSION_SECRET must be set and at least 32 characters long when NODE_ENV=production.';
    logger.error(errMsg);
    throw new Error(errMsg);
  }
  let sessionSecret = rawSecret;
  if (sessionSecret.length < 32) {
    sessionSecret = crypto.randomBytes(32).toString('hex');
    logger.warn(
      '[VirtualSociety][AUTH] SESSION_SECRET is unset or < 32 characters; using an ephemeral signing secret for development. Sessions will invalidate on restart.',
    );
  }

  let persistedState: PersistedState = loadStateFromDisk(dbFile, logger);
  let persistTimer: NodeJS.Timeout | null = null;
  let storageStatus: StorageStatus = 'ok';
  let storageErrorLogged = false;

  function persistStateNow(): boolean {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    try {
      if (!dbFile.startsWith(dataDir + path.sep)) {
        throw new Error(`State file path ${dbFile} escaped DATA_DIR ${dataDir}`);
      }
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = path.resolve(dataDir, `state.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(persistedState, null, 2), 'utf8');
      fs.renameSync(tmp, dbFile);
      storageStatus = 'ok';
      storageErrorLogged = false;
      return true;
    } catch (err) {
      storageStatus = 'read-only';
      if (!storageErrorLogged) {
        storageErrorLogged = true;
        logger.error(
          '[VirtualSociety][STORAGE] Failed to persist state to disk; operating in read-only in-memory mode:',
          err,
        );
      }
      return false;
    }
  }

  function scheduleSaveState() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistStateNow();
    }, 200);
    persistTimer.unref();
  }

  // Probe storage writability immediately at startup so read-only filesystems fail loudly on boot
  try {
    if (!dbFile.startsWith(dataDir + path.sep)) {
      throw new Error(`State file path ${dbFile} escaped DATA_DIR ${dataDir}`);
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const probe = path.resolve(dataDir, `.probe.${process.pid}.${Date.now()}`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    storageStatus = 'ok';
  } catch (err) {
    storageStatus = 'read-only';
    if (!storageErrorLogged) {
      storageErrorLogged = true;
      logger.error(
        '[VirtualSociety][STORAGE] Storage directory is not writable at boot; operating in read-only mode:',
        err,
      );
    }
  }

  function getOrCreateWalletProfile(checksumAddress: string): WalletProfile {
    const key = checksumAddress.toLowerCase();
    let profile = persistedState.walletProfiles[key];
    if (!profile) {
      profile = {
        walletAddress: checksumAddress,
        walletKey: key,
        activeDomain: null,
        activeName: null,
        ownedDomains: [],
        nameHistory: [],
        accentColor: pickAccentColor(key),
        updatedAt: Date.now(),
      };
      persistedState.walletProfiles[key] = profile;
    }
    return profile;
  }

  function revokeDomainFromProfile(profile: WalletProfile, domain: string): boolean {
    const beforeLen = profile.ownedDomains.length;
    profile.ownedDomains = profile.ownedDomains.filter((d) => d.domain !== domain);
    const wasRemoved = profile.ownedDomains.length !== beforeLen;
    const wasActive = profile.activeDomain === domain;
    if (!wasRemoved && !wasActive) return false;

    if (wasActive) {
      const now = Date.now();
      for (let i = profile.nameHistory.length - 1; i >= 0; i--) {
        if (profile.nameHistory[i].switchedOutAt === null) {
          profile.nameHistory[i].switchedOutAt = now;
          break;
        }
      }
      const fallback = profile.ownedDomains[0] ?? null;
      if (fallback) {
        profile.activeDomain = fallback.domain;
        profile.activeName = fallback.name;
        profile.accentColor = pickAccentColor(fallback.domain);
        profile.nameHistory.push({
          name: fallback.name,
          domain: fallback.domain,
          assignedAt: now,
          switchedOutAt: null,
          network: fallback.network,
        });
      } else {
        profile.activeDomain = null;
        profile.activeName = null;
        profile.accentColor = pickAccentColor(profile.walletKey);
      }
    }

    profile.updatedAt = Date.now();
    persistStateNow();
    return true;
  }

  function revokeDomainFromOtherWallets(
    domain: string,
    ownerWalletKey: string,
  ): WalletProfile[] {
    const affected: WalletProfile[] = [];
    for (const [k, otherProfile] of Object.entries(persistedState.walletProfiles)) {
      if (k === ownerWalletKey) continue;
      if (revokeDomainFromProfile(otherProfile, domain)) {
        affected.push(otherProfile);
      }
    }
    return affected;
  }

  function attachAndActivateDomain(
    profile: WalletProfile,
    domainInfo: OwnedDomainInfo,
    activate: boolean = true,
  ): { changed: boolean; previousName: string | null; revokedProfiles: WalletProfile[] } {
    const revokedProfiles = revokeDomainFromOtherWallets(
      domainInfo.domain,
      profile.walletKey,
    );

    const existingIdx = profile.ownedDomains.findIndex(
      (d) => d.domain === domainInfo.domain,
    );
    if (existingIdx >= 0) {
      profile.ownedDomains[existingIdx] = {
        ...profile.ownedDomains[existingIdx],
        network: domainInfo.network,
        tokenId: domainInfo.tokenId ?? profile.ownedDomains[existingIdx].tokenId,
        verifiedAt: domainInfo.verifiedAt,
      };
    } else {
      profile.ownedDomains.push(domainInfo);
    }

    let changed = false;
    const previousName = profile.activeName;

    if (activate && profile.activeDomain !== domainInfo.domain) {
      const now = Date.now();
      for (let i = profile.nameHistory.length - 1; i >= 0; i--) {
        if (profile.nameHistory[i].switchedOutAt === null) {
          profile.nameHistory[i].switchedOutAt = now;
          break;
        }
      }
      profile.activeDomain = domainInfo.domain;
      profile.activeName = domainInfo.name;
      profile.accentColor = pickAccentColor(domainInfo.domain);
      profile.nameHistory.push({
        name: domainInfo.name,
        domain: domainInfo.domain,
        assignedAt: now,
        switchedOutAt: null,
        network: domainInfo.network,
      });
      changed = true;
    }

    profile.updatedAt = Date.now();
    persistStateNow();
    return { changed, previousName, revokedProfiles };
  }

  function buildIdentityFromProfile(profile: WalletProfile): {
    payload: SessionPayload;
    identity: Record<string, unknown>;
  } {
    const activeOwned = profile.activeDomain
      ? profile.ownedDomains.find((d) => d.domain === profile.activeDomain) ?? null
      : null;
    const domainVerified = Boolean(activeOwned);
    const displayName =
      domainVerified && activeOwned
        ? activeOwned.name
        : shortenWallet(profile.walletAddress) ?? profile.walletAddress.slice(0, 10);

    const payload: SessionPayload = {
      id: `wallet:${profile.walletKey}`,
      displayName,
      walletAddress: profile.walletAddress,
      domain: activeOwned ? activeOwned.domain : null,
      domainVerified,
      domainNetwork: activeOwned ? activeOwned.network : null,
      domainTokenId: activeOwned ? activeOwned.tokenId ?? null : null,
      authKind: domainVerified ? 'verified_domain' : 'wallet',
      accentColor: profile.accentColor,
      scoreMultiplier: domainVerified ? 1.25 : 1.0,
      exp: Date.now() + 24 * 60 * 60 * 1000,
    };

    const token = signSessionToken(payload, sessionSecret);
    return {
      payload,
      identity: {
        ...payload,
        ownedDomains: profile.ownedDomains,
        nameHistory: profile.nameHistory,
        token,
      },
    };
  }

  const pendingNonces = new Map<
    string,
    { nonce: string; message: string; domain: string | null; expiresAt: number }
  >();

  function pruneNonces() {
    const now = Date.now();
    for (const [k, v] of pendingNonces.entries()) {
      if (now > v.expiresAt) pendingNonces.delete(k);
    }
    if (pendingNonces.size > 5000) {
      const overflow = pendingNonces.size - 4000;
      let removed = 0;
      for (const k of pendingNonces.keys()) {
        pendingNonces.delete(k);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  }

  const resolutionCache = new Map<
    string,
    { expiresAt: number; result: ResolvedFreenameData }
  >();

  function setResolutionCache(
    domain: string,
    result: ResolvedFreenameData,
    ttlMs: number,
  ) {
    if (resolutionCache.size > 2000) {
      const now = Date.now();
      for (const [k, v] of resolutionCache.entries()) {
        if (now > v.expiresAt) resolutionCache.delete(k);
      }
      if (resolutionCache.size > 2000) {
        resolutionCache.clear();
      }
    }
    resolutionCache.set(domain, {
      expiresAt: Date.now() + ttlMs,
      result,
    });
  }

  const polygonScanCache = new Map<
    string,
    { expiresAt: number; domains: DiscoveredPolygonDomain[] }
  >();

  function createDefaultPolygonVerifier(): PolygonCollectionVerifier | null {
    if (options.polygonVerifier === null || options.polygonRpcUrls === null) {
      return null;
    }
    if (options.polygonVerifier) {
      return options.polygonVerifier;
    }

    const envRpc = process.env.POLYGON_RPC_URL?.trim();
    const rpcUrls =
      options.polygonRpcUrls && options.polygonRpcUrls.length > 0
        ? options.polygonRpcUrls
        : envRpc
          ? [envRpc, ...DEFAULT_POLYGON_RPC_URLS]
          : DEFAULT_POLYGON_RPC_URLS;

    const erc721Abi = [
      'function balanceOf(address owner) view returns (uint256)',
      'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
      'function ownerOf(uint256 tokenId) view returns (address)',
      'function tokenURI(uint256 tokenId) view returns (string)',
    ];

    const POLYGON_RPC_BUDGET_MS = 3000;
    const POLYGON_DISCOVERY_BUDGET_MS = 18_000;
    const providerCache = new Map<string, ethers.JsonRpcProvider>();
    const tokenMetadataCache = new Map<
      string,
      { name?: string; itemType?: string; tld?: string }
    >();
    const tokenOwnerCache = new Map<
      string,
      { expiresAt: number; result: TokenOwnerCheckResult }
    >();

    function getProvider(rpcUrl: string): ethers.JsonRpcProvider {
      let provider = providerCache.get(rpcUrl);
      if (!provider) {
        const fetchReq = new ethers.FetchRequest(rpcUrl);
        fetchReq.timeout = 5000;
        provider = new ethers.JsonRpcProvider(fetchReq, 137, {
          staticNetwork: true,
        });
        providerCache.set(rpcUrl, provider);
      }
      return provider;
    }

    async function withRpcContractParallel<T>(
      fn: (contract: ethers.Contract) => Promise<T>,
    ): Promise<T> {
      if (rpcUrls.length === 0) {
        throw new Error('Polygon RPC unavailable');
      }

      return await new Promise<T>((resolve, reject) => {
        let settled = false;
        let remaining = rpcUrls.length;
        let lastErr: unknown = null;

        const finishResolve = (val: T) => {
          if (settled) return;
          settled = true;
          clearTimeout(budgetTimer);
          resolve(val);
        };

        const finishReject = (err: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(budgetTimer);
          reject(err);
        };

        const budgetTimer = setTimeout(() => {
          finishReject(lastErr ?? new Error('Polygon RPC timeout'));
        }, POLYGON_RPC_BUDGET_MS);
        budgetTimer.unref?.();

        for (const rpcUrl of rpcUrls) {
          let callPromise: Promise<T>;
          try {
            const contract = new ethers.Contract(
              FREENAME_POLYGON_CONTRACT,
              erc721Abi,
              getProvider(rpcUrl),
            );
            callPromise = fn(contract);
          } catch (syncErr) {
            callPromise = Promise.reject(syncErr);
          }

          callPromise.then(
            (val) => {
              finishResolve(val);
            },
            (err) => {
              if (settled) return;
              lastErr = err;
              // If ERC-721 contract reverted (e.g. non-existent tokenId), fail fast
              if (
                err &&
                typeof err === 'object' &&
                'code' in err &&
                (err as { code?: string }).code === 'CALL_EXCEPTION'
              ) {
                finishReject(err);
                return;
              }
              remaining -= 1;
              if (remaining <= 0) {
                finishReject(lastErr ?? new Error('Polygon RPC unavailable'));
              }
            },
          );
        }
      });
    }

    async function withRpcContractSequential<T>(
      fn: (contract: ethers.Contract) => Promise<T>,
    ): Promise<T> {
      if (rpcUrls.length === 0) {
        throw new Error('Polygon RPC unavailable');
      }

      const deadline = Date.now() + POLYGON_DISCOVERY_BUDGET_MS;
      let lastErr: unknown = null;

      for (const rpcUrl of rpcUrls) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          break;
        }
        let timer: NodeJS.Timeout | null = null;
        try {
          const contract = new ethers.Contract(
            FREENAME_POLYGON_CONTRACT,
            erc721Abi,
            getProvider(rpcUrl),
          );
          return await Promise.race([
            fn(contract),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                reject(new Error('Polygon discovery RPC timeout'));
              }, remainingMs);
              timer.unref?.();
            }),
          ]);
        } catch (err) {
          lastErr = err;
          if (
            err &&
            typeof err === 'object' &&
            'code' in err &&
            (err as { code?: string }).code === 'CALL_EXCEPTION'
          ) {
            throw err;
          }
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      throw lastErr ?? new Error('Polygon RPC unavailable');
    }

    async function fetchFreenameMetadata(
      tokenUri: string,
      tokenId: string,
    ): Promise<{ name?: string; itemType?: string; tld?: string } | null> {
      const cached = tokenMetadataCache.get(tokenId);
      if (cached) {
        return cached;
      }

      // Strictly validate URI origin to avoid SSRF on arbitrary off-chain URIs
      let targetUrl = `${DEFAULT_FREENAME_METADATA_BASE}/metadata/${encodeURIComponent(tokenId)}`;
      try {
        const parsed = new URL(tokenUri);
        if (
          parsed.protocol === 'https:' &&
          parsed.hostname === 'metadata.freename.io'
        ) {
          targetUrl = parsed.toString();
        }
      } catch {
        // Fallback to canonical metadata.freename.io endpoint
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      try {
        const resp = await fetch(targetUrl, {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!resp.ok) return null;
        const json = (await resp.json()) as {
          name?: string;
          asciiName?: string;
          itemType?: string;
          attributes?: { tld?: string; type?: string };
        } | null;
        if (!json) return null;
        const meta = {
          name:
            typeof json.name === 'string'
              ? json.name
              : typeof json.asciiName === 'string'
                ? json.asciiName
                : undefined,
          itemType:
            typeof json.itemType === 'string'
              ? json.itemType
              : typeof json.attributes?.type === 'string'
                ? json.attributes.type
                : undefined,
          tld:
            typeof json.attributes?.tld === 'string'
              ? json.attributes.tld
              : undefined,
        };
        if (tokenMetadataCache.size >= 5000) {
          const oldest = tokenMetadataCache.keys().next().value;
          if (oldest !== undefined) tokenMetadataCache.delete(oldest);
        }
        tokenMetadataCache.set(tokenId, meta);
        return meta;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }

    function setTokenOwnerCache(
      cacheKey: string,
      result: TokenOwnerCheckResult,
      ttlMs: number,
    ) {
      if (tokenOwnerCache.size >= 5000) {
        const now = Date.now();
        for (const [k, v] of tokenOwnerCache.entries()) {
          if (now >= v.expiresAt) tokenOwnerCache.delete(k);
        }
        if (tokenOwnerCache.size >= 5000) {
          const oldest = tokenOwnerCache.keys().next().value;
          if (oldest !== undefined) tokenOwnerCache.delete(oldest);
        }
      }
      tokenOwnerCache.set(cacheKey, {
        expiresAt: Date.now() + ttlMs,
        result,
      });
    }

    return {
      async verifyTokenOwner(
        tokenId: string,
        opts?: { bypassCache?: boolean },
      ): Promise<TokenOwnerCheckResult> {
        let parsedId: bigint;
        try {
          parsedId = BigInt(tokenId);
        } catch {
          return { status: 'not_found' };
        }
        const cacheKey = parsedId.toString();
        if (!opts?.bypassCache) {
          const cached = tokenOwnerCache.get(cacheKey);
          if (cached && Date.now() < cached.expiresAt) {
            return cached.result;
          }
        }
        try {
          const owner = (await withRpcContractParallel((c) =>
            c.ownerOf(parsedId),
          )) as string;
          if (typeof owner === 'string' && ethers.isAddress(owner)) {
            const result: TokenOwnerCheckResult = {
              status: 'ok',
              owner: owner.toLowerCase(),
            };
            setTokenOwnerCache(cacheKey, result, 60_000);
            return result;
          }
          const notFoundResult: TokenOwnerCheckResult = { status: 'not_found' };
          setTokenOwnerCache(cacheKey, notFoundResult, 10_000);
          return notFoundResult;
        } catch (err) {
          if (
            err &&
            typeof err === 'object' &&
            'code' in err &&
            (err as { code?: string }).code === 'CALL_EXCEPTION'
          ) {
            const notFoundResult: TokenOwnerCheckResult = { status: 'not_found' };
            setTokenOwnerCache(cacheKey, notFoundResult, 10_000);
            return notFoundResult;
          }
          const unavailableResult: TokenOwnerCheckResult = {
            status: 'unavailable',
          };
          setTokenOwnerCache(cacheKey, unavailableResult, 10_000);
          return unavailableResult;
        }
      },

      async discoverOwnedDomains(
        walletAddress: string,
        opts?: { bypassCache?: boolean },
      ) {
        const key = walletAddress.toLowerCase();
        if (!opts?.bypassCache) {
          const cached = polygonScanCache.get(key);
          if (cached && Date.now() < cached.expiresAt) {
            return { status: 'ok' as const, domains: cached.domains };
          }
        }

        try {
          const domains = await withRpcContractSequential(async (contract) => {
            const rawBalance = (await contract.balanceOf(walletAddress)) as bigint;
            const total = Number(rawBalance);
            if (!Number.isFinite(total) || total <= 0) {
              return [] as DiscoveredPolygonDomain[];
            }

            const scanLimit = Math.min(total, 50);
            const found: DiscoveredPolygonDomain[] = [];
            const batchSize = 4;

            for (let start = 0; start < scanLimit; start += batchSize) {
              const indices = Array.from(
                { length: Math.min(batchSize, scanLimit - start) },
                (_, idx) => start + idx,
              );
              const tokenIdResults = await Promise.allSettled(
                indices.map((i) =>
                  contract.tokenOfOwnerByIndex(walletAddress, i) as Promise<bigint>,
                ),
              );
              const tokenIds: bigint[] = [];
              for (const r of tokenIdResults) {
                if (r.status === 'fulfilled') {
                  tokenIds.push(r.value);
                }
              }
              if (tokenIds.length === 0) continue;

              const entryResults = await Promise.allSettled(
                tokenIds.map(async (tid) => {
                  const tidStr = tid.toString();
                  let uri = '';
                  if (!tokenMetadataCache.has(tidStr)) {
                    try {
                      uri = (await contract.tokenURI(tid)) as string;
                    } catch {
                      uri = '';
                    }
                  }
                  const meta = await fetchFreenameMetadata(uri, tidStr);
                  if (!meta || !meta.name) return null;
                  if (meta.itemType && meta.itemType !== 'SECOND_LEVEL_DOMAIN') {
                    return null;
                  }
                  const normalized = normalizeVirtualSocietyDomain(meta.name);
                  if (!normalized) return null;
                  if (meta.tld && meta.tld.toLowerCase() !== TLD) return null;
                  const sld = extractAssignedDomainName(normalized);
                  return {
                    domain: normalized,
                    name: sld,
                    tokenId: tidStr,
                    network: 'POLYGON' as const,
                    gatewayUrl: `https://${sld}.virtualsociety.top`,
                  };
                }),
              );
              for (const r of entryResults) {
                if (r.status === 'fulfilled' && r.value && !found.some((x) => x.domain === r.value!.domain)) {
                  found.push(r.value);
                }
              }
            }
            return found;
          });

          if (polygonScanCache.size >= 2000) {
            const oldest = polygonScanCache.keys().next().value;
            if (oldest !== undefined) polygonScanCache.delete(oldest);
          }
          polygonScanCache.set(key, {
            expiresAt: Date.now() + 25_000,
            domains,
          });
          return { status: 'ok' as const, domains };
        } catch {
          return { status: 'unavailable' as const, domains: [] };
        }
      },
    };
  }

  const polygonVerifier = createDefaultPolygonVerifier();

  async function resolveFreenameDomain(
    domain: string,
    opts?: { bypassCache?: boolean },
  ): Promise<ResolvedFreenameData> {
    if (!opts?.bypassCache) {
      const cached = resolutionCache.get(domain);
      if (cached && Date.now() < cached.expiresAt) {
        return cached.result;
      }
    }

    const sld = extractAssignedDomainName(domain);
    const gatewayUrl = `https://${sld}.virtualsociety.top`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'VirtualSociety-Web3-Arena/1.0',
    };
    if (process.env.FREENAME_API_KEY) {
      headers['x-api-key'] = process.env.FREENAME_API_KEY;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), freenameTimeoutMs);
    try {
      const resp = await fetch(
        `${freenameApiBase}/api/v1/resolver/resolve/${encodeURIComponent(domain)}`,
        { headers, signal: controller.signal },
      );

      if (resp.ok) {
        interface FreenameRecord {
          key?: string;
          type?: string;
          value?: string;
        }
        interface FreenamePayload {
          data?: {
            host?: string;
            network?: string;
            tld?: string;
            sld?: string;
            tokenId?: string;
            owner?: string;
            ownerAddress?: string;
            records?: FreenameRecord[];
          };
        }
        let json: FreenamePayload | null = null;
        try {
          json = (await resp.json()) as FreenamePayload | null;
        } catch {
          json = null;
        }

        const data = json?.data;
        if (data && (data.tokenId || data.host || (Array.isArray(data.records) && data.records.length > 0))) {
          const records = Array.isArray(data.records)
            ? data.records
                .filter((r: FreenameRecord): r is FreenameRecord & { value: string } => Boolean(r && typeof r.value === 'string'))
                .map((r) => ({
                  key: String(r.key ?? r.type ?? 'record'),
                  type: String(r.type ?? 'UNKNOWN'),
                  value: String(r.value),
                }))
            : [];

          const ownerSet = new Set<string>();
          if (typeof data.owner === 'string' && ethers.isAddress(data.owner)) {
            ownerSet.add(data.owner.toLowerCase());
          }
          if (typeof data.ownerAddress === 'string' && ethers.isAddress(data.ownerAddress)) {
            ownerSet.add(data.ownerAddress.toLowerCase());
          }
          for (const rec of records) {
            if (ethers.isAddress(rec.value)) {
              ownerSet.add(rec.value.toLowerCase());
            }
          }

          const networkUpper = (data.network ?? 'POLYGON').toUpperCase();
          const tokenId = data.tokenId ? String(data.tokenId) : undefined;

          // Authoritatively verify Polygon ERC-721 ownerOf(tokenId) against 0x465ea4967479a96d4490d575b5a6cc2b4a4bee65
          if (polygonVerifier && networkUpper === 'POLYGON' && tokenId) {
            const onChain = await polygonVerifier.verifyTokenOwner(tokenId, {
              bypassCache: opts?.bypassCache,
            });
            if (onChain.status === 'ok') {
              ownerSet.clear();
              ownerSet.add(onChain.owner);
            } else if (onChain.status === 'not_found') {
              const notFoundResult: ResolvedFreenameData = {
                domain,
                exists: false,
                status: 'not_found',
                tld: TLD,
                sld,
                records: [],
                ownerAddresses: [],
                gatewayUrl,
                source: 'freename_api',
              };
              setResolutionCache(domain, notFoundResult, 30_000);
              return notFoundResult;
            }
          }

          const result: ResolvedFreenameData = {
            domain,
            exists: true,
            status: 'resolved',
            network: networkUpper,
            tokenId,
            tld: data.tld ?? TLD,
            sld: data.sld ?? sld,
            records,
            ownerAddresses: Array.from(ownerSet),
            gatewayUrl,
            source: 'freename_api',
          };
          setResolutionCache(domain, result, 120_000);
          return result;
        }

        // HTTP 200 without expected Freename resolver fields is unreadable, NOT confirmed unregistered!
        const unreadableResult: ResolvedFreenameData = {
          domain,
          exists: false,
          status: 'unreadable',
          tld: TLD,
          sld,
          records: [],
          ownerAddresses: [],
          gatewayUrl,
          source: 'fallback',
        };
        setResolutionCache(domain, unreadableResult, 12_000);
        return unreadableResult;
      }

      if (resp.status === 404) {
        const notFoundResult: ResolvedFreenameData = {
          domain,
          exists: false,
          status: 'not_found',
          tld: TLD,
          sld,
          records: [],
          ownerAddresses: [],
          gatewayUrl,
          source: 'freename_api',
        };
        setResolutionCache(domain, notFoundResult, 30_000);
        return notFoundResult;
      }

      const unreachableResult: ResolvedFreenameData = {
        domain,
        exists: false,
        status: 'unreachable',
        tld: TLD,
        sld,
        records: [],
        ownerAddresses: [],
        gatewayUrl,
        source: 'fallback',
      };
      setResolutionCache(domain, unreachableResult, 12_000);
      return unreachableResult;
    } catch {
      const unreachableResult: ResolvedFreenameData = {
        domain,
        exists: false,
        status: 'unreachable',
        tld: TLD,
        sld,
        records: [],
        ownerAddresses: [],
        gatewayUrl,
        source: 'fallback',
      };
      setResolutionCache(domain, unreachableResult, 12_000);
      return unreachableResult;
    } finally {
      clearTimeout(timer);
    }
  }

  const app = express();
  app.disable('x-powered-by');
  if (options.trustProxy !== undefined) {
    app.set('trust proxy', options.trustProxy);
  } else if (process.env.TRUST_PROXY !== undefined && process.env.TRUST_PROXY.trim() !== '') {
    const rawTrust = process.env.TRUST_PROXY.trim().toLowerCase();
    app.set(
      'trust proxy',
      rawTrust === '1' || rawTrust === 'true'
        ? 1
        : rawTrust === '0' || rawTrust === 'false'
          ? false
          : process.env.TRUST_PROXY,
    );
  } else {
    app.set('trust proxy', isProd ? 1 : false);
  }

  const envCsp = process.env.CSP_HEADER_VALUE || '';
  const envFrameMatch = envCsp.match(/frame-ancestors\s+([^;]+)/i);
  const resolvedFrameAncestors =
    options.frameAncestors?.trim() ||
    (envFrameMatch ? envFrameMatch[1].trim() : "'none'");
  const denyFraming = resolvedFrameAncestors === "'none'";

  const cspHeader = [
    "default-src 'self'",
    isProd
      ? "script-src 'self'"
      : "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    "connect-src 'self' ws: wss:",
    `frame-ancestors ${resolvedFrameAncestors}`,
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'self'",
  ].join('; ');

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (denyFraming) {
      res.setHeader('X-Frame-Options', 'DENY');
    }
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Content-Security-Policy', cspHeader);
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  const authRateLimit = createHttpRateLimiter(30, 60_000);
  const resolveRateLimit = createHttpRateLimiter(45, 60_000);
  const domainMutateRateLimit = createHttpRateLimiter(20, 60_000);
  const leaderboardSubmitRateLimit = createHttpRateLimiter(12, 60_000);

  const activePlayers = new Map<string, ActivePlayer>();
  const socketToPlayer = new Map<
    WebSocket,
    { session: SessionPayload; playerId: string }
  >();
  const socketAlive = new Map<WebSocket, boolean>();
  const socketRateState = new Map<
    WebSocket,
    {
      lastChatAt: number;
      chatWindowStart: number;
      chatWindowCount: number;
      lastEmoteAt: number;
      stateWindowStart: number;
      stateWindowCount: number;
    }
  >();

  // Server-authoritative tracker of active runs (prevents replay / farming attacks on POST /api/leaderboard)
  const activeRuns = new Map<
    string,
    { roomLevel: number; startedAt: number; submitted: boolean }
  >();

  // Server-authoritative tracker of verified .virtualsociety opponents faced during current run
  // Key: verified playerId -> Map<opponentPlayerId, opponentDisplayName>
  const activeRunDomainOpponents = new Map<string, Map<string, string>>();

  function appendChatMessage(msg: StoredChatMessage) {
    persistedState.chatHistory.push(msg);
    if (persistedState.chatHistory.length > 100) {
      persistedState.chatHistory = persistedState.chatHistory.slice(-100);
    }
    scheduleSaveState();
  }

  function broadcastWs(payload: unknown, exclude?: WebSocket) {
    const encoded = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client !== exclude && client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  }

  function syncLeaderboardProfileMetadata(profile: WalletProfile) {
    const playerId = `wallet:${profile.walletKey}`;
    const entry = persistedState.leaderboard.find((e) => e.playerId === playerId);
    if (entry) {
      if (profile.activeDomain && profile.activeName) {
        entry.displayName = profile.activeName;
        entry.domain = profile.activeDomain;
      }
      entry.accentColor = profile.accentColor;
      entry.ownedDomains = profile.ownedDomains.map((d) => d.domain);
      entry.nameHistory = [...profile.nameHistory];
      entry.updatedAt = Date.now();
      scheduleSaveState();
    }
  }

  function syncLiveSocketPlayerProfile(
    profile: WalletProfile,
    nextSession: SessionPayload,
  ) {
    const playerId = `wallet:${profile.walletKey}`;
    const live = activePlayers.get(playerId);
    if (live) {
      live.displayName = nextSession.displayName;
      live.domain = nextSession.domain;
      live.domainVerified = nextSession.domainVerified;
      live.accentColor = nextSession.accentColor;
      live.lastUpdated = Date.now();
      // Keep any opponent display-name records up to date
      for (const oppMap of activeRunDomainOpponents.values()) {
        if (oppMap.has(playerId)) {
          if (nextSession.domainVerified) {
            oppMap.set(playerId, nextSession.displayName);
          } else {
            oppMap.delete(playerId);
          }
        }
      }
      broadcastWs({ type: 'player:state', player: live });
      evaluateRoomDomainMatchups(live.roomLevel);
    }
    for (const [sock, info] of socketToPlayer.entries()) {
      if (info.playerId === playerId) {
        socketToPlayer.set(sock, { session: nextSession, playerId });
      }
    }
  }

  // Reconnect grace timers preserve activeRuns & activeRunDomainOpponents across mid-run socket drops
  const runGraceTimers = new Map<string, NodeJS.Timeout>();

  function clearRunGraceTimer(playerId: string) {
    const existing = runGraceTimers.get(playerId);
    if (existing) {
      clearTimeout(existing);
      runGraceTimers.delete(playerId);
    }
  }

  function scheduleRunGraceCleanup(playerId: string) {
    clearRunGraceTimer(playerId);
    if (!activeRuns.has(playerId) && !activeRunDomainOpponents.has(playerId)) {
      return;
    }
    const timer = setTimeout(() => {
      runGraceTimers.delete(playerId);
      if (!activePlayers.has(playerId)) {
        activeRunDomainOpponents.delete(playerId);
        activeRuns.delete(playerId);
      }
    }, reconnectGraceMs);
    timer.unref();
    runGraceTimers.set(playerId, timer);
  }

  function detachSocketPlayer(ws: WebSocket, explicitLogout: boolean = false) {
    const bound = socketToPlayer.get(ws);
    if (!bound) return;
    const prevRoom = activePlayers.get(bound.playerId)?.roomLevel;
    socketToPlayer.delete(ws);

    let stillConnected = false;
    for (const info of socketToPlayer.values()) {
      if (info.playerId === bound.playerId) {
        stillConnected = true;
        break;
      }
    }
    if (!stillConnected) {
      activePlayers.delete(bound.playerId);
      if (explicitLogout) {
        clearRunGraceTimer(bound.playerId);
        activeRunDomainOpponents.delete(bound.playerId);
        activeRuns.delete(bound.playerId);
      } else {
        scheduleRunGraceCleanup(bound.playerId);
      }
      broadcastWs({ type: 'player:left', playerId: bound.playerId });
      if (prevRoom !== undefined) {
        evaluateRoomDomainMatchups(prevRoom);
      }
    }
  }

  /**
   * Checks verified .virtualsociety domain owners sharing a district room,
   * records live domain-owner matchups authoritatively, and pushes match status to room clients.
   */
  function evaluateRoomDomainMatchups(roomLevel: number) {
    const verifiedInRoom = Array.from(activePlayers.values()).filter(
      (p) => p.roomLevel === roomLevel && p.domainVerified,
    );

    if (verifiedInRoom.length >= 2) {
      for (const p of verifiedInRoom) {
        let opponents = activeRunDomainOpponents.get(p.id);
        if (!opponents) {
          opponents = new Map<string, string>();
          activeRunDomainOpponents.set(p.id, opponents);
        }
        for (const other of verifiedInRoom) {
          if (other.id !== p.id) {
            opponents.set(other.id, other.displayName);
          }
        }
      }
    }

    const ownerNames = verifiedInRoom.map((p) => p.displayName);
    for (const [sock, info] of socketToPlayer.entries()) {
      if (sock.readyState !== WebSocket.OPEN) continue;
      const p = activePlayers.get(info.playerId);
      if (!p || p.roomLevel !== roomLevel) continue;

      const recordedOpponents = activeRunDomainOpponents.get(p.id);
      const hasMetVerifiedOpponent =
        p.domainVerified &&
        ((recordedOpponents && recordedOpponents.size > 0) ||
          verifiedInRoom.length >= 2);

      const reason = !p.domainVerified
        ? 'Casual / Free Play — Only verified .virtualsociety domain owners compete on the Ranked Leaderboard.'
        : hasMetVerifiedOpponent
          ? `Ranked .virtualsociety Match Active (${ownerNames.length} verified owners in District ${roomLevel})`
          : 'Casual Practice — Waiting for another verified .virtualsociety domain owner in this district to make this run Ranked.';

      sock.send(
        JSON.stringify({
          type: 'room:match_status',
          status: {
            roomLevel,
            isRankedEligible: hasMetVerifiedOpponent,
            verifiedOwnersInRoom: ownerNames,
            reason,
          },
        }),
      );
    }
  }

  function extractSession(req: express.Request): SessionPayload | null {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    return verifySessionToken(authHeader.slice(7).trim(), sessionSecret);
  }

  // 1. Public Freename .virtualsociety Domain Resolver
  app.get('/api/web3/resolve/:domain', resolveRateLimit, async (req, res) => {
    const normalized = normalizeVirtualSocietyDomain(req.params.domain);
    if (!normalized) {
      res.status(400).json({
        error: 'Invalid .virtualsociety domain format (letters, numbers, hyphens only).',
      });
      return;
    }
    const resolved = await resolveFreenameDomain(normalized);
    res.json(resolved);
  });

  // 2. Request Cryptographic Sign-In Challenge Nonce (EIP-191)
  app.post('/api/auth/nonce', authRateLimit, (req, res) => {
    pruneNonces();
    const { address, domain } = req.body ?? {};
    if (typeof address !== 'string' || !ethers.isAddress(address)) {
      res.status(400).json({ error: 'Valid EVM wallet address is required.' });
      return;
    }
    const normalizedAddr = ethers.getAddress(address);
    const normalizedDomain = domain ? normalizeVirtualSocietyDomain(domain) : null;
    if (domain && !normalizedDomain) {
      res.status(400).json({
        error: 'Invalid .virtualsociety domain name. Example: corporates.virtualsociety',
      });
      return;
    }

    const nonce = crypto.randomBytes(16).toString('hex');
    const issuedAt = new Date().toISOString();
    const message = [
      'VirtualSociety.top Web3 Sign-In',
      '',
      `Wallet: ${normalizedAddr}`,
      normalizedDomain
        ? `Domain: ${normalizedDomain} (Player Name: ${extractAssignedDomainName(normalizedDomain)})`
        : 'Domain: Auto-load attached .virtualsociety domains or Wallet Free Play',
      `TLD: .${TLD} (Freename)`,
      `Nonce: ${nonce}`,
      `Issued At: ${issuedAt}`,
      '',
      'Signing this message verifies your wallet ownership with zero gas fees.',
    ].join('\n');

    pendingNonces.set(normalizedAddr.toLowerCase(), {
      nonce,
      message,
      domain: normalizedDomain,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    res.json({ nonce, message, domain: normalizedDomain });
  });

  // 3. Verify Wallet Signature + Attach & Assign .virtualsociety Domain Name (SLD)
  app.post('/api/auth/verify', authRateLimit, async (req, res) => {
    pruneNonces();
    const { address, signature, domain } = req.body ?? {};
    if (typeof address !== 'string' || !ethers.isAddress(address)) {
      res.status(400).json({ error: 'Invalid wallet address.' });
      return;
    }
    if (typeof signature !== 'string' || signature.length < 100 || signature.length > 300) {
      res.status(400).json({ error: 'Valid wallet signature is required.' });
      return;
    }

    const key = address.toLowerCase();
    const challenge = pendingNonces.get(key);
    if (!challenge || Date.now() > challenge.expiresAt) {
      res.status(401).json({ error: 'Sign-in challenge expired. Please try again.' });
      return;
    }

    let recovered: string;
    try {
      recovered = ethers.verifyMessage(challenge.message, signature);
    } catch {
      res.status(401).json({ error: 'Cryptographic signature verification failed.' });
      return;
    }

    if (recovered.toLowerCase() !== key) {
      res.status(401).json({ error: 'Signature does not match the connected wallet.' });
      return;
    }

    pendingNonces.delete(key);

    const checksumAddr = ethers.getAddress(recovered);
    const profile = getOrCreateWalletProfile(checksumAddr);
    const requestedDomain =
      challenge.domain ?? (domain ? normalizeVirtualSocietyDomain(domain) : null);

    // Helper: reconcile all .virtualsociety domains held in official Polygon Freename collection 0x465ea4...bee65
    let polygonScanOk = false;
    const discoveredPolygonDomains = new Map<string, DiscoveredPolygonDomain>();
    if (polygonVerifier) {
      const scan = await polygonVerifier.discoverOwnedDomains(checksumAddr);
      if (scan.status === 'ok') {
        polygonScanOk = true;
        for (const d of scan.domains) {
          discoveredPolygonDomains.set(d.domain, d);
        }

        // Revoke any stale Polygon domains no longer owned on-chain
        const currentPolygonDomains = profile.ownedDomains.filter(
          (d) => (d.network ?? 'POLYGON').toUpperCase() === 'POLYGON',
        );
        for (const cachedDom of currentPolygonDomains) {
          if (!discoveredPolygonDomains.has(cachedDom.domain)) {
            revokeDomainFromProfile(profile, cachedDom.domain);
          }
        }

        // Attach newly discovered Polygon .virtualsociety domains
        for (const d of scan.domains) {
          const { revokedProfiles } = attachAndActivateDomain(
            profile,
            {
              name: d.name,
              domain: d.domain,
              network: 'POLYGON',
              tokenId: d.tokenId,
              verifiedAt: Date.now(),
              gatewayUrl: d.gatewayUrl,
            },
            false,
          );
          for (const revoked of revokedProfiles) {
            syncLeaderboardProfileMetadata(revoked);
            const rebuilt = buildIdentityFromProfile(revoked);
            syncLiveSocketPlayerProfile(revoked, rebuilt.payload);
          }
        }
      }
    }

    let resolutionNote = '';

    if (requestedDomain) {
      const discoveredMatch = discoveredPolygonDomains.get(requestedDomain);
      if (discoveredMatch) {
        const { changed, previousName, revokedProfiles } = attachAndActivateDomain(
          profile,
          {
            name: discoveredMatch.name,
            domain: discoveredMatch.domain,
            network: 'POLYGON',
            tokenId: discoveredMatch.tokenId,
            verifiedAt: Date.now(),
            gatewayUrl: discoveredMatch.gatewayUrl,
          },
          true,
        );
        syncLeaderboardProfileMetadata(profile);
        for (const revoked of revokedProfiles) {
          syncLeaderboardProfileMetadata(revoked);
          const rebuilt = buildIdentityFromProfile(revoked);
          syncLiveSocketPlayerProfile(revoked, rebuilt.payload);
        }
        resolutionNote =
          changed && previousName
            ? storageStatus === 'ok'
              ? `Verified ${requestedDomain} on Polygon Freename collection! Active name switched from "${previousName}" to "${discoveredMatch.name}" (recorded in public Name History).`
              : `Verified ${requestedDomain} on Polygon! Active name switched from "${previousName}" to "${discoveredMatch.name}" for this session (server storage is read-only).`
            : storageStatus === 'ok'
              ? `Verified ${requestedDomain} on Polygon Freename collection! Assigned player name: "${discoveredMatch.name}".`
              : `Verified ${requestedDomain} on Polygon! Assigned player name: "${discoveredMatch.name}" for this session (server storage is read-only).`;
      } else {
        const resolved = await resolveFreenameDomain(requestedDomain, { bypassCache: true });
        const netUpper = (resolved.network ?? 'POLYGON').toUpperCase();
        if (resolved.exists && netUpper !== 'POLYGON') {
          res.status(403).json({
            error: `${requestedDomain} is minted on ${netUpper}. Polygon Chain is supported currently — more chains coming soon.`,
            resolved,
          });
          return;
        }
        if (resolved.exists && resolved.ownerAddresses.includes(key)) {
          const assignedName = extractAssignedDomainName(requestedDomain);
          const domainInfo: OwnedDomainInfo = {
            name: assignedName,
            domain: requestedDomain,
            network: netUpper,
            tokenId: resolved.tokenId ?? null,
            verifiedAt: Date.now(),
            gatewayUrl: resolved.gatewayUrl,
          };
          const { changed, previousName, revokedProfiles } = attachAndActivateDomain(
            profile,
            domainInfo,
            true,
          );
          syncLeaderboardProfileMetadata(profile);
          for (const revoked of revokedProfiles) {
            syncLeaderboardProfileMetadata(revoked);
            const rebuilt = buildIdentityFromProfile(revoked);
            syncLiveSocketPlayerProfile(revoked, rebuilt.payload);
          }
          resolutionNote =
            changed && previousName
              ? storageStatus === 'ok'
                ? `Verified ${requestedDomain}! Active name switched from "${previousName}" to "${assignedName}" (recorded in public Name History).`
                : `Verified ${requestedDomain}! Active name switched from "${previousName}" to "${assignedName}" for this session (server storage is read-only).`
              : storageStatus === 'ok'
                ? `Verified ${requestedDomain}! Assigned player name: "${assignedName}".`
                : `Verified ${requestedDomain}! Assigned player name: "${assignedName}" for this session (server storage is read-only).`;
        } else if (resolved.exists && resolved.ownerAddresses.length > 0) {
          res.status(403).json({
            error: `${requestedDomain} is owned by a different wallet on Polygon Freename collection. Connect the owning wallet to use this name.`,
            resolved,
          });
          return;
        } else if (resolved.exists) {
          resolutionNote = `${requestedDomain} was found on Freename, but has no matching Polygon owner record for your wallet yet. Polygon Chain is supported currently (more coming soon).`;
        } else if (resolved.status === 'not_found') {
          resolutionNote = `${requestedDomain} is not yet registered on Polygon Freename collection. Signed in for Casual Free Play.`;
        } else {
          resolutionNote = `Could not confirm ${requestedDomain} right now (${resolved.status}). Signed in for Free Play until resolver responds.`;
        }
      }
    } else if (profile.activeDomain && profile.activeName) {
      // If polygonScanOk already confirmed ownership in profile.ownedDomains, keep it; otherwise re-verify
      if (!polygonScanOk) {
        const recheck = await resolveFreenameDomain(profile.activeDomain, { bypassCache: true });
        if (
          recheck.source === 'freename_api' &&
          (!recheck.exists || !recheck.ownerAddresses.includes(key))
        ) {
          const former = profile.activeDomain;
          revokeDomainFromProfile(profile, former);
          syncLeaderboardProfileMetadata(profile);
          resolutionNote = profile.activeDomain
            ? `Ownership of ${former} changed on Polygon; switched active name to "${profile.activeName}" (${profile.activeDomain}).`
            : `Ownership of ${former} no longer resolves to this wallet. Signed in for Free Play until you verify an owned .virtualsociety domain.`;
        } else {
          resolutionNote = `Welcome back, ${profile.activeName} (${profile.activeDomain})!`;
        }
      } else {
        syncLeaderboardProfileMetadata(profile);
        resolutionNote =
          discoveredPolygonDomains.size > 1
            ? `Welcome back, ${profile.activeName}! Found ${discoveredPolygonDomains.size} .virtualsociety domains on your Polygon wallet.`
            : `Welcome back, ${profile.activeName} (${profile.activeDomain})!`;
      }
    } else if (profile.ownedDomains.length > 0) {
      // Auto-activate first verified .virtualsociety domain discovered on Polygon collection!
      const firstOwned = profile.ownedDomains[0];
      attachAndActivateDomain(profile, firstOwned, true);
      syncLeaderboardProfileMetadata(profile);
      resolutionNote =
        profile.ownedDomains.length > 1
          ? `Found ${profile.ownedDomains.length} .virtualsociety domains on Polygon Freename collection! Assigned "${firstOwned.name}" (${firstOwned.domain}) — switch names anytime in Domain Manager.`
          : `Verified ${firstOwned.domain} from Polygon Freename collection! Assigned player name: "${firstOwned.name}".`;
    } else {
      resolutionNote = polygonScanOk
        ? 'No .virtualsociety domains found on this wallet in the Polygon Freename collection. Playing in Casual Free Play mode (Polygon Chain supported currently, more coming soon).'
        : 'Wallet signed in for Free Play. Add & verify a Polygon .virtualsociety domain you own to assign your domain name and unlock Ranked Leaderboard matches.';
    }

    const { identity } = buildIdentityFromProfile(profile);
    res.json({
      identity,
      resolutionNote,
      persisted: storageStatus === 'ok',
      storage: storageStatus,
    });
  });

  // 4. Add & Verify Another .virtualsociety Domain Owned by the Signed-In Wallet (Polygon Chain Supported)
  app.post('/api/wallet/domains/add', domainMutateRateLimit, async (req, res) => {
    const session = extractSession(req);
    if (!session || !session.walletAddress) {
      res.status(401).json({
        error: 'Sign in with your Web3 wallet first to link .virtualsociety domains.',
      });
      return;
    }

    const normalized = normalizeVirtualSocietyDomain(req.body?.domain);
    if (!normalized) {
      res.status(400).json({
        error: 'Enter a valid .virtualsociety domain (e.g. corporates.virtualsociety).',
      });
      return;
    }

    const activate = req.body?.activate !== false;
    const walletKey = session.walletAddress.toLowerCase();
    const resolved = await resolveFreenameDomain(normalized, { bypassCache: true });

    let verifiedDomainInfo: OwnedDomainInfo | null = null;
    if (
      resolved.exists &&
      (resolved.network ?? 'POLYGON').toUpperCase() === 'POLYGON' &&
      resolved.ownerAddresses.includes(walletKey)
    ) {
      verifiedDomainInfo = {
        name: extractAssignedDomainName(normalized),
        domain: normalized,
        network: 'POLYGON',
        tokenId: resolved.tokenId ?? null,
        verifiedAt: Date.now(),
        gatewayUrl: resolved.gatewayUrl,
      };
    } else if (
      resolved.status === 'unreadable' ||
      resolved.status === 'unreachable' ||
      !resolved.exists
    ) {
      // Fallback directly to Polygon Freename ERC-721 collection if Freename HTTP resolver is unreachable or stale
      if (polygonVerifier) {
        const scan = await polygonVerifier.discoverOwnedDomains(
          session.walletAddress,
          { bypassCache: true },
        );
        if (scan.status === 'ok') {
          const match = scan.domains.find((d) => d.domain === normalized);
          if (match) {
            verifiedDomainInfo = {
              name: match.name,
              domain: match.domain,
              network: 'POLYGON',
              tokenId: match.tokenId,
              verifiedAt: Date.now(),
              gatewayUrl: match.gatewayUrl,
            };
          }
        }
      }
    }

    if (!verifiedDomainInfo) {
      if (resolved.status === 'unreadable' || resolved.status === 'unreachable') {
        res.status(502).json({
          error: `Could not verify ${normalized} with Freename right now (${resolved.status}). Please try again shortly.`,
          resolved,
        });
        return;
      }

      if (!resolved.exists) {
        res.status(404).json({
          error: `${normalized} is not registered or resolved on Freename yet. Mint it on Polygon at freename.com first.`,
        });
        return;
      }

      const netUpper = (resolved.network ?? 'POLYGON').toUpperCase();
      if (netUpper !== 'POLYGON') {
        res.status(403).json({
          error: `${normalized} is minted on ${netUpper}. Polygon Chain is supported currently — more chains coming soon.`,
        });
        return;
      }

      res.status(403).json({
        error:
          resolved.ownerAddresses.length > 0
            ? `${normalized} belongs to a different wallet on Polygon Freename collection. You are not authorized to attach this name.`
            : `${normalized} has no matching Polygon owner record for your wallet.`,
      });
      return;
    }

    const profile = getOrCreateWalletProfile(session.walletAddress);
    const assignedName = verifiedDomainInfo.name;
    const { changed, previousName, revokedProfiles } = attachAndActivateDomain(
      profile,
      verifiedDomainInfo,
      activate,
    );

    syncLeaderboardProfileMetadata(profile);
    const { payload, identity } = buildIdentityFromProfile(profile);
    syncLiveSocketPlayerProfile(profile, payload);

    for (const revoked of revokedProfiles) {
      syncLeaderboardProfileMetadata(revoked);
      const rebuilt = buildIdentityFromProfile(revoked);
      syncLiveSocketPlayerProfile(revoked, rebuilt.payload);
    }

    if (changed && previousName) {
      const switchMsg: StoredChatMessage = {
        id: crypto.randomUUID(),
        channel: 'global',
        senderId: payload.id,
        senderName: payload.displayName,
        domain: payload.domain,
        domainVerified: true,
        accentColor: payload.accentColor,
        text: `switched active .virtualsociety name from "${previousName}" to "${assignedName}" (${normalized}).`,
        kind: 'system',
        timestamp: Date.now(),
      };
      appendChatMessage(switchMsg);
      broadcastWs({ type: 'chat:message', message: switchMsg });
    }

    const persisted = storageStatus === 'ok';
    res.json({
      identity,
      persisted,
      storage: storageStatus,
      message: activate
        ? persisted
          ? `Verified on Polygon & activated "${assignedName}" (${normalized}) on your wallet!`
          : `Verified on Polygon & activated "${assignedName}" (${normalized}) for this session (server storage is read-only).`
        : persisted
          ? `Attached ${normalized} to your wallet's domain list.`
          : `Attached ${normalized} for this session (server storage is read-only).`,
    });
  });

  // 5. Switch Active .virtualsociety Name Among Wallet's Verified Domains (Live Polygon Authorization Check & History!)
  app.post('/api/wallet/domains/select', domainMutateRateLimit, async (req, res) => {
    const session = extractSession(req);
    if (!session || !session.walletAddress) {
      res.status(401).json({ error: 'Wallet authentication required.' });
      return;
    }

    const normalized = normalizeVirtualSocietyDomain(req.body?.domain);
    if (!normalized) {
      res.status(400).json({ error: 'Valid .virtualsociety domain required.' });
      return;
    }

    const profile = getOrCreateWalletProfile(session.walletAddress);
    const owned = profile.ownedDomains.find((d) => d.domain === normalized);
    if (!owned) {
      res.status(403).json({
        error: `Not authorized: ${normalized} is not verified on this wallet. Sync or verify an owned Polygon .virtualsociety domain first.`,
      });
      return;
    }

    if ((owned.network ?? 'POLYGON').toUpperCase() !== 'POLYGON') {
      res.status(403).json({
        error: `${normalized} is on ${owned.network}. Polygon Chain is supported currently — more chains coming soon.`,
      });
      return;
    }

    // Authoritative authorization check directly against Polygon collection 0x465ea4967479a96d4490d575b5a6cc2b4a4bee65
    const walletKey = session.walletAddress.toLowerCase();
    let authorized = false;
    let verifiedOnChain = false;

    const tokenId =
      owned.tokenId ??
      (await resolveFreenameDomain(normalized, { bypassCache: true })).tokenId ??
      null;
    if (polygonVerifier && tokenId) {
      const check = await polygonVerifier.verifyTokenOwner(tokenId, {
        bypassCache: true,
      });
      if (check.status === 'ok') {
        verifiedOnChain = true;
        authorized = check.owner === walletKey;
      } else if (check.status === 'not_found') {
        verifiedOnChain = true;
        authorized = false;
      }
    }

    if (!verifiedOnChain) {
      const recheck = await resolveFreenameDomain(normalized, { bypassCache: true });
      if (recheck.source === 'freename_api') {
        const netUpper = (recheck.network ?? 'POLYGON').toUpperCase();
        authorized =
          recheck.exists &&
          netUpper === 'POLYGON' &&
          recheck.ownerAddresses.includes(walletKey);
      } else {
        res.status(502).json({
          error: `Could not confirm Polygon ownership authorization for ${normalized} right now. Please retry shortly.`,
        });
        return;
      }
    }

    if (!authorized) {
      revokeDomainFromProfile(profile, normalized);
      syncLeaderboardProfileMetadata(profile);
      const { payload, identity } = buildIdentityFromProfile(profile);
      syncLiveSocketPlayerProfile(profile, payload);
      res.status(403).json({
        error: `Not authorized to select ${normalized}: ownership on Polygon Freename collection (0x465ea4...bee65) no longer matches your wallet.`,
        identity,
      });
      return;
    }

    const { changed, previousName, revokedProfiles } = attachAndActivateDomain(
      profile,
      { ...owned, tokenId: tokenId ?? owned.tokenId ?? null },
      true,
    );
    syncLeaderboardProfileMetadata(profile);
    const { payload, identity } = buildIdentityFromProfile(profile);
    syncLiveSocketPlayerProfile(profile, payload);

    for (const revoked of revokedProfiles) {
      syncLeaderboardProfileMetadata(revoked);
      const rebuilt = buildIdentityFromProfile(revoked);
      syncLiveSocketPlayerProfile(revoked, rebuilt.payload);
    }

    if (changed && previousName) {
      const switchMsg: StoredChatMessage = {
        id: crypto.randomUUID(),
        channel: 'global',
        senderId: payload.id,
        senderName: payload.displayName,
        domain: payload.domain,
        domainVerified: true,
        accentColor: payload.accentColor,
        text: `switched active .virtualsociety name from "${previousName}" to "${owned.name}" (${owned.domain}).`,
        kind: 'system',
        timestamp: Date.now(),
      };
      appendChatMessage(switchMsg);
      broadcastWs({ type: 'chat:message', message: switchMsg });
    }

    const persisted = storageStatus === 'ok';
    res.json({
      identity,
      persisted,
      storage: storageStatus,
      message: changed
        ? persisted
          ? `Active name changed to "${owned.name}" (${owned.domain}). Previous name saved in public history.`
          : `Active name changed to "${owned.name}" (${owned.domain}) for this session (server storage is read-only).`
        : `"${owned.name}" is already your active .virtualsociety name.`,
    });
  });

  // 5b. Sync All .virtualsociety Domains from Official Polygon Freename Collection
  app.post('/api/wallet/domains/sync', domainMutateRateLimit, async (req, res) => {
    const session = extractSession(req);
    if (!session || !session.walletAddress) {
      res.status(401).json({ error: 'Wallet authentication required.' });
      return;
    }

    if (!polygonVerifier) {
      res.status(503).json({
        error: 'Polygon Freename collection verifier is currently unavailable.',
      });
      return;
    }

    const scan = await polygonVerifier.discoverOwnedDomains(session.walletAddress, {
      bypassCache: true,
    });
    if (scan.status !== 'ok') {
      res.status(502).json({
        error:
          'Could not reach Polygon Freename collection (0x465ea4...bee65) right now. Please try again shortly.',
      });
      return;
    }

    const profile = getOrCreateWalletProfile(session.walletAddress);
    const discoveredMap = new Map(scan.domains.map((d) => [d.domain, d]));

    // Revoke any Polygon domains no longer held by this wallet on-chain
    const existingPolygonDomains = profile.ownedDomains.filter(
      (d) => (d.network ?? 'POLYGON').toUpperCase() === 'POLYGON',
    );
    for (const cachedDom of existingPolygonDomains) {
      if (!discoveredMap.has(cachedDom.domain)) {
        revokeDomainFromProfile(profile, cachedDom.domain);
      }
    }

    // Attach all discovered Polygon .virtualsociety domains
    for (const d of scan.domains) {
      const { revokedProfiles } = attachAndActivateDomain(
        profile,
        {
          name: d.name,
          domain: d.domain,
          network: 'POLYGON',
          tokenId: d.tokenId,
          verifiedAt: Date.now(),
          gatewayUrl: d.gatewayUrl,
        },
        false,
      );
      for (const revoked of revokedProfiles) {
        syncLeaderboardProfileMetadata(revoked);
        const rebuilt = buildIdentityFromProfile(revoked);
        syncLiveSocketPlayerProfile(revoked, rebuilt.payload);
      }
    }

    // Auto-activate first owned domain if none is currently active
    if (!profile.activeDomain && profile.ownedDomains.length > 0) {
      attachAndActivateDomain(profile, profile.ownedDomains[0], true);
    }

    syncLeaderboardProfileMetadata(profile);
    const { payload, identity } = buildIdentityFromProfile(profile);
    syncLiveSocketPlayerProfile(profile, payload);

    const persisted = storageStatus === 'ok';
    const count = scan.domains.length;
    res.json({
      identity,
      syncedCount: count,
      persisted,
      storage: storageStatus,
      message:
        count === 0
          ? 'No .virtualsociety domains found on this wallet in the Polygon Freename collection (0x465ea4...bee65). Polygon Chain supported currently — more coming soon.'
          : persisted
            ? `Synced ${count} .virtualsociety ${count === 1 ? 'domain' : 'domains'} from Polygon Freename collection! Active name: "${payload.displayName}".`
            : `Synced ${count} .virtualsociety ${count === 1 ? 'domain' : 'domains'} from Polygon for this session (server storage is read-only).`,
    });
  });

  // 6. Guest Explorer Sign-In (Free Play — Can play with anyone, does NOT affect Leaderboard)
  app.post('/api/auth/guest', authRateLimit, (req, res) => {
    const rawHandle = typeof req.body?.handle === 'string' ? req.body.handle : '';
    const cleaned = rawHandle
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 18);

    if (cleaned) {
      const candidateLower = cleaned.toLowerCase();
      const reservedNames = new Set<string>([
        'virtualsociety',
        'virtualsocietyhq',
        'hq',
      ]);
      for (const p of activePlayers.values()) {
        if (p.domainVerified) {
          reservedNames.add(p.displayName.toLowerCase());
          if (p.domain) {
            reservedNames.add(extractAssignedDomainName(p.domain).toLowerCase());
          }
        }
      }
      for (const wp of Object.values(persistedState.walletProfiles)) {
        if (wp.activeName) reservedNames.add(wp.activeName.toLowerCase());
        for (const d of wp.ownedDomains) {
          reservedNames.add(d.name.toLowerCase());
        }
      }
      for (const lb of persistedState.leaderboard) {
        reservedNames.add(lb.displayName.toLowerCase());
        reservedNames.add(extractAssignedDomainName(lb.domain).toLowerCase());
      }

      if (reservedNames.has(candidateLower)) {
        res.status(409).json({
          error:
            'That handle matches a verified .virtualsociety domain owner name. Please choose a different guest handle.',
        });
        return;
      }
    }

    const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    const displayName = cleaned
      ? `${cleaned} (Guest)`
      : `Explorer-${suffix} (Guest)`;
    const id = `guest:${crypto.randomBytes(8).toString('hex')}`;

    const payload: SessionPayload = {
      id,
      displayName,
      walletAddress: null,
      domain: null,
      domainVerified: false,
      domainNetwork: null,
      domainTokenId: null,
      authKind: 'guest',
      accentColor: pickAccentColor(id),
      scoreMultiplier: 1.0,
      exp: Date.now() + 12 * 60 * 60 * 1000,
    };

    const token = signSessionToken(payload, sessionSecret);
    res.json({
      identity: {
        ...payload,
        ownedDomains: [],
        nameHistory: [],
        token,
      },
    });
  });

  // 7. Leaderboard GET — Strictly Verified .virtualsociety Domain Owners & Their Name History
  app.get('/api/leaderboard', (_req, res) => {
    const items = persistedState.leaderboard
      .filter((entry) => entry.domainVerified === true && Boolean(entry.domain))
      .sort(
        (a, b) =>
          b.bestScore - a.bestScore ||
          b.domainMatchesPlayed - a.domainMatchesPlayed ||
          b.totalDeliveries - a.totalDeliveries,
      )
      .slice(0, 50);

    const verifiedOnline = Array.from(activePlayers.values()).filter(
      (p) => p.domainVerified,
    ).length;

    res.json({
      entries: items,
      onlineCount: activePlayers.size,
      verifiedOnline,
      totalRankedOwners: items.length,
      storage: storageStatus,
    });
  });

  // 8. Leaderboard POST — Authoritatively Ranked ONLY for Live Matches Between Verified .virtualsociety Domain Owners
  app.post('/api/leaderboard', leaderboardSubmitRateLimit, (req, res) => {
    const session = extractSession(req);
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const verifiedOwnersOnline = Array.from(activePlayers.values()).filter(
      (p) => p.domainVerified,
    ).length;
    const logReject = (
      rule: string,
      reason: string,
      extra: {
        domain?: string | null;
        roomLevel?: number | null;
        opponentCount?: number;
      } = {},
    ) => {
      logger.warn(
        '[VirtualSociety][Leaderboard][REJECT]',
        JSON.stringify({
          rule,
          playerId: session.id,
          domain: extra.domain ?? session.domain ?? null,
          roomLevel:
            extra.roomLevel ?? activePlayers.get(session.id)?.roomLevel ?? null,
          opponentCount: extra.opponentCount ?? 0,
          verifiedOwnersOnline,
          reason,
        }),
      );
    };

    // Rule 1: Guests & non-domain wallets can play freely, but never appear on or affect the Leaderboard
    if (!session.domainVerified || !session.domain || !session.walletAddress) {
      const reason =
        'Casual Free Play — Only verified .virtualsociety domain owners competing against other domain owners are ranked on the official Leaderboard.';
      logReject('rule1_verified_domain_required', reason);
      res.json({
        ranked: false,
        reason,
      });
      return;
    }

    // Verify against CURRENT server-side WalletProfile (prevents stale token submission after domain transfer/revocation)
    const profile = getOrCreateWalletProfile(session.walletAddress);
    if (!profile.activeDomain || !profile.activeName) {
      const reason =
        'No active verified .virtualsociety domain is currently attached to this wallet.';
      logReject('rule2_active_domain_required', reason, { domain: null });
      res.json({
        ranked: false,
        reason,
      });
      return;
    }

    // Rule 3: Prevent replay / score-farming loops — must correspond to an active, unsubmitted live run lasting >= minRunDurationMs
    const currentRun = activeRuns.get(session.id);
    if (!currentRun || currentRun.submitted) {
      const reason =
        'Run already recorded or not started from an active live district session.';
      logReject('rule3_active_run_required', reason, {
        domain: profile.activeDomain,
      });
      res.json({
        ranked: false,
        reason,
      });
      return;
    }
    if (Date.now() - currentRun.startedAt < minRunDurationMs) {
      const reason =
        'Shift ended too quickly to count as a Ranked .virtualsociety Match.';
      logReject('rule4_min_duration', reason, {
        domain: profile.activeDomain,
        roomLevel: currentRun.roomLevel,
      });
      res.json({
        ranked: false,
        reason,
      });
      return;
    }

    // Validate score & bounds BEFORE consuming currentRun.submitted so 400 validation errors never poison a valid run
    const body = req.body ?? {};
    const rawScore = Number(body.score);
    const level = Math.max(1, Math.min(50, Math.floor(Number(body.level) || 1)));
    const deliveredCount = Math.max(
      0,
      Math.min(30, Math.floor(Number(body.deliveredCount) || 0)),
    );
    const maxCombo = Math.max(
      0,
      Math.min(60, Math.floor(Number(body.maxCombo) || 0)),
    );
    const vehicleId = sanitizeVehicleId(body.vehicleId);

    const runDurationMs = Math.max(0, Date.now() - currentRun.startedAt);
    const enforceDurationPlausibility =
      minRunDurationMs >= DEFAULT_MIN_RUN_DURATION_MS;
    const maxDeliveriesForDuration = enforceDurationPlausibility
      ? Math.max(1, Math.floor(runDurationMs / 1200) + 2)
      : 30;
    const maxPlausibleRawScore = computeMaxPlausibleRawScore({
      deliveredCount,
      level,
      maxCombo,
      ...(enforceDurationPlausibility ? { runDurationMs } : {}),
    });
    if (
      !Number.isFinite(rawScore) ||
      rawScore < 0 ||
      deliveredCount > maxDeliveriesForDuration ||
      rawScore > maxPlausibleRawScore ||
      rawScore > 1_000_000
    ) {
      const reason = 'Score out of valid bounds.';
      logReject('rule6_score_plausibility', reason, {
        domain: profile.activeDomain,
        roomLevel: currentRun.roomLevel,
      });
      res.status(400).json({ error: reason });
      return;
    }

    // Rule 5: Must have played in a live district room alongside at least one OTHER verified .virtualsociety owner
    const opponentsMap = activeRunDomainOpponents.get(session.id);
    const opponentNames = opponentsMap ? Array.from(opponentsMap.values()) : [];

    // Also check if another verified owner is currently in the same room right now
    const selfLive = activePlayers.get(session.id);
    if (selfLive) {
      for (const other of activePlayers.values()) {
        if (
          other.id !== session.id &&
          other.domainVerified &&
          other.roomLevel === selfLive.roomLevel &&
          !opponentNames.includes(other.displayName)
        ) {
          opponentNames.push(other.displayName);
        }
      }
    }

    // Consume this run atomically only after payload validation succeeds
    currentRun.submitted = true;
    clearRunGraceTimer(session.id);
    activeRunDomainOpponents.delete(session.id);

    if (opponentNames.length === 0) {
      const reason =
        'Solo / Casual Run — Leaderboard rankings only count live matches played between verified .virtualsociety domain owners (solo/AI or guest-only runs do not affect rankings).';
      logReject('rule5_verified_opponent_required', reason, {
        domain: profile.activeDomain,
        roomLevel: currentRun.roomLevel,
        opponentCount: 0,
      });
      res.json({
        ranked: false,
        reason,
      });
      return;
    }

    const finalScore = Math.round(rawScore * 1.25);
    const existing = persistedState.leaderboard.find((e) => e.playerId === session.id);

    const activeName = profile.activeName;
    const activeDomain = profile.activeDomain;

    if (existing) {
      existing.displayName = activeName;
      existing.domain = activeDomain;
      existing.domainVerified = true;
      existing.walletShort = shortenWallet(session.walletAddress);
      existing.accentColor = profile.accentColor;
      existing.bestScore = Math.max(existing.bestScore, finalScore);
      existing.totalScore += finalScore;
      existing.totalDeliveries += deliveredCount;
      existing.bestCombo = Math.max(existing.bestCombo, maxCombo);
      existing.highestLevel = Math.max(existing.highestLevel, level);
      existing.domainMatchesPlayed += 1;
      existing.opponentsFaced += opponentNames.length;
      existing.ownedDomains = profile.ownedDomains.map((d) => d.domain);
      existing.nameHistory = [...profile.nameHistory];
      existing.vehicleId = vehicleId;
      existing.updatedAt = Date.now();
    } else {
      persistedState.leaderboard.push({
        id: crypto.randomUUID(),
        playerId: session.id,
        displayName: activeName,
        domain: activeDomain,
        domainVerified: true,
        walletShort: shortenWallet(session.walletAddress),
        accentColor: profile.accentColor,
        bestScore: finalScore,
        totalScore: finalScore,
        totalDeliveries: deliveredCount,
        bestCombo: maxCombo,
        highestLevel: level,
        domainMatchesPlayed: 1,
        opponentsFaced: opponentNames.length,
        ownedDomains: profile.ownedDomains.map((d) => d.domain),
        nameHistory: [...profile.nameHistory],
        vehicleId,
        updatedAt: Date.now(),
      });
    }

    // Cap leaderboard strictly to top 200 entries by bestScore
    persistedState.leaderboard.sort(
      (a, b) =>
        b.bestScore - a.bestScore ||
        b.domainMatchesPlayed - a.domainMatchesPlayed ||
        b.totalDeliveries - a.totalDeliveries,
    );
    if (persistedState.leaderboard.length > MAX_LEADERBOARD_ENTRIES) {
      persistedState.leaderboard = persistedState.leaderboard.slice(
        0,
        MAX_LEADERBOARD_ENTRIES,
      );
    }

    const persisted = persistStateNow();

    const milestoneMsg: StoredChatMessage = {
      id: crypto.randomUUID(),
      channel: 'global',
      roomLevel: level,
      senderId: session.id,
      senderName: activeName,
      domain: activeDomain,
      domainVerified: true,
      accentColor: profile.accentColor,
      text: `finished a Ranked .virtualsociety Match in District ${level} vs ${opponentNames.join(', ')} with ${finalScore.toLocaleString()} pts!`,
      kind: 'milestone',
      timestamp: Date.now(),
    };
    appendChatMessage(milestoneMsg);
    broadcastWs({ type: 'chat:message', message: milestoneMsg });

    const rankIdx = persistedState.leaderboard.findIndex(
      (e) => e.playerId === session.id,
    );
    const rank = rankIdx >= 0 ? rankIdx + 1 : persistedState.leaderboard.length + 1;

    logger.info(
      '[VirtualSociety][Leaderboard][ACCEPT]',
      JSON.stringify({
        playerId: session.id,
        domain: activeDomain,
        displayName: activeName,
        roomLevel: level,
        rawScore,
        recordedScore: finalScore,
        rank,
        opponentCount: opponentNames.length,
        verifiedOwnersOnline,
        persisted,
      }),
    );

    res.json({
      ranked: true,
      persisted,
      storage: storageStatus,
      reason: persisted
        ? `Ranked .virtualsociety Match recorded vs ${opponentNames.join(', ')}!`
        : `Ranked .virtualsociety Match recorded in memory vs ${opponentNames.join(', ')} (server storage is read-only; will not survive restart).`,
      recordedScore: finalScore,
      rank,
      totalEntries: persistedState.leaderboard.length,
      opponents: opponentNames,
    });
  });

  // 9. Chat History GET
  app.get('/api/chat/history', (_req, res) => {
    res.json({
      messages: persistedState.chatHistory.slice(-60),
    });
  });

  // 10. Community Status
  app.get('/api/community/status', (_req, res) => {
    res.json({
      tld: `.${TLD}`,
      gateway: 'https://virtualsociety.top',
      registrar: FREENAME_DISCOVER_URL,
      supportedChain: 'POLYGON',
      polygonContract: FREENAME_POLYGON_CONTRACT,
      openseaCollection: FREENAME_OPENSEA_COLLECTION_URL,
      onlineCount: activePlayers.size,
      verifiedOnline: Array.from(activePlayers.values()).filter((p) => p.domainVerified)
        .length,
      leaderboardCount: persistedState.leaderboard.length,
      storage: storageStatus,
    });
  });

  // HTTP Server + WebSocket Server on same port (3000) with strict payload cap
  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 16 * 1024,
  });

  wss.on('connection', (ws) => {
    socketAlive.set(ws, true);
    socketRateState.set(ws, {
      lastChatAt: 0,
      chatWindowStart: Date.now(),
      chatWindowCount: 0,
      lastEmoteAt: 0,
      stateWindowStart: Date.now(),
      stateWindowCount: 0,
    });

    ws.on('pong', () => {
      socketAlive.set(ws, true);
    });

    ws.send(
      JSON.stringify({
        type: 'init',
        players: Array.from(activePlayers.values()),
        chatHistory: persistedState.chatHistory.slice(-50),
      }),
    );

    ws.on('message', (rawBuf) => {
      socketAlive.set(ws, true);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        return;
      }

      const type = msg.type;
      if (type === 'logout') {
        detachSocketPlayer(ws, true);
        return;
      }

      if (type === 'auth') {
        const session = verifySessionToken(
          typeof msg.token === 'string' ? msg.token : null,
          sessionSecret,
        );
        if (!session) {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid session token.' }));
          return;
        }
        clearRunGraceTimer(session.id);

        // If this socket was previously authenticated as a DIFFERENT player, clean up the old ghost player
        const prevBound = socketToPlayer.get(ws);
        if (prevBound && prevBound.playerId !== session.id) {
          detachSocketPlayer(ws);
        }

        // Sync wallet sessions against current server-side profile so revoked/switched domains are always accurate
        let effectiveSession = session;
        if (session.walletAddress) {
          const profile = getOrCreateWalletProfile(session.walletAddress);
          effectiveSession = buildIdentityFromProfile(profile).payload;
        }

        const roomLevel = Math.max(
          1,
          Math.min(50, Math.floor(Number(msg.roomLevel) || 1)),
        );
        const existingLive = activePlayers.get(effectiveSession.id);
        const sameRoom = existingLive && existingLive.roomLevel === roomLevel;

        const player: ActivePlayer = {
          id: effectiveSession.id,
          displayName: effectiveSession.displayName,
          domain: effectiveSession.domain,
          domainVerified: effectiveSession.domainVerified,
          walletShort: shortenWallet(effectiveSession.walletAddress),
          accentColor: effectiveSession.accentColor,
          roomLevel,
          x: sameRoom ? existingLive.x : 0,
          y: sameRoom ? existingLive.y : 0,
          z: sameRoom ? existingLive.z : 0,
          yaw: sameRoom ? existingLive.yaw : Math.PI / 2,
          speed: sameRoom ? existingLive.speed : 0,
          vehicleId: sanitizeVehicleId(msg.vehicleId),
          topperId: sanitizeTopperId(msg.topperId),
          isBoosting: sameRoom ? existingLive.isBoosting : false,
          score: sameRoom ? existingLive.score : 0,
          deliveredCount: sameRoom ? existingLive.deliveredCount : 0,
          emote: sameRoom ? existingLive.emote : null,
          emoteExpiresAt: sameRoom ? existingLive.emoteExpiresAt : 0,
          lastUpdated: Date.now(),
        };

        const prevRoom = existingLive?.roomLevel;
        socketToPlayer.set(ws, {
          session: effectiveSession,
          playerId: effectiveSession.id,
        });
        activePlayers.set(effectiveSession.id, player);

        ws.send(
          JSON.stringify({
            type: 'auth:ok',
            player,
            players: Array.from(activePlayers.values()),
          }),
        );
        broadcastWs({ type: 'player:joined', player }, ws);
        if (prevRoom !== undefined && prevRoom !== roomLevel) {
          evaluateRoomDomainMatchups(prevRoom);
        }
        evaluateRoomDomainMatchups(roomLevel);
        return;
      }

      const bound = socketToPlayer.get(ws);
      if (!bound) return;
      const current = activePlayers.get(bound.playerId);
      if (!current) return;
      const rates = socketRateState.get(ws);

      if (type === 'run:start') {
        const roomLevel = Math.max(
          1,
          Math.min(50, Math.floor(Number(msg.roomLevel) || current.roomLevel)),
        );
        const prevRoom = current.roomLevel;
        current.roomLevel = roomLevel;
        current.lastUpdated = Date.now();
        activeRuns.set(current.id, {
          roomLevel,
          startedAt: Date.now(),
          submitted: false,
        });
        activeRunDomainOpponents.delete(current.id);
        if (prevRoom !== roomLevel) {
          evaluateRoomDomainMatchups(prevRoom);
        }
        evaluateRoomDomainMatchups(roomLevel);
        return;
      }

      if (type === 'state') {
        const now = Date.now();
        if (rates) {
          if (now - rates.stateWindowStart > 1000) {
            rates.stateWindowStart = now;
            rates.stateWindowCount = 0;
          }
          rates.stateWindowCount += 1;
          if (rates.stateWindowCount > 25) return;
        }

        const num = (v: unknown, fallback: number) =>
          typeof v === 'number' && Number.isFinite(v) ? v : fallback;
        const prevRoom = current.roomLevel;
        current.roomLevel = Math.max(
          1,
          Math.min(50, Math.floor(num(msg.roomLevel, current.roomLevel))),
        );
        current.x = Math.max(-250, Math.min(250, num(msg.x, current.x)));
        current.y = Math.max(0, Math.min(30, num(msg.y, current.y)));
        current.z = Math.max(-250, Math.min(250, num(msg.z, current.z)));
        current.yaw = num(msg.yaw, current.yaw);
        current.speed = Math.max(0, Math.min(40, num(msg.speed, current.speed)));
        if (typeof msg.vehicleId === 'string') {
          current.vehicleId = sanitizeVehicleId(msg.vehicleId);
        }
        if (typeof msg.topperId === 'string') {
          current.topperId = sanitizeTopperId(msg.topperId);
        }
        current.isBoosting = Boolean(msg.isBoosting);
        current.score = Math.max(
          0,
          Math.min(1_000_000, Math.floor(num(msg.score, current.score))),
        );
        current.deliveredCount = Math.max(
          0,
          Math.min(30, Math.floor(num(msg.deliveredCount, current.deliveredCount))),
        );
        current.lastUpdated = now;

        if (prevRoom !== current.roomLevel) {
          evaluateRoomDomainMatchups(prevRoom);
          evaluateRoomDomainMatchups(current.roomLevel);
        }

        broadcastWs(
          {
            type: 'player:state',
            player: current,
          },
          ws,
        );
        return;
      }

      if (type === 'emote') {
        const now = Date.now();
        if (rates && now - rates.lastEmoteAt < 1200) return;
        const allowed = ['👋', '🔥', '🚀', '💎', '⚡', '🏆', '🎉'];
        const emoji =
          typeof msg.emote === 'string' && allowed.includes(msg.emote)
            ? msg.emote
            : null;
        if (!emoji) return;
        if (rates) rates.lastEmoteAt = now;
        current.emote = emoji;
        current.emoteExpiresAt = now + 3500;
        current.lastUpdated = now;
        broadcastWs({
          type: 'player:emote',
          playerId: current.id,
          emote: emoji,
          emoteExpiresAt: current.emoteExpiresAt,
        });
        return;
      }

      if (type === 'chat') {
        const now = Date.now();
        if (rates) {
          if (now - rates.lastChatAt < 750) return;
          if (now - rates.chatWindowStart > 10_000) {
            rates.chatWindowStart = now;
            rates.chatWindowCount = 0;
          }
          if (rates.chatWindowCount >= 5) return;
          rates.lastChatAt = now;
          rates.chatWindowCount += 1;
        }
        const text = sanitizeChatText(msg.text);
        if (!text) return;
        const channel = msg.channel === 'district' ? 'district' : 'global';
        current.lastUpdated = now;
        const chatMsg: StoredChatMessage = {
          id: crypto.randomUUID(),
          channel,
          roomLevel: channel === 'district' ? current.roomLevel : undefined,
          senderId: bound.session.id,
          senderName: bound.session.displayName,
          domain: bound.session.domain,
          domainVerified: bound.session.domainVerified,
          accentColor: bound.session.accentColor,
          text,
          kind: 'chat',
          timestamp: now,
        };
        appendChatMessage(chatMsg);
        broadcastWs({ type: 'chat:message', message: chatMsg });
      }
    });

    ws.on('close', () => {
      socketAlive.delete(ws);
      socketRateState.delete(ws);
      detachSocketPlayer(ws);
    });
  });

  // WebSocket ping/pong liveness heartbeat (30s) — cleanly drops dead sockets without ever evicting idle lobby/chat users!
  const heartbeatInterval = setInterval(() => {
    for (const client of wss.clients) {
      if (socketAlive.get(client) === false) {
        socketAlive.delete(client);
        socketRateState.delete(client);
        detachSocketPlayer(client);
        client.terminate();
        continue;
      }
      socketAlive.set(client, false);
      try {
        client.ping();
      } catch {
        // ignore closed socket
      }
    }

    // Prune any orphaned activePlayers that no longer have an open socket
    const connectedIds = new Set<string>();
    for (const [sock, info] of socketToPlayer.entries()) {
      if (sock.readyState === WebSocket.OPEN) {
        connectedIds.add(info.playerId);
      }
    }
    for (const [id, p] of activePlayers.entries()) {
      if (!connectedIds.has(id)) {
        const prevRoom = p.roomLevel;
        activePlayers.delete(id);
        scheduleRunGraceCleanup(id);
        broadcastWs({ type: 'player:left', playerId: id });
        evaluateRoomDomainMatchups(prevRoom);
      }
    }
  }, 30_000);
  heartbeatInterval.unref();

  // Unknown API / plain HTTP WS requests always return 404 JSON instead of falling through to SPA index.html
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });
  app.use('/ws', (_req, res) => {
    res.status(404).json({ error: 'WebSocket endpoint requires an upgrade.' });
  });

  if (!isProd && options.mountVite !== false) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatInterval);
    for (const t of runGraceTimers.values()) {
      clearTimeout(t);
    }
    runGraceTimers.clear();
    if (persistTimer) {
      persistStateNow();
    }
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  async function listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    return typeof addr === 'object' && addr ? addr.port : port;
  }

  return {
    app,
    server,
    wss,
    listen,
    close,
    flushState: persistStateNow,
    getStorageStatus: () => storageStatus,
    getPort: () => {
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : port;
    },
  };
}

let isMainModule = false;
if (typeof process.argv[1] === 'string') {
  try {
    isMainModule =
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    isMainModule = false;
  }
}

if (isMainModule) {
  createAppServer()
    .then(async (instance) => {
      const boundPort = await instance.listen();
      console.log(
        `[VirtualSociety.top] Full-stack Web3 Multiplayer server running at http://localhost:${boundPort}`,
      );
      const shutdown = () => {
        instance
          .close()
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[VirtualSociety] Fatal boot error:', err);
      process.exit(1);
    });
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import { ethers } from 'ethers';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const FREENAME_API_BASE = 'https://apis.freename.io';
const TLD = 'virtualsociety';

// Ephemeral HMAC key if SESSION_SECRET is not provided in environment
const SESSION_SECRET =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16
    ? process.env.SESSION_SECRET
    : crypto.randomBytes(32).toString('hex');

// Persistent state file strictly confined within workspace ./data
const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_FILE = path.resolve(DATA_DIR, 'virtualsociety-state.json');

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
 */
function createHttpRateLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    const ip =
      (typeof req.headers['x-forwarded-for'] === 'string'
        ? req.headers['x-forwarded-for'].split(',')[0].trim()
        : req.socket.remoteAddress) || 'unknown';
    const now = Date.now();
    if (buckets.size > 5000) {
      for (const [k, v] of buckets.entries()) {
        if (now > v.resetAt) buckets.delete(k);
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
function signSessionToken(payload: SessionPayload): string {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(data)
    .digest('base64url');
  return `${data}.${sig}`;
}

function verifySessionToken(token: string | undefined | null): SessionPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto
    .createHmac('sha256', SESSION_SECRET)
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

function loadState(): PersistedState {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      // Filter leaderboard strictly to verified .virtualsociety domain owners
      const validBoard = Array.isArray(parsed.leaderboard)
        ? parsed.leaderboard.filter(
            (e) => e && e.domainVerified === true && typeof e.domain === 'string',
          )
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
    console.warn('[VirtualSociety] Could not read persisted state:', err);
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

let persistedState: PersistedState = loadState();
let persistTimer: NodeJS.Timeout | null = null;

function scheduleSaveState() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      if (!DB_FILE.startsWith(DATA_DIR + path.sep)) return;
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = path.resolve(DATA_DIR, `state.${process.pid}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(persistedState, null, 2), 'utf8');
      fs.renameSync(tmp, DB_FILE);
    } catch (err) {
      console.warn('[VirtualSociety] Failed to persist state:', err);
    }
  }, 350);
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

/**
 * Revokes a .virtualsociety domain from a wallet profile (e.g. if transferred on-chain),
 * closing its nameHistory entry and falling back to another owned domain or null.
 */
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
  scheduleSaveState();
  return true;
}

/**
 * Ensures a single .virtualsociety domain cannot be simultaneously held by two wallets
 * if transferred on-chain. Returns any affected other wallet profiles.
 */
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

/**
 * Attaches a verified .virtualsociety domain to a wallet profile and optionally makes it active,
 * appending an immutable entry to the wallet's public nameHistory whenever the active name changes.
 */
function attachAndActivateDomain(
  profile: WalletProfile,
  domainInfo: OwnedDomainInfo,
  activate: boolean = true,
): { changed: boolean; previousName: string | null; revokedProfiles: WalletProfile[] } {
  // Revoke from any prior wallet that previously owned this domain before transfer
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
    // Close out the currently active history record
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
  scheduleSaveState();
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

  const token = signSessionToken(payload);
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

// Nonce store for EIP-191 cryptographic wallet sign-in challenges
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

// Freename Global Resolution API lookup (cached 2 minutes per domain, size-capped)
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

interface ResolvedFreenameData {
  domain: string;
  exists: boolean;
  network?: string;
  tokenId?: string;
  tld?: string;
  sld?: string;
  records: { key: string; type: string; value: string }[];
  ownerAddresses: string[];
  gatewayUrl: string;
  source: 'freename_api' | 'fallback';
}

async function resolveFreenameDomain(domain: string): Promise<ResolvedFreenameData> {
  const cached = resolutionCache.get(domain);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.result;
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

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5500);
    const resp = await fetch(
      `${FREENAME_API_BASE}/api/v1/resolver/resolve/${encodeURIComponent(domain)}`,
      { headers, signal: controller.signal },
    );
    clearTimeout(timer);

    if (resp.ok) {
      const json = (await resp.json()) as {
        data?: {
          host?: string;
          network?: string;
          tld?: string;
          sld?: string;
          tokenId?: string;
          owner?: string;
          ownerAddress?: string;
          records?: { key?: string; type?: string; value?: string }[];
        };
      };
      const data = json?.data;
      if (data && (data.tokenId || data.host || (data.records && data.records.length > 0))) {
        const records = Array.isArray(data.records)
          ? data.records
              .filter((r) => r && typeof r.value === 'string')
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

        const result: ResolvedFreenameData = {
          domain,
          exists: true,
          network: data.network ?? 'POLYGON',
          tokenId: data.tokenId ?? undefined,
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
    }

    const notFoundResult: ResolvedFreenameData = {
      domain,
      exists: false,
      tld: TLD,
      sld,
      records: [],
      ownerAddresses: [],
      gatewayUrl,
      source: resp.status === 404 || resp.ok ? 'freename_api' : 'fallback',
    };
    setResolutionCache(domain, notFoundResult, 30_000);
    return notFoundResult;
  } catch {
    return {
      domain,
      exists: false,
      tld: TLD,
      sld,
      records: [],
      ownerAddresses: [],
      gatewayUrl,
      source: 'fallback',
    };
  }
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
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
    if (entry && profile.activeDomain && profile.activeName) {
      entry.displayName = profile.activeName;
      entry.domain = profile.activeDomain;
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

  function detachSocketPlayer(ws: WebSocket) {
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
      activeRunDomainOpponents.delete(bound.playerId);
      activeRuns.delete(bound.playerId);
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
    return verifySessionToken(authHeader.slice(7).trim());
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

    let resolutionNote = '';

    if (requestedDomain) {
      const resolved = await resolveFreenameDomain(requestedDomain);
      if (resolved.exists && resolved.ownerAddresses.includes(key)) {
        const assignedName = extractAssignedDomainName(requestedDomain);
        const domainInfo: OwnedDomainInfo = {
          name: assignedName,
          domain: requestedDomain,
          network: resolved.network ?? 'POLYGON',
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
            ? `Verified ${requestedDomain}! Active name switched from "${previousName}" to "${assignedName}" (recorded in public Name History).`
            : `Verified ${requestedDomain}! Assigned player name: "${assignedName}".`;
      } else if (resolved.exists && resolved.ownerAddresses.length > 0) {
        res.status(403).json({
          error: `${requestedDomain} resolves to a different wallet address on Freename. Connect the owning wallet or set your ETH/MATIC record on freename.com.`,
          resolved,
        });
        return;
      } else if (resolved.exists) {
        resolutionNote = `${requestedDomain} was found on Freename, but has no ETH/MATIC wallet record matching your wallet yet. Add your wallet record in Freename Manager to activate your "${extractAssignedDomainName(requestedDomain)}" domain identity and Ranked Leaderboard eligibility.`;
      } else {
        resolutionNote = `${requestedDomain} is not yet registered on Freename. You can still play casually as a free player, or mint your .virtualsociety name on freename.com to unlock Ranked Leaderboard matches.`;
      }
    } else if (profile.activeDomain && profile.activeName) {
      // Re-verify active domain ownership against Freename so transferred domains cannot persist
      const recheck = await resolveFreenameDomain(profile.activeDomain);
      if (
        recheck.source === 'freename_api' &&
        (!recheck.exists || !recheck.ownerAddresses.includes(key))
      ) {
        const former = profile.activeDomain;
        revokeDomainFromProfile(profile, former);
        syncLeaderboardProfileMetadata(profile);
        resolutionNote = profile.activeDomain
          ? `Ownership of ${former} changed on Freename; switched active name to "${profile.activeName}" (${profile.activeDomain}).`
          : `Ownership of ${former} no longer resolves to this wallet on Freename. Signed in for Free Play until you verify an owned .virtualsociety domain.`;
      } else {
        resolutionNote = `Welcome back, ${profile.activeName} (${profile.activeDomain})!`;
      }
    } else {
      resolutionNote =
        'Wallet signed in for Free Play. Add & verify a .virtualsociety domain you own to assign your domain name and unlock Ranked Leaderboard matches.';
    }

    const { identity } = buildIdentityFromProfile(profile);
    res.json({ identity, resolutionNote });
  });

  // 4. Add & Verify Another .virtualsociety Domain Owned by the Signed-In Wallet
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
    const resolved = await resolveFreenameDomain(normalized);

    if (!resolved.exists) {
      res.status(404).json({
        error: `${normalized} is not registered or resolved on Freename yet. Mint it at freename.com first.`,
      });
      return;
    }

    if (!resolved.ownerAddresses.includes(walletKey)) {
      res.status(403).json({
        error:
          resolved.ownerAddresses.length > 0
            ? `${normalized} belongs to a different wallet on Freename. You can only attach .virtualsociety domains owned by your connected wallet.`
            : `${normalized} has no ETH/MATIC wallet record set on Freename matching your wallet.`,
      });
      return;
    }

    const profile = getOrCreateWalletProfile(session.walletAddress);
    const assignedName = extractAssignedDomainName(normalized);
    const { changed, previousName, revokedProfiles } = attachAndActivateDomain(
      profile,
      {
        name: assignedName,
        domain: normalized,
        network: resolved.network ?? 'POLYGON',
        tokenId: resolved.tokenId ?? null,
        verifiedAt: Date.now(),
        gatewayUrl: resolved.gatewayUrl,
      },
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

    res.json({
      identity,
      message: activate
        ? `Attached & activated "${assignedName}" (${normalized}) on your wallet!`
        : `Attached ${normalized} to your wallet's domain list.`,
    });
  });

  // 5. Switch Active .virtualsociety Name Among Wallet's Verified Domains (Re-verifies Ownership & Records History!)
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
        error: `${normalized} is not verified on this wallet yet. Verify it first to switch to it.`,
      });
      return;
    }

    // Re-verify live Freename ownership to ensure transferred domains cannot be re-selected
    const walletKey = session.walletAddress.toLowerCase();
    const recheck = await resolveFreenameDomain(normalized);
    if (
      recheck.source === 'freename_api' &&
      (!recheck.exists || !recheck.ownerAddresses.includes(walletKey))
    ) {
      revokeDomainFromProfile(profile, normalized);
      syncLeaderboardProfileMetadata(profile);
      const { payload, identity } = buildIdentityFromProfile(profile);
      syncLiveSocketPlayerProfile(profile, payload);
      res.status(403).json({
        error: `${normalized} no longer resolves to your wallet on Freename and has been detached.`,
        identity,
      });
      return;
    }

    const { changed, previousName, revokedProfiles } = attachAndActivateDomain(
      profile,
      owned,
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

    res.json({
      identity,
      message: changed
        ? `Active name changed to "${owned.name}" (${owned.domain}). Previous name saved in public history.`
        : `"${owned.name}" is already your active .virtualsociety name.`,
    });
  });

  // 6. Guest Explorer Sign-In (Free Play — Can play with anyone, does NOT affect Leaderboard)
  app.post('/api/auth/guest', authRateLimit, (req, res) => {
    const rawHandle = typeof req.body?.handle === 'string' ? req.body.handle : '';
    const cleaned = rawHandle
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 18);
    const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    const displayName = cleaned ? `${cleaned} (Guest)` : `Explorer-${suffix}`;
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

    const token = signSessionToken(payload);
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
    });
  });

  // 8. Leaderboard POST — Authoritatively Ranked ONLY for Live Matches Between Verified .virtualsociety Domain Owners
  app.post('/api/leaderboard', leaderboardSubmitRateLimit, (req, res) => {
    const session = extractSession(req);
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    // Rule 1: Guests & non-domain wallets can play freely, but never appear on or affect the Leaderboard
    if (!session.domainVerified || !session.domain || !session.walletAddress) {
      res.json({
        ranked: false,
        reason:
          'Casual Free Play — Only verified .virtualsociety domain owners competing against other domain owners are ranked on the official Leaderboard.',
      });
      return;
    }

    // Verify against CURRENT server-side WalletProfile (prevents stale token submission after domain transfer/revocation)
    const profile = getOrCreateWalletProfile(session.walletAddress);
    if (!profile.activeDomain || !profile.activeName) {
      res.json({
        ranked: false,
        reason:
          'No active verified .virtualsociety domain is currently attached to this wallet.',
      });
      return;
    }

    // Rule 2: Prevent replay / score-farming loops — must correspond to an active, unsubmitted live run lasting >= 6s
    const currentRun = activeRuns.get(session.id);
    if (!currentRun || currentRun.submitted) {
      res.json({
        ranked: false,
        reason:
          'Run already recorded or not started from an active live district session.',
      });
      return;
    }
    if (Date.now() - currentRun.startedAt < 6_000) {
      res.json({
        ranked: false,
        reason:
          'Shift ended too quickly to count as a Ranked .virtualsociety Match.',
      });
      return;
    }

    // Rule 3: Must have played in a live district room alongside at least one OTHER verified .virtualsociety owner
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

    // Consume this run atomically so it can never be replayed
    currentRun.submitted = true;
    activeRunDomainOpponents.delete(session.id);

    if (opponentNames.length === 0) {
      res.json({
        ranked: false,
        reason:
          'Solo / Casual Run — Leaderboard rankings only count live matches played between verified .virtualsociety domain owners (solo/AI or guest-only runs do not affect rankings).',
      });
      return;
    }

    const body = req.body ?? {};
    const rawScore = Number(body.score);
    const level = Math.max(1, Math.min(50, Math.floor(Number(body.level) || 1)));
    const deliveredCount = Math.max(
      0,
      Math.min(30, Math.floor(Number(body.deliveredCount) || 0)),
    );
    const maxCombo = Math.max(
      0,
      Math.min(50, Math.floor(Number(body.maxCombo) || 0)),
    );
    const vehicleId = sanitizeVehicleId(body.vehicleId);

    // Score plausibility guard against forged API payloads
    const maxPlausibleRawScore = Math.max(
      2_500,
      deliveredCount * 4_500 + level * 1_500 + 8_000,
    );
    if (
      !Number.isFinite(rawScore) ||
      rawScore < 0 ||
      rawScore > maxPlausibleRawScore ||
      rawScore > 250_000
    ) {
      res.status(400).json({ error: 'Score out of valid bounds.' });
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

    scheduleSaveState();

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

    const sorted = [...persistedState.leaderboard].sort(
      (a, b) => b.bestScore - a.bestScore,
    );
    const rank = sorted.findIndex((e) => e.playerId === session.id) + 1;

    res.json({
      ranked: true,
      reason: `Ranked .virtualsociety Match recorded vs ${opponentNames.join(', ')}!`,
      recordedScore: finalScore,
      rank,
      totalEntries: sorted.length,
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
      registrar: 'https://freename.com',
      onlineCount: activePlayers.size,
      verifiedOnline: Array.from(activePlayers.values()).filter((p) => p.domainVerified)
        .length,
      leaderboardCount: persistedState.leaderboard.length,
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
        detachSocketPlayer(ws);
        return;
      }

      if (type === 'auth') {
        const session = verifySessionToken(
          typeof msg.token === 'string' ? msg.token : null,
        );
        if (!session) {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid session token.' }));
          return;
        }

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
          Math.min(250_000, Math.floor(num(msg.score, current.score))),
        );
        current.deliveredCount = Math.max(
          0,
          Math.min(30, Math.floor(num(msg.deliveredCount, current.deliveredCount))),
        );
        current.lastUpdated = now;

        // Ensure an active run tracker exists if the player started driving before run:start arrived
        if (!activeRuns.has(current.id)) {
          activeRuns.set(current.id, {
            roomLevel: current.roomLevel,
            startedAt: now,
            submitted: false,
          });
        }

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
  setInterval(() => {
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
        activeRunDomainOpponents.delete(id);
        activeRuns.delete(id);
        broadcastWs({ type: 'player:left', playerId: id });
        evaluateRoomDomainMatchups(prevRoom);
      }
    }
  }, 30_000);

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[VirtualSociety.top] Full-stack Web3 Multiplayer server running at http://localhost:${PORT}`,
    );
  });
}

startServer().catch((err) => {
  console.error('[VirtualSociety] Fatal boot error:', err);
  process.exit(1);
});

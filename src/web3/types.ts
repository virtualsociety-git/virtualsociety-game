import { TopperId, VehicleId } from '../game/types';

export type AuthKind = 'verified_domain' | 'wallet' | 'guest';

export interface FreenameRecord {
  key: string;
  type: string;
  value: string;
}

export type StorageStatus = 'ok' | 'read-only';

export interface FreenameResolutionResult {
  domain: string;
  exists: boolean;
  status?: 'resolved' | 'not_found' | 'unreadable' | 'unreachable';
  network?: string;
  tokenId?: string;
  tld?: string;
  sld?: string;
  records: FreenameRecord[];
  ownerAddresses: string[];
  gatewayUrl: string;
  source: 'freename_api' | 'fallback';
}

export interface OwnedDomainInfo {
  name: string; // Assigned SLD name, e.g. "corporates"
  domain: string; // Full domain, e.g. "corporates.virtualsociety"
  network: string;
  tokenId?: string | null;
  verifiedAt: number;
  gatewayUrl: string;
}

export interface DomainNameHistoryEntry {
  name: string; // Assigned SLD name, e.g. "corporates"
  domain: string; // Full domain, e.g. "corporates.virtualsociety"
  assignedAt: number;
  switchedOutAt: number | null;
  network?: string | null;
}

export interface Web3Identity {
  id: string;
  displayName: string; // Assigned SLD name for verified owners (e.g. "corporates"), short wallet, or guest handle
  walletAddress: string | null;
  domain: string | null; // Active full domain, e.g. "corporates.virtualsociety"
  domainVerified: boolean; // Cryptographically verified wallet matches Freename record
  domainNetwork?: string | null;
  domainTokenId?: string | null;
  ownedDomains: OwnedDomainInfo[]; // All verified .virtualsociety domains attached to this wallet
  nameHistory: DomainNameHistoryEntry[]; // Permanent public record of all .virtualsociety names used by this wallet
  authKind: AuthKind;
  accentColor: string;
  scoreMultiplier: number; // 1.25 for verified .virtualsociety owners, 1.0 otherwise
  token: string; // Server-signed Bearer token kept strictly in memory
}

export interface RemotePlayerState {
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
  vehicleId: VehicleId;
  topperId: TopperId;
  isBoosting: boolean;
  score: number;
  deliveredCount: number;
  emote?: string | null;
  emoteExpiresAt?: number;
  lastUpdated: number;
}

export interface RankedMatchStatus {
  roomLevel: number;
  isRankedEligible: boolean; // True only when local player is verified owner AND >=1 other verified owner is in room
  verifiedOwnersInRoom: string[]; // Display names (SLDs) of verified .virtualsociety owners in room
  reason: string;
}

export interface ChatMessage {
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

export interface LeaderboardEntry {
  id: string;
  playerId: string;
  displayName: string; // Active SLD name (e.g. "corporates")
  domain: string; // Active full .virtualsociety domain
  domainVerified: true; // Leaderboard strictly contains verified .virtualsociety domain owners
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
  vehicleId: VehicleId;
  updatedAt: number;
}

export interface LeaderboardSubmissionResult {
  ranked: boolean;
  reason: string;
  persisted?: boolean;
  storage?: StorageStatus;
  recordedScore?: number;
  rank?: number;
  totalEntries?: number;
  opponents?: string[];
}

export type WsConnectionStatus = 'disconnected' | 'connecting' | 'connected';

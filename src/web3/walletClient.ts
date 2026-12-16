import { appPath } from '../appPaths';
import { ethers } from 'ethers';
import {
  FreenameResolutionResult,
  LeaderboardEntry,
  LeaderboardSubmissionResult,
  Web3Identity,
} from './types';
import { VehicleId } from '../game/types';

export const FREENAME_POLYGON_CONTRACT =
  '0x465ea4967479a96d4490d575b5a6cc2b4a4bee65';
export const FREENAME_OPENSEA_COLLECTION_URL =
  'https://opensea.io/collection/freename-domains';

export const FREENAME_TLD = 'virtualsociety';
/** The owner's Freename referral: a sale through these links pays the royalty. */
export const FREENAME_REFERRAL_CODE = 'analyze-alan-okay';
/**
 * No keyword typed: Freename's per-TLD page. The extension is in its route, so a
 * visitor cannot register the word on a different TLD.
 */
export const FREENAME_DISCOVER_URL = `https://freename.com/discover/${FREENAME_TLD}?ref=${FREENAME_REFERRAL_CODE}`;

/**
 * Where a "Mint" or "Register" link goes.
 *
 * With a keyword it is Freename's result page for that exact name - the full
 * name including `.virtualsociety`, so the visitor sees results for the right
 * TLD. With no keyword it is the per-TLD discover page, where the extension is
 * fixed by the route. The two pages are not interchangeable: the result page
 * needs a full name to pre-fill, and the discover page is what a generic button
 * should open.
 */
export function freenameSearchUrl(domain?: string | null): string {
  const cleaned = String(domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!cleaned) return FREENAME_DISCOVER_URL;
  const fullName = cleaned.includes('.')
    ? cleaned
    : `${cleaned}.${FREENAME_TLD}`;
  return `https://freename.com/result/?search=${encodeURIComponent(fullName)}&type=WEB3_SLD&ref=${FREENAME_REFERRAL_CODE}`;
}

declare global {
  interface Window {
    ethereum?: {
      isMetaMask?: boolean;
      isCoinbaseWallet?: boolean;
      isRabby?: boolean;
      request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
      on?: (event: string, listener: (...args: unknown[]) => void) => void;
      removeListener?: (
        event: string,
        listener: (...args: unknown[]) => void,
      ) => void;
    };
  }
}

export function hasInjectedWallet(): boolean {
  return typeof window !== 'undefined' && typeof window.ethereum !== 'undefined';
}

export function getWalletProviderName(): string {
  if (typeof window === 'undefined' || !window.ethereum) return 'Web3 Wallet';
  if (window.ethereum.isRabby) return 'Rabby Wallet';
  if (window.ethereum.isCoinbaseWallet) return 'Coinbase Wallet';
  if (window.ethereum.isMetaMask) return 'MetaMask';
  return 'Web3 Wallet';
}

export function normalizeDomainInput(raw: string): string {
  const trimmed = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!trimmed) return '';
  if (trimmed.endsWith('.virtualsociety.top')) {
    return trimmed.slice(0, -4);
  }
  if (trimmed.endsWith('.virtualsociety')) {
    return trimmed;
  }
  if (!trimmed.includes('.')) {
    return `${trimmed}.virtualsociety`;
  }
  return trimmed;
}

export function extractDomainLabel(domain: string): string {
  return normalizeDomainInput(domain)
    .replace(/\.virtualsociety$/, '')
    .replace(/[^a-z0-9-]/g, '');
}

async function readJsonSafe<T extends object>(
  res: Response,
): Promise<Partial<T>> {
  try {
    const parsed = (await res.json()) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}

function buildHttpErrorMessage(
  res: Response,
  data: { error?: unknown },
  fallback: string,
): string {
  if (typeof data.error === 'string' && data.error.trim()) {
    return data.error;
  }
  const statusPart = res.status
    ? `${res.status}${res.statusText ? ` ${res.statusText}` : ''}`
    : '';
  return statusPart ? `${fallback} (${statusPart}).` : fallback;
}

export async function resolveVirtualSocietyDomain(
  domainInput: string,
): Promise<FreenameResolutionResult> {
  const normalized = normalizeDomainInput(domainInput);
  const res = await fetch(
    appPath(`/api/web3/resolve/${encodeURIComponent(normalized)}`),
  );
  const data = await readJsonSafe<FreenameResolutionResult & { error?: string }>(
    res,
  );
  if (!res.ok) {
    throw new Error(
      buildHttpErrorMessage(
        res,
        data,
        'Could not resolve .virtualsociety domain',
      ),
    );
  }
  if (typeof data.domain !== 'string') {
    throw new Error('Unexpected response while resolving domain.');
  }
  return data as FreenameResolutionResult;
}

export async function signInWithWeb3Wallet(domainInput?: string): Promise<{
  identity: Web3Identity;
  resolutionNote: string;
}> {
  if (!hasInjectedWallet() || !window.ethereum) {
    throw new Error(
      'No Web3 wallet extension detected. Install MetaMask, Rabby, or Coinbase Wallet, or continue as a Guest Explorer.',
    );
  }

  const provider = new ethers.BrowserProvider(window.ethereum);
  await provider.send('eth_requestAccounts', []);
  const signer = await provider.getSigner();
  const address = await signer.getAddress();

  const domain = domainInput?.trim()
    ? normalizeDomainInput(domainInput)
    : undefined;

  const nonceRes = await fetch(appPath('/api/auth/nonce'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address, domain }),
  });
  const nonceData = await readJsonSafe<{ message?: string; error?: string }>(
    nonceRes,
  );
  if (!nonceRes.ok || typeof nonceData.message !== 'string') {
    throw new Error(
      buildHttpErrorMessage(
        nonceRes,
        nonceData,
        'Failed to initiate wallet challenge',
      ),
    );
  }

  const signature = await signer.signMessage(nonceData.message);

  const verifyRes = await fetch(appPath('/api/auth/verify'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address, signature, domain }),
  });
  const verifyData = await readJsonSafe<{
    identity?: Web3Identity;
    resolutionNote?: string;
    error?: string;
  }>(verifyRes);
  if (!verifyRes.ok || !verifyData.identity) {
    throw new Error(
      buildHttpErrorMessage(verifyRes, verifyData, 'Wallet verification failed'),
    );
  }

  return {
    identity: verifyData.identity,
    resolutionNote: String(verifyData.resolutionNote || ''),
  };
}

export async function addWalletDomain(
  identity: Web3Identity,
  domainInput: string,
  activate: boolean = true,
): Promise<{ identity: Web3Identity; message: string }> {
  const res = await fetch(appPath('/api/wallet/domains/add'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${identity.token}`,
    },
    body: JSON.stringify({
      domain: normalizeDomainInput(domainInput),
      activate,
    }),
  });
  const data = await readJsonSafe<{
    identity?: Web3Identity;
    message?: string;
    error?: string;
  }>(res);
  if (!res.ok || !data.identity) {
    throw new Error(
      buildHttpErrorMessage(res, data, 'Could not verify domain ownership'),
    );
  }
  return {
    identity: data.identity,
    message: String(data.message || ''),
  };
}

export async function selectWalletDomain(
  identity: Web3Identity,
  domain: string,
): Promise<{ identity: Web3Identity; message: string }> {
  const res = await fetch(appPath('/api/wallet/domains/select'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${identity.token}`,
    },
    body: JSON.stringify({ domain }),
  });
  const data = await readJsonSafe<{
    identity?: Web3Identity;
    message?: string;
    error?: string;
  }>(res);
  if (!res.ok || !data.identity) {
    throw new Error(
      buildHttpErrorMessage(
        res,
        data,
        'Could not switch active .virtualsociety name',
      ),
    );
  }
  return {
    identity: data.identity,
    message: String(data.message || ''),
  };
}

export async function syncWalletPolygonDomains(
  identity: Web3Identity,
): Promise<{ identity: Web3Identity; syncedCount: number; message: string }> {
  const res = await fetch(appPath('/api/wallet/domains/sync'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${identity.token}`,
    },
  });
  const data = await readJsonSafe<{
    identity?: Web3Identity;
    syncedCount?: number;
    message?: string;
    error?: string;
  }>(res);
  if (!res.ok || !data.identity) {
    throw new Error(
      buildHttpErrorMessage(
        res,
        data,
        'Could not sync domains from Polygon Freename collection',
      ),
    );
  }
  return {
    identity: data.identity,
    syncedCount: Number(data.syncedCount || 0),
    message: String(data.message || ''),
  };
}

export async function signInAsGuest(handle?: string): Promise<Web3Identity> {
  const res = await fetch(appPath('/api/auth/guest'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ handle: handle?.trim() || '' }),
  });
  const data = await readJsonSafe<{
    identity?: Web3Identity;
    error?: string;
  }>(res);
  if (!res.ok || !data.identity) {
    throw new Error(
      buildHttpErrorMessage(res, data, 'Could not start guest session'),
    );
  }
  return data.identity;
}

export async function fetchLeaderboard(): Promise<{
  entries: LeaderboardEntry[];
  onlineCount: number;
  verifiedOnline: number;
  totalRankedOwners: number;
  storage?: 'ok' | 'read-only';
}> {
  const res = await fetch(appPath('/api/leaderboard'));
  const data = await readJsonSafe<{
    entries?: LeaderboardEntry[];
    onlineCount?: number;
    verifiedOnline?: number;
    totalRankedOwners?: number;
    storage?: 'ok' | 'read-only';
    error?: string;
  }>(res);
  if (!res.ok) {
    throw new Error(
      buildHttpErrorMessage(res, data, 'Failed to load leaderboard'),
    );
  }
  if (!Array.isArray(data.entries)) {
    throw new Error('Unexpected response while loading leaderboard.');
  }
  return {
    entries: data.entries,
    onlineCount: Number(data.onlineCount || 0),
    verifiedOnline: Number(data.verifiedOnline || 0),
    totalRankedOwners: Number(data.totalRankedOwners || 0),
    storage: data.storage,
  };
}

export async function fetchCommunityStatus(): Promise<{
  tld: string;
  supportedChain?: string;
  polygonContract?: string;
  openseaCollection?: string;
  onlineCount: number;
  verifiedOnline: number;
  leaderboardCount: number;
  storage?: 'ok' | 'read-only';
}> {
  const res = await fetch(appPath('/api/community/status'));
  const data = await readJsonSafe<{
    tld?: string;
    supportedChain?: string;
    polygonContract?: string;
    openseaCollection?: string;
    onlineCount?: number;
    verifiedOnline?: number;
    leaderboardCount?: number;
    storage?: 'ok' | 'read-only';
    error?: string;
  }>(res);
  if (!res.ok) {
    throw new Error(
      buildHttpErrorMessage(res, data, 'Failed to load community status'),
    );
  }
  if (typeof data.tld !== 'string') {
    throw new Error('Unexpected response while loading community status.');
  }
  return {
    tld: data.tld,
    supportedChain: data.supportedChain,
    polygonContract: data.polygonContract,
    openseaCollection: data.openseaCollection,
    onlineCount: Number(data.onlineCount || 0),
    verifiedOnline: Number(data.verifiedOnline || 0),
    leaderboardCount: Number(data.leaderboardCount || 0),
    storage: data.storage,
  };
}

export async function submitLeaderboardRun(
  identity: Web3Identity,
  run: {
    score: number;
    level: number;
    deliveredCount: number;
    maxCombo: number;
    vehicleId: VehicleId;
  },
): Promise<LeaderboardSubmissionResult> {
  const res = await fetch(appPath('/api/leaderboard'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${identity.token}`,
    },
    body: JSON.stringify(run),
  });
  const data = await readJsonSafe<
    LeaderboardSubmissionResult & { error?: string }
  >(res);
  if (!res.ok) {
    throw new Error(
      buildHttpErrorMessage(res, data, 'Failed to submit shift result'),
    );
  }
  if (typeof data.ranked !== 'boolean') {
    throw new Error('Unexpected response while submitting shift result.');
  }
  return data as LeaderboardSubmissionResult;
}

import { ethers } from 'ethers';
import {
  FreenameResolutionResult,
  LeaderboardEntry,
  LeaderboardSubmissionResult,
  Web3Identity,
} from './types';
import { VehicleId } from '../game/types';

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

export async function resolveVirtualSocietyDomain(
  domainInput: string,
): Promise<FreenameResolutionResult> {
  const normalized = normalizeDomainInput(domainInput);
  const res = await fetch(
    `/api/web3/resolve/${encodeURIComponent(normalized)}`,
  );
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Could not resolve .virtualsociety domain.');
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

  const nonceRes = await fetch('/api/auth/nonce', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address, domain }),
  });
  const nonceData = await nonceRes.json();
  if (!nonceRes.ok) {
    throw new Error(nonceData.error || 'Failed to initiate wallet challenge.');
  }

  const signature = await signer.signMessage(nonceData.message);

  const verifyRes = await fetch('/api/auth/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address, signature, domain }),
  });
  const verifyData = await verifyRes.json();
  if (!verifyRes.ok) {
    throw new Error(verifyData.error || 'Wallet verification failed.');
  }

  return {
    identity: verifyData.identity as Web3Identity,
    resolutionNote: String(verifyData.resolutionNote || ''),
  };
}

export async function addWalletDomain(
  identity: Web3Identity,
  domainInput: string,
  activate: boolean = true,
): Promise<{ identity: Web3Identity; message: string }> {
  const res = await fetch('/api/wallet/domains/add', {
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
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Could not verify domain ownership.');
  }
  return {
    identity: data.identity as Web3Identity,
    message: String(data.message || ''),
  };
}

export async function selectWalletDomain(
  identity: Web3Identity,
  domain: string,
): Promise<{ identity: Web3Identity; message: string }> {
  const res = await fetch('/api/wallet/domains/select', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${identity.token}`,
    },
    body: JSON.stringify({ domain }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Could not switch active .virtualsociety name.');
  }
  return {
    identity: data.identity as Web3Identity,
    message: String(data.message || ''),
  };
}

export async function signInAsGuest(handle?: string): Promise<Web3Identity> {
  const res = await fetch('/api/auth/guest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ handle: handle?.trim() || '' }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Could not start guest session.');
  }
  return data.identity as Web3Identity;
}

export async function fetchLeaderboard(): Promise<{
  entries: LeaderboardEntry[];
  onlineCount: number;
  verifiedOnline: number;
  totalRankedOwners: number;
}> {
  const res = await fetch('/api/leaderboard');
  if (!res.ok) {
    throw new Error('Failed to load leaderboard.');
  }
  return res.json();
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
  const res = await fetch('/api/leaderboard', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${identity.token}`,
    },
    body: JSON.stringify(run),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Failed to submit shift result.');
  }
  return data as LeaderboardSubmissionResult;
}

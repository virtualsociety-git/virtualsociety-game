import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ethers } from 'ethers';
import {
  computeMaxPlausibleRawScore,
  createAppServer,
  FREENAME_OPENSEA_COLLECTION_URL,
  FREENAME_POLYGON_CONTRACT,
  type PolygonCollectionVerifier,
  type ServerLogger,
} from '../server.ts';

interface MockFreenameRecord {
  status: number;
  body: unknown;
}

function createSilentLogger(captured?: {
  info: string[];
  warn: string[];
  error: string[];
}): ServerLogger {
  return {
    info: (...args: unknown[]) => {
      captured?.info.push(args.map((a) => String(a)).join(' '));
    },
    warn: (...args: unknown[]) => {
      captured?.warn.push(args.map((a) => String(a)).join(' '));
    },
    error: (...args: unknown[]) => {
      captured?.error.push(args.map((a) => String(a)).join(' '));
    },
  };
}

async function startMockFreenameServer() {
  const routes = new Map<string, MockFreenameRecord>();
  const server = http.createServer((req, res) => {
    const prefix = '/api/v1/resolver/resolve/';
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(prefix)) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    const domain = decodeURIComponent(rawUrl.slice(prefix.length).split('?')[0]);
    const entry = routes.get(domain);
    if (!entry) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ message: 'Domain not found' }));
      return;
    }
    res.statusCode = entry.status;
    res.setHeader('Content-Type', 'application/json');
    res.end(typeof entry.body === 'string' ? entry.body : JSON.stringify(entry.body));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    setDomainOwner(domain: string, ownerAddress: string) {
      const normalized = domain.toLowerCase();
      const sld = normalized.replace(/\.virtualsociety$/, '');
      routes.set(normalized, {
        status: 200,
        body: {
          data: {
            host: normalized,
            network: 'POLYGON',
            tld: 'virtualsociety',
            sld,
            tokenId: `tok-${sld}`,
            owner: ownerAddress,
            ownerAddress,
            records: [{ key: 'ETH', type: 'ADDRESS', value: ownerAddress }],
          },
        },
      });
    },
    setRaw(domain: string, status: number, body: unknown) {
      routes.set(domain.toLowerCase(), { status, body });
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function signInVerifiedOwner(
  baseUrl: string,
  wallet: ethers.HDNodeWallet,
  domain: string,
) {
  const nonceRes = await fetch(`${baseUrl}/api/auth/nonce`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address: wallet.address, domain }),
  });
  assert.equal(nonceRes.status, 200);
  const { message } = (await nonceRes.json()) as { message: string };
  const signature = await wallet.signMessage(message);

  const verifyRes = await fetch(`${baseUrl}/api/auth/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address: wallet.address, signature, domain }),
  });
  assert.equal(verifyRes.status, 200);
  return (await verifyRes.json()) as {
    identity: { id: string; token: string; displayName: string; domain: string; domainVerified: boolean };
    persisted: boolean;
    storage: string;
  };
}

async function connectWsAndWaitAuth(
  wsUrl: string,
  token: string,
  roomLevel = 1,
): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS open timeout')), 5000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS auth timeout')), 5000);
    const onMsg = (ev: MessageEvent) => {
      const parsed = JSON.parse(String(ev.data)) as { type: string; error?: string };
      if (parsed.type === 'auth:ok') {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        resolve();
      } else if (parsed.type === 'auth:error') {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        reject(new Error(parsed.error || 'auth:error'));
      }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ type: 'auth', token, roomLevel }));
  });

  return ws;
}

const TEST_SECRET = 'test-secret-key-at-least-thirty-two-characters-long';

test('P0-1: writable storage persists ranked leaderboard across restarts; read-only storage fails loudly and reports read-only', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-p0-1-'));
  const writableDir = path.join(tmpRoot, 'writable-data');
  const mockFreename = await startMockFreenameServer();
  const walletA = ethers.Wallet.createRandom();
  const walletB = ethers.Wallet.createRandom();
  mockFreename.setDomainOwner('alpha.virtualsociety', walletA.address);
  mockFreename.setDomainOwner('beta.virtualsociety', walletB.address);

  try {
    // 1. Writable storage test across server restart
    const srv1 = await createAppServer({
      port: 0,
      isProd: false,
      mountVite: false,
      dataDir: writableDir,
      sessionSecret: TEST_SECRET,
      freenameApiBase: mockFreename.baseUrl,
      polygonVerifier: null,
      minRunDurationMs: 20,
      logger: createSilentLogger(),
    });
    const port1 = await srv1.listen();
    const base1 = `http://127.0.0.1:${port1}`;
    const wsBase1 = `ws://127.0.0.1:${port1}/ws`;

    const status1 = (await (await fetch(`${base1}/api/community/status`)).json()) as {
      storage: string;
    };
    assert.equal(status1.storage, 'ok');

    const authA = await signInVerifiedOwner(base1, walletA, 'alpha.virtualsociety');
    const authB = await signInVerifiedOwner(base1, walletB, 'beta.virtualsociety');
    assert.equal(authA.persisted, true);
    assert.equal(authA.storage, 'ok');

    const wsA = await connectWsAndWaitAuth(wsBase1, authA.identity.token, 1);
    const wsB = await connectWsAndWaitAuth(wsBase1, authB.identity.token, 1);
    wsA.send(JSON.stringify({ type: 'run:start', roomLevel: 1 }));
    await new Promise((r) => setTimeout(r, 40));

    const postRes = await fetch(`${base1}/api/leaderboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authA.identity.token}`,
      },
      body: JSON.stringify({
        score: 3200,
        level: 1,
        deliveredCount: 4,
        maxCombo: 4,
        vehicleId: 'classic_van',
      }),
    });
    const postJson = (await postRes.json()) as {
      ranked: boolean;
      persisted: boolean;
      storage: string;
    };
    assert.equal(postJson.ranked, true);
    assert.equal(postJson.persisted, true);
    assert.equal(postJson.storage, 'ok');

    wsA.close();
    wsB.close();
    await srv1.close();

    // Boot fresh server pointing to same writableDir
    const srv2 = await createAppServer({
      port: 0,
      isProd: false,
      mountVite: false,
      dataDir: writableDir,
      sessionSecret: TEST_SECRET,
      freenameApiBase: mockFreename.baseUrl,
      polygonVerifier: null,
      logger: createSilentLogger(),
    });
    const port2 = await srv2.listen();
    const lb2 = (await (
      await fetch(`http://127.0.0.1:${port2}/api/leaderboard`)
    ).json()) as {
      storage: string;
      entries: { domain: string; bestScore: number }[];
    };
    assert.equal(lb2.storage, 'ok');
    assert.equal(lb2.entries.length, 1);
    assert.equal(lb2.entries[0].domain, 'alpha.virtualsociety');
    assert.equal(lb2.entries[0].bestScore, Math.round(3200 * 1.25));
    await srv2.close();

    // 2. Unwritable storage test (ENOTDIR under regular file even as root)
    const blockerFile = path.join(tmpRoot, 'blocker-file');
    fs.writeFileSync(blockerFile, 'not-a-dir', 'utf8');
    const captured = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const roDir = path.join(blockerFile, 'nested-data');

    const srvRo = await createAppServer({
      port: 0,
      isProd: false,
      mountVite: false,
      dataDir: roDir,
      sessionSecret: TEST_SECRET,
      freenameApiBase: mockFreename.baseUrl,
      polygonVerifier: null,
      minRunDurationMs: 20,
      logger: createSilentLogger(captured),
    });
    const portRo = await srvRo.listen();
    const baseRo = `http://127.0.0.1:${portRo}`;

    assert.ok(
      captured.error.some((line) => line.includes('[VirtualSociety][STORAGE]')),
      'Read-only boot failure must emit error-level storage log',
    );
    const roStatus = (await (await fetch(`${baseRo}/api/community/status`)).json()) as {
      storage: string;
    };
    assert.equal(roStatus.storage, 'read-only');

    const authRoA = await signInVerifiedOwner(baseRo, walletA, 'alpha.virtualsociety');
    assert.equal(authRoA.persisted, false);
    assert.equal(authRoA.storage, 'read-only');

    const authRoB = await signInVerifiedOwner(baseRo, walletB, 'beta.virtualsociety');
    const wsRoA = await connectWsAndWaitAuth(`ws://127.0.0.1:${portRo}/ws`, authRoA.identity.token, 1);
    const wsRoB = await connectWsAndWaitAuth(`ws://127.0.0.1:${portRo}/ws`, authRoB.identity.token, 1);
    wsRoA.send(JSON.stringify({ type: 'run:start', roomLevel: 1 }));
    await new Promise((r) => setTimeout(r, 40));

    const roPost = (await (
      await fetch(`${baseRo}/api/leaderboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authRoA.identity.token}`,
        },
        body: JSON.stringify({
          score: 2100,
          level: 1,
          deliveredCount: 3,
          maxCombo: 3,
          vehicleId: 'classic_van',
        }),
      })
    ).json()) as { ranked: boolean; persisted: boolean; storage: string; reason: string };

    assert.equal(roPost.ranked, true);
    assert.equal(roPost.persisted, false);
    assert.equal(roPost.storage, 'read-only');
    assert.match(roPost.reason, /read-only/i);

    wsRoA.close();
    wsRoB.close();
    await srvRo.close();
  } finally {
    await mockFreename.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P0-2 & P0-3: high-combo plausible score succeeds, implausible score 400 preserves currentRun for valid retry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-p0-23-'));
  const mockFreename = await startMockFreenameServer();
  const walletA = ethers.Wallet.createRandom();
  const walletB = ethers.Wallet.createRandom();
  mockFreename.setDomainOwner('driver1.virtualsociety', walletA.address);
  mockFreename.setDomainOwner('driver2.virtualsociety', walletB.address);

  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonVerifier: null,
    minRunDurationMs: 20,
    logger: createSilentLogger(),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}/ws`;

    // Verify high-combo ceiling exceeds old naive 128,000 limit
    const ceiling = computeMaxPlausibleRawScore({
      deliveredCount: 25,
      level: 5,
      maxCombo: 50,
    });
    assert.ok(ceiling > 160_000, `Expected ceiling > 160,000, got ${ceiling}`);

    const authA = await signInVerifiedOwner(base, walletA, 'driver1.virtualsociety');
    const authB = await signInVerifiedOwner(base, walletB, 'driver2.virtualsociety');
    const wsA = await connectWsAndWaitAuth(wsBase, authA.identity.token, 5);
    const wsB = await connectWsAndWaitAuth(wsBase, authB.identity.token, 5);

    wsA.send(JSON.stringify({ type: 'run:start', roomLevel: 5 }));
    await new Promise((r) => setTimeout(r, 40));

    // 1. Out-of-bounds score (< 0) -> 400
    const badNeg = await fetch(`${base}/api/leaderboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authA.identity.token}`,
      },
      body: JSON.stringify({
        score: -10,
        level: 5,
        deliveredCount: 25,
        maxCombo: 50,
      }),
    });
    assert.equal(badNeg.status, 400);

    // 2. Implausible high score for 1 delivery -> 400
    const badCheat = await fetch(`${base}/api/leaderboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authA.identity.token}`,
      },
      body: JSON.stringify({
        score: 50_000,
        level: 1,
        deliveredCount: 1,
        maxCombo: 1,
      }),
    });
    assert.equal(badCheat.status, 400);

    // 3. Same run MUST still be unsubmitted and accept a legitimate high-combo score (155,000 > old 128,000 bug)
    const goodRes = await fetch(`${base}/api/leaderboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authA.identity.token}`,
      },
      body: JSON.stringify({
        score: 155_000,
        level: 5,
        deliveredCount: 25,
        maxCombo: 50,
        vehicleId: 'armored_van',
      }),
    });
    assert.equal(goodRes.status, 200);
    const goodJson = (await goodRes.json()) as { ranked: boolean; recordedScore: number };
    assert.equal(goodJson.ranked, true);
    assert.equal(goodJson.recordedScore, Math.round(155_000 * 1.25));

    // 4. Subsequent replay of same run is rejected
    const replayRes = await fetch(`${base}/api/leaderboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authA.identity.token}`,
      },
      body: JSON.stringify({
        score: 155_000,
        level: 5,
        deliveredCount: 25,
        maxCombo: 50,
      }),
    });
    const replayJson = (await replayRes.json()) as { ranked: boolean };
    assert.equal(replayJson.ranked, false);

    wsA.close();
    wsB.close();
  } finally {
    await srv.close();
    await mockFreename.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-4 & P2-9: mid-run WS disconnect/reconnect within grace preserves run & opponents, explicit logout clears, state never creates run', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-p1-4-'));
  const mockFreename = await startMockFreenameServer();
  const walletA = ethers.Wallet.createRandom();
  const walletB = ethers.Wallet.createRandom();
  mockFreename.setDomainOwner('reconna.virtualsociety', walletA.address);
  mockFreename.setDomainOwner('reconnb.virtualsociety', walletB.address);

  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonVerifier: null,
    minRunDurationMs: 25,
    reconnectGraceMs: 120,
    logger: createSilentLogger(),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}/ws`;

    const authA = await signInVerifiedOwner(base, walletA, 'reconna.virtualsociety');
    const authB = await signInVerifiedOwner(base, walletB, 'reconnb.virtualsociety');

    // P2-9: state message alone without run:start does NOT create activeRun
    const wsA0 = await connectWsAndWaitAuth(wsBase, authA.identity.token, 2);
    const wsB0 = await connectWsAndWaitAuth(wsBase, authB.identity.token, 2);
    wsA0.send(JSON.stringify({ type: 'state', roomLevel: 2, x: 5, z: 5, score: 1500 }));
    await new Promise((r) => setTimeout(r, 40));

    const noStartRes = (await (
      await fetch(`${base}/api/leaderboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authA.identity.token}`,
        },
        body: JSON.stringify({ score: 1500, level: 2, deliveredCount: 3, maxCombo: 3 }),
      })
    ).json()) as { ranked: boolean };
    assert.equal(noStartRes.ranked, false, 'state WS updates without run:start must not rank');

    // P1-4a: Unexpected WS close -> reconnect within grace with auth ONLY -> still ranks!
    wsA0.send(JSON.stringify({ type: 'run:start', roomLevel: 2 }));
    await new Promise((r) => setTimeout(r, 20));
    wsA0.close();
    wsB0.close();
    await new Promise((r) => setTimeout(r, 25));

    const wsA1 = await connectWsAndWaitAuth(wsBase, authA.identity.token, 2);
    await new Promise((r) => setTimeout(r, 25));

    const reconnectRes = (await (
      await fetch(`${base}/api/leaderboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authA.identity.token}`,
        },
        body: JSON.stringify({ score: 2500, level: 2, deliveredCount: 4, maxCombo: 3 }),
      })
    ).json()) as { ranked: boolean; opponents?: string[] };
    assert.equal(reconnectRes.ranked, true);
    assert.deepEqual(reconnectRes.opponents, ['reconnb']);

    // P1-4b: Explicit logout clears activeRuns immediately
    const wsB1 = await connectWsAndWaitAuth(wsBase, authB.identity.token, 2);
    wsA1.send(JSON.stringify({ type: 'run:start', roomLevel: 2 }));
    await new Promise((r) => setTimeout(r, 35));
    wsA1.send(JSON.stringify({ type: 'logout' }));
    await new Promise((r) => setTimeout(r, 20));
    wsA1.close();

    const wsA2 = await connectWsAndWaitAuth(wsBase, authA.identity.token, 2);
    const afterLogoutRes = (await (
      await fetch(`${base}/api/leaderboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authA.identity.token}`,
        },
        body: JSON.stringify({ score: 2500, level: 2, deliveredCount: 4, maxCombo: 3 }),
      })
    ).json()) as { ranked: boolean };
    assert.equal(afterLogoutRes.ranked, false, 'Explicit logout must invalidate active run');

    // P1-4c: Waiting past reconnectGraceMs (120ms) expires disconnected active run
    wsA2.send(JSON.stringify({ type: 'run:start', roomLevel: 2 }));
    await new Promise((r) => setTimeout(r, 35));
    wsA2.close();
    wsB1.close();
    await new Promise((r) => setTimeout(r, 170));

    const expiredRes = (await (
      await fetch(`${base}/api/leaderboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authA.identity.token}`,
        },
        body: JSON.stringify({ score: 2500, level: 2, deliveredCount: 4, maxCombo: 3 }),
      })
    ).json()) as { ranked: boolean };
    assert.equal(expiredRes.ranked, false, 'Run must expire once reconnectGraceMs elapses');
  } finally {
    await srv.close();
    await mockFreename.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-5: structured leaderboard REJECT (warn) and ACCEPT (info) logs emitted with rule & counts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-p1-5-'));
  const mockFreename = await startMockFreenameServer();
  const walletA = ethers.Wallet.createRandom();
  const walletB = ethers.Wallet.createRandom();
  mockFreename.setDomainOwner('loga.virtualsociety', walletA.address);
  mockFreename.setDomainOwner('logb.virtualsociety', walletB.address);

  const captured = { info: [] as string[], warn: [] as string[], error: [] as string[] };
  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonVerifier: null,
    minRunDurationMs: 40,
    logger: createSilentLogger(captured),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}/ws`;

    // Guest rejection
    const guestRes = (await (
      await fetch(`${base}/api/auth/guest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handle: 'GuestOne' }),
      })
    ).json()) as { identity: { token: string } };
    await fetch(`${base}/api/leaderboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guestRes.identity.token}`,
      },
      body: JSON.stringify({ score: 500, level: 1, deliveredCount: 1, maxCombo: 1 }),
    });
    assert.ok(
      captured.warn.some(
        (line) =>
          line.includes('[VirtualSociety][Leaderboard][REJECT]') &&
          line.includes('rule1_verified_domain_required'),
      ),
    );

    // Solo verified owner rejection
    const authA = await signInVerifiedOwner(base, walletA, 'loga.virtualsociety');
    const wsA = await connectWsAndWaitAuth(wsBase, authA.identity.token, 1);
    wsA.send(JSON.stringify({ type: 'run:start', roomLevel: 1 }));
    await new Promise((r) => setTimeout(r, 60));
    await fetch(`${base}/api/leaderboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authA.identity.token}`,
      },
      body: JSON.stringify({ score: 500, level: 1, deliveredCount: 1, maxCombo: 1 }),
    });
    assert.ok(
      captured.warn.some(
        (line) =>
          line.includes('[VirtualSociety][Leaderboard][REJECT]') &&
          line.includes('rule5_verified_opponent_required'),
      ),
    );

    // Accepted match
    const authB = await signInVerifiedOwner(base, walletB, 'logb.virtualsociety');
    const wsB = await connectWsAndWaitAuth(wsBase, authB.identity.token, 1);
    wsA.send(JSON.stringify({ type: 'run:start', roomLevel: 1 }));
    await new Promise((r) => setTimeout(r, 60));
    await fetch(`${base}/api/leaderboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authA.identity.token}`,
      },
      body: JSON.stringify({ score: 1500, level: 1, deliveredCount: 3, maxCombo: 2 }),
    });
    assert.ok(
      captured.info.some(
        (line) =>
          line.includes('[VirtualSociety][Leaderboard][ACCEPT]') &&
          line.includes('loga.virtualsociety') &&
          line.includes('"opponentCount":1'),
      ),
    );

    wsA.close();
    wsB.close();
  } finally {
    await srv.close();
    await mockFreename.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-6 & P2-10: unknown /api and plain HTTP /ws return 404 JSON in prod mode while SPA sets strict CSP & X-Frame-Options', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-p1-6-'));
  const dataDir = path.join(tmpRoot, 'data');
  const distDir = path.join(tmpRoot, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(
    path.join(distDir, 'index.html'),
    '<!doctype html><html><body><div id="root"></div></body></html>',
    'utf8',
  );

  const srv = await createAppServer({
    port: 0,
    isProd: true,
    dataDir,
    distDir,
    sessionSecret: TEST_SECRET,
    frameAncestors: "'none'",
    polygonVerifier: null,
    logger: createSilentLogger(),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;

    const api404 = await fetch(`${base}/api/does-not-exist`);
    assert.equal(api404.status, 404);
    assert.match(api404.headers.get('content-type') ?? '', /application\/json/);

    const ws404 = await fetch(`${base}/ws`);
    assert.equal(ws404.status, 404);
    assert.match(ws404.headers.get('content-type') ?? '', /application\/json/);

    const spaRes = await fetch(`${base}/some/client/route`);
    assert.equal(spaRes.status, 200);
    assert.match(spaRes.headers.get('content-type') ?? '', /text\/html/);

    assert.equal(spaRes.headers.get('x-frame-options'), 'DENY');
    const csp = spaRes.headers.get('content-security-policy') ?? '';
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /form-action 'self'/);
    assert.match(csp, /(?:^|;\s*)script-src 'self'(?:;|$)/);

    // Also verify iframe-host mode (when CSP_HEADER_VALUE includes framing origins) omits X-Frame-Options DENY
    const iframeSrv = await createAppServer({
      port: 0,
      isProd: true,
      dataDir,
      distDir,
      sessionSecret: TEST_SECRET,
      frameAncestors: "'self' https://aistudio.google.com",
      polygonVerifier: null,
      logger: createSilentLogger(),
    });
    try {
      const iframePort = await iframeSrv.listen();
      const iframeRes = await fetch(`http://127.0.0.1:${iframePort}/`);
      assert.equal(iframeRes.headers.get('x-frame-options'), null);
      assert.match(
        iframeRes.headers.get('content-security-policy') ?? '',
        /frame-ancestors 'self' https:\/\/aistudio\.google\.com/,
      );
    } finally {
      await iframeSrv.close();
    }
  } finally {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P1-7: rate limiter respects trustProxy=false, production default trustProxy=1, and TRUST_PROXY=0 override', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-p1-7-'));
  const prevTrustProxy = process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY;

  const srvNoTrust = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: path.join(tmpDir, 'd1'),
    sessionSecret: TEST_SECRET,
    trustProxy: false,
    polygonVerifier: null,
    logger: createSilentLogger(),
  });
  // When isProd=true and TRUST_PROXY is unset, trust proxy defaults to 1
  const srvProdDefaultTrust = await createAppServer({
    port: 0,
    isProd: true,
    mountVite: false,
    dataDir: path.join(tmpDir, 'd2'),
    sessionSecret: TEST_SECRET,
    polygonVerifier: null,
    logger: createSilentLogger(),
  });
  process.env.TRUST_PROXY = '0';
  const srvProdEnvDisabled = await createAppServer({
    port: 0,
    isProd: true,
    mountVite: false,
    dataDir: path.join(tmpDir, 'd3'),
    sessionSecret: TEST_SECRET,
    polygonVerifier: null,
    logger: createSilentLogger(),
  });
  if (prevTrustProxy === undefined) {
    delete process.env.TRUST_PROXY;
  } else {
    process.env.TRUST_PROXY = prevTrustProxy;
  }

  try {
    const port1 = await srvNoTrust.listen();
    const base1 = `http://127.0.0.1:${port1}`;

    // Send 31 requests with distinct spoofed X-Forwarded-For headers; all must hit 127.0.0.1 bucket and 31st gets 429
    let lastStatus = 0;
    for (let i = 0; i < 31; i++) {
      const r = await fetch(`${base1}/api/auth/guest`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `203.0.113.${i + 1}`,
        },
        body: JSON.stringify({ handle: `user${i}` }),
      });
      lastStatus = r.status;
    }
    assert.equal(lastStatus, 429, 'Spoofed X-Forwarded-For must NOT bypass rate limiter');

    // With isProd=true and unset TRUST_PROXY (defaults to trust proxy = 1), distinct forwarded IPs get distinct buckets
    const port2 = await srvProdDefaultTrust.listen();
    const base2 = `http://127.0.0.1:${port2}`;
    for (let i = 0; i < 35; i++) {
      const r = await fetch(`${base2}/api/auth/guest`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `198.51.100.${i + 1}`,
        },
        body: JSON.stringify({ handle: `proxied${i}` }),
      });
      assert.equal(r.status, 200);
    }

    // With TRUST_PROXY=0 even in production, forwarded headers are ignored
    const port3 = await srvProdEnvDisabled.listen();
    const base3 = `http://127.0.0.1:${port3}`;
    let prodDisabledStatus = 0;
    for (let i = 0; i < 31; i++) {
      const r = await fetch(`${base3}/api/auth/guest`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `192.0.2.${i + 1}`,
        },
        body: JSON.stringify({ handle: `prodzero${i}` }),
      });
      prodDisabledStatus = r.status;
    }
    assert.equal(prodDisabledStatus, 429, 'TRUST_PROXY=0 must disable trust proxy in production');
  } finally {
    await srvNoTrust.close();
    await srvProdDefaultTrust.close();
    await srvProdEnvDisabled.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-8: production refuses missing or short SESSION_SECRET in process and factory', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-p1-8-'));
  try {
    await assert.rejects(
      () =>
        createAppServer({
          port: 0,
          isProd: true,
          dataDir: tmpDir,
          sessionSecret: 'too-short',
          logger: createSilentLogger(),
        }),
      /SESSION_SECRET/,
    );

    const child = spawnSync(process.execPath, ['server.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        SESSION_SECRET: '',
        PORT: '0',
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.notEqual(child.status, 0, 'Production process without SESSION_SECRET must exit non-zero');
    assert.match(`${child.stderr}${child.stdout}`, /SESSION_SECRET/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2-11: malformed 200 Freename payload yields unreadable (502 on add) rather than not_found', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-p2-11-'));
  const mockFreename = await startMockFreenameServer();
  const walletA = ethers.Wallet.createRandom();
  mockFreename.setRaw('weird.virtualsociety', 200, {});

  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonVerifier: null,
    logger: createSilentLogger(),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;

    const weirdRes = (await (
      await fetch(`${base}/api/web3/resolve/weird.virtualsociety`)
    ).json()) as { status: string; exists: boolean };
    assert.equal(weirdRes.status, 'unreadable');
    assert.equal(weirdRes.exists, false);

    const missingRes = (await (
      await fetch(`${base}/api/web3/resolve/unminted.virtualsociety`)
    ).json()) as { status: string; exists: boolean };
    assert.equal(missingRes.status, 'not_found');
    assert.equal(missingRes.exists, false);

    // Sign in wallet without domain, then try to add unreadable domain -> 502 (never 404)
    const nonceRes = await fetch(`${base}/api/auth/nonce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: walletA.address }),
    });
    const { message } = (await nonceRes.json()) as { message: string };
    const signature = await walletA.signMessage(message);
    const verifyRes = (await (
      await fetch(`${base}/api/auth/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: walletA.address, signature }),
      })
    ).json()) as { identity: { token: string } };

    const addRes = await fetch(`${base}/api/wallet/domains/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${verifyRes.identity.token}`,
      },
      body: JSON.stringify({ domain: 'weird.virtualsociety' }),
    });
    assert.equal(addRes.status, 502);
  } finally {
    await srv.close();
    await mockFreename.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2-12: guest handles suffix (Guest), block verified owner collisions with 409, and persisted leaderboard caps at 200 entries', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-p2-12-'));
  const mockFreename = await startMockFreenameServer();
  const walletA = ethers.Wallet.createRandom();
  const walletB = ethers.Wallet.createRandom();
  mockFreename.setDomainOwner('corporates.virtualsociety', walletA.address);
  mockFreename.setDomainOwner('rival.virtualsociety', walletB.address);

  // Seed 205 entries before startup to verify cap at 200 by bestScore
  const seededLeaderboard = Array.from({ length: 205 }, (_, i) => ({
    id: `seed-${i}`,
    playerId: `wallet:0x${i.toString(16).padStart(40, '0')}`,
    displayName: `seed${i}`,
    domain: `seed${i}.virtualsociety`,
    domainVerified: true,
    walletShort: '0x0000...0000',
    accentColor: '#22d3ee',
    bestScore: 1000 + i,
    totalScore: 1000 + i,
    totalDeliveries: 5,
    bestCombo: 2,
    highestLevel: 1,
    domainMatchesPlayed: 1,
    opponentsFaced: 1,
    ownedDomains: [`seed${i}.virtualsociety`],
    nameHistory: [],
    vehicleId: 'classic_van',
    updatedAt: Date.now(),
  }));
  fs.writeFileSync(
    path.join(tmpDir, 'virtualsociety-state.json'),
    JSON.stringify({ walletProfiles: {}, leaderboard: seededLeaderboard, chatHistory: [] }),
    'utf8',
  );

  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonVerifier: null,
    minRunDurationMs: 20,
    logger: createSilentLogger(),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}/ws`;

    // Startup truncated seeded 205 entries to top 200 (dropping 1000..1004)
    const status0 = (await (await fetch(`${base}/api/community/status`)).json()) as {
      leaderboardCount: number;
    };
    assert.equal(status0.leaderboardCount, 200);

    // Blank guest handle gets (Guest) suffix
    const blankGuest = (await (
      await fetch(`${base}/api/auth/guest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handle: '   ' }),
      })
    ).json()) as { identity: { displayName: string } };
    assert.match(blankGuest.identity.displayName, /^Explorer-[0-9A-F]{4} \(Guest\)$/);

    // Verified owner attaches corporates.virtualsociety -> guest handle 'corporates' must 409!
    const authA = await signInVerifiedOwner(base, walletA, 'corporates.virtualsociety');
    const authB = await signInVerifiedOwner(base, walletB, 'rival.virtualsociety');

    const conflictGuest = await fetch(`${base}/api/auth/guest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handle: 'Corporates' }),
    });
    assert.equal(conflictGuest.status, 409);

    // Submit high score (5000 raw -> 6250 final) -> total stays 200 and rank is 1
    const wsA = await connectWsAndWaitAuth(wsBase, authA.identity.token, 1);
    const wsB = await connectWsAndWaitAuth(wsBase, authB.identity.token, 1);
    wsA.send(JSON.stringify({ type: 'run:start', roomLevel: 1 }));
    await new Promise((r) => setTimeout(r, 40));

    const postRes = (await (
      await fetch(`${base}/api/leaderboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authA.identity.token}`,
        },
        body: JSON.stringify({ score: 5000, level: 2, deliveredCount: 6, maxCombo: 5 }),
      })
    ).json()) as { ranked: boolean; rank: number; totalEntries: number };

    assert.equal(postRes.ranked, true);
    assert.equal(postRes.rank, 1);
    assert.equal(postRes.totalEntries, 200);

    wsA.close();
    wsB.close();
  } finally {
    await srv.close();
    await mockFreename.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Polygon collection (0x465ea4...bee65): auto-discovers .virtualsociety domains on sign-in, authorizes selection via ownerOf, rejects non-Polygon chains, and syncs transfers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-polygon-'));
  const mockFreename = await startMockFreenameServer();
  const walletA = ethers.Wallet.createRandom();
  const walletB = ethers.Wallet.createRandom();

  // In-memory mock of Polygon ERC-721 Freename collection 0x465ea4967479a96d4490d575b5a6cc2b4a4bee65
  const polygonTokens = new Map<
    string,
    { domain: string; name: string; owner: string }
  >([
    [
      '1001',
      {
        domain: 'corporates.virtualsociety',
        name: 'corporates',
        owner: walletA.address.toLowerCase(),
      },
    ],
    [
      '1002',
      {
        domain: 'soulbound.virtualsociety',
        name: 'soulbound',
        owner: walletA.address.toLowerCase(),
      },
    ],
  ]);

  const mockPolygonVerifier: PolygonCollectionVerifier = {
    async discoverOwnedDomains(walletAddress) {
      const target = walletAddress.toLowerCase();
      const domains = [];
      for (const [tokenId, entry] of polygonTokens.entries()) {
        if (entry.owner === target) {
          domains.push({
            domain: entry.domain,
            name: entry.name,
            tokenId,
            network: 'POLYGON' as const,
            gatewayUrl: `https://${entry.name}.virtualsociety.top`,
          });
        }
      }
      return { status: 'ok', domains };
    },
    async verifyTokenOwner(tokenId) {
      const entry = polygonTokens.get(tokenId);
      if (!entry) return { status: 'not_found' };
      return { status: 'ok', owner: entry.owner };
    },
  };

  // Non-Polygon domain in Freename resolver (must be rejected with Polygon-only message)
  mockFreename.setRaw('bnbname.virtualsociety', 200, {
    data: {
      host: 'bnbname.virtualsociety',
      network: 'BSC',
      tld: 'virtualsociety',
      sld: 'bnbname',
      tokenId: '7777',
      owner: walletA.address,
      ownerAddress: walletA.address,
      records: [],
    },
  });

  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonVerifier: mockPolygonVerifier,
    logger: createSilentLogger(),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;

    // 1. /api/community/status advertises official Polygon contract & OpenSea collection
    const statusJson = (await (await fetch(`${base}/api/community/status`)).json()) as {
      supportedChain: string;
      polygonContract: string;
      openseaCollection: string;
      registrar: string;
    };
    assert.equal(statusJson.supportedChain, 'POLYGON');
    assert.equal(statusJson.polygonContract, FREENAME_POLYGON_CONTRACT);
    assert.equal(statusJson.openseaCollection, FREENAME_OPENSEA_COLLECTION_URL);
    assert.equal(
      statusJson.registrar,
      'https://freename.com/discover/virtualsociety?ref=analyze-alan-okay',
    );

    // 2. Sign in WITHOUT entering a domain -> automatically discovers both Polygon .virtualsociety domains
    const nonceRes = await fetch(`${base}/api/auth/nonce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: walletA.address }),
    });
    assert.equal(nonceRes.status, 200);
    const { message } = (await nonceRes.json()) as { message: string };
    const signature = await walletA.signMessage(message);

    const verifyRes = await fetch(`${base}/api/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: walletA.address, signature }),
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = (await verifyRes.json()) as {
      identity: {
        token: string;
        displayName: string;
        domain: string;
        domainVerified: boolean;
        domainNetwork: string;
        ownedDomains: { domain: string; tokenId: string }[];
      };
    };
    assert.equal(verifyJson.identity.domainVerified, true);
    assert.equal(verifyJson.identity.domain, 'corporates.virtualsociety');
    assert.equal(verifyJson.identity.displayName, 'corporates');
    assert.equal(verifyJson.identity.domainNetwork, 'POLYGON');
    assert.equal(verifyJson.identity.ownedDomains.length, 2);

    const tokenA = verifyJson.identity.token;

    // 3. Selecting another owned Polygon domain verifies ownerOf(tokenId) and switches active name
    const selectRes = await fetch(`${base}/api/wallet/domains/select`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ domain: 'soulbound.virtualsociety' }),
    });
    assert.equal(selectRes.status, 200);
    const selectJson = (await selectRes.json()) as {
      identity: {
        displayName: string;
        domain: string;
        nameHistory: { domain: string; switchedOutAt: number | null }[];
      };
    };
    assert.equal(selectJson.identity.displayName, 'soulbound');
    assert.equal(selectJson.identity.domain, 'soulbound.virtualsociety');
    assert.equal(selectJson.identity.nameHistory.length, 2);

    // 4. Adding a non-Polygon domain (BSC) is rejected with 403 explaining Polygon support
    const bscAddRes = await fetch(`${base}/api/wallet/domains/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ domain: 'bnbname.virtualsociety' }),
    });
    assert.equal(bscAddRes.status, 403);
    const bscJson = (await bscAddRes.json()) as { error: string };
    assert.match(bscJson.error, /Polygon Chain is supported currently/i);

    // 5. Simulate on-chain Polygon NFT transfer of tokenId 1001 (corporates.virtualsociety) to walletB
    polygonTokens.set('1001', {
      domain: 'corporates.virtualsociety',
      name: 'corporates',
      owner: walletB.address.toLowerCase(),
    });

    // Attempting to select corporates.virtualsociety now fails live ownerOf authorization (403) and revokes it
    const unauthSelectRes = await fetch(`${base}/api/wallet/domains/select`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ domain: 'corporates.virtualsociety' }),
    });
    assert.equal(unauthSelectRes.status, 403);
    const unauthSelectJson = (await unauthSelectRes.json()) as {
      error: string;
      identity: { ownedDomains: { domain: string }[]; domain: string };
    };
    assert.match(unauthSelectJson.error, /Not authorized/i);
    assert.equal(unauthSelectJson.identity.ownedDomains.length, 1);
    assert.equal(unauthSelectJson.identity.domain, 'soulbound.virtualsociety');

    // 6. Mint a new Polygon domain (nebula.virtualsociety) to walletA and verify /api/wallet/domains/sync picks it up
    polygonTokens.set('1003', {
      domain: 'nebula.virtualsociety',
      name: 'nebula',
      owner: walletA.address.toLowerCase(),
    });
    const syncRes = await fetch(`${base}/api/wallet/domains/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
    });
    assert.equal(syncRes.status, 200);
    const syncJson = (await syncRes.json()) as {
      syncedCount: number;
      identity: { ownedDomains: { domain: string }[] };
    };
    assert.equal(syncJson.syncedCount, 2);
    assert.deepEqual(
      syncJson.identity.ownedDomains.map((d) => d.domain).sort(),
      ['nebula.virtualsociety', 'soulbound.virtualsociety'],
    );
  } finally {
    await srv.close();
    await mockFreename.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('wallet/domains/add falls back to Polygon ERC-721 verifier when Freename HTTP resolver is unreachable, and revocation syncs leaderboard metadata', async () => {
  const walletA = ethers.Wallet.createRandom();
  const walletB = ethers.Wallet.createRandom();

  // Start mock Freename server then close it immediately so HTTP resolver is unreachable
  const deadFreename = await startMockFreenameServer();
  await deadFreename.close();

  const polygonTokens = new Map<
    string,
    { domain: string; name: string; owner: string }
  >([
    [
      '2001',
      {
        domain: 'alpha.virtualsociety',
        name: 'alpha',
        owner: walletA.address.toLowerCase(),
      },
    ],
    [
      '2002',
      {
        domain: 'beta.virtualsociety',
        name: 'beta',
        owner: walletB.address.toLowerCase(),
      },
    ],
    [
      '2003',
      {
        domain: 'gamma.virtualsociety',
        name: 'gamma',
        owner: walletA.address.toLowerCase(),
      },
    ],
  ]);

  const mockPolygonVerifier: PolygonCollectionVerifier = {
    async verifyTokenOwner(tokenId: string) {
      const tok = polygonTokens.get(tokenId);
      if (!tok) return { status: 'not_found' };
      return { status: 'ok', owner: tok.owner };
    },
    async discoverOwnedDomains(walletAddress: string) {
      const target = walletAddress.toLowerCase();
      const domains = Array.from(polygonTokens.entries())
        .filter(([, v]) => v.owner === target)
        .map(([tokenId, v]) => ({
          domain: v.domain,
          name: v.name,
          tokenId,
          network: 'POLYGON' as const,
          gatewayUrl: `https://${v.name}.virtualsociety.top`,
        }));
      return { status: 'ok', domains };
    },
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-poly-fallback-'));
  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: deadFreename.baseUrl,
    polygonVerifier: mockPolygonVerifier,
    minRunDurationMs: 20,
    logger: createSilentLogger(),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    async function signIn(w: ethers.HDNodeWallet) {
      const nRes = await fetch(`${base}/api/auth/nonce`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: w.address }),
      });
      const { message } = (await nRes.json()) as { message: string };
      const sig = await w.signMessage(message);
      const vRes = await fetch(`${base}/api/auth/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: w.address, signature: sig }),
      });
      return ((await vRes.json()) as { identity: { token: string } }).identity.token;
    }

    const tokenA = await signIn(walletA);
    const tokenB = await signIn(walletB);

    // Mint a brand-new domain delta.virtualsociety to walletA and attach it via /add while Freename HTTP is down
    polygonTokens.set('2004', {
      domain: 'delta.virtualsociety',
      name: 'delta',
      owner: walletA.address.toLowerCase(),
    });
    const addRes = await fetch(`${base}/api/wallet/domains/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ domain: 'delta.virtualsociety', activate: true }),
    });
    assert.equal(addRes.status, 200);
    const addJson = (await addRes.json()) as {
      identity: { displayName: string; domain: string };
    };
    assert.equal(addJson.identity.displayName, 'delta');
    assert.equal(addJson.identity.domain, 'delta.virtualsociety');

    // Run a quick valid multiplayer match between walletA and walletB so walletA is on the leaderboard
    const wsA = await connectWsAndWaitAuth(wsUrl, tokenA, 1);
    const wsB = await connectWsAndWaitAuth(wsUrl, tokenB, 1);
    try {
      wsA.send(JSON.stringify({ type: 'run:start', roomLevel: 1 }));
      wsB.send(JSON.stringify({ type: 'run:start', roomLevel: 1 }));
      await new Promise((r) => setTimeout(r, 40));

      const subRes = await fetch(`${base}/api/leaderboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          score: 1200,
          level: 1,
          deliveredCount: 4,
          maxCombo: 2,
          vehicleId: 'classic_van',
        }),
      });
      assert.equal(subRes.status, 200);
      const subJson = (await subRes.json()) as { ranked: boolean };
      assert.equal(subJson.ranked, true);
    } finally {
      wsA.close();
      wsB.close();
    }

    // Transfer ALL walletA domains away on-chain, then select each to trigger verification revocation
    for (const tid of ['2001', '2003', '2004']) {
      const entry = polygonTokens.get(tid)!;
      polygonTokens.set(tid, { ...entry, owner: walletB.address.toLowerCase() });
      const selRes = await fetch(`${base}/api/wallet/domains/select`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({ domain: entry.domain }),
      });
      assert.equal(selRes.status, 403);
    }

    // Verify leaderboard entry synced ownedDomains to [] and marked switchedOutAt on active history item
    const lbRes = await fetch(`${base}/api/leaderboard`);
    assert.equal(lbRes.status, 200);
    const lbJson = (await lbRes.json()) as {
      entries: {
        displayName: string;
        ownedDomains: string[];
        nameHistory: { domain: string; switchedOutAt: number | null }[];
      }[];
    };
    const row = lbJson.entries.find((e) => e.displayName === 'delta');
    assert.ok(row, 'ranked entry should remain in history');
    assert.deepEqual(row.ownedDomains, []);
    assert.ok(
      row.nameHistory.every((h) => h.switchedOutAt !== null),
      'revoked domain history entry must be closed with switchedOutAt',
    );
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Polygon RPC queries run in parallel with ~3s budget, fall back on timeout, and cache ownerOf checks (60s ok / 10s fail)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-rpc-parallel-'));
  const mockFreename = await startMockFreenameServer();
  const freenameFallbackWallet = ethers.Wallet.createRandom();
  const onChainOwnerWallet = ethers.Wallet.createRandom();
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  const encodedOwner = abiCoder.encode(['address'], [onChainOwnerWallet.address]);

  // Helper to start mock JSON-RPC servers
  async function startMockRpc(
    mode: 'hang' | 'error' | 'ok',
  ): Promise<{ url: string; getHits: () => number; close: () => Promise<void> }> {
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits += 1;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (mode === 'hang') {
          // Hold longer than 3s budget; socket cleanup happens on closeAllConnections
          return;
        }
        if (mode === 'error') {
          res.statusCode = 500;
          res.end('RPC down');
          return;
        }
        let id: unknown = 1;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id?: unknown;
          };
          id = parsed?.id ?? 1;
        } catch {
          id = 1;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: encodedOwner }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return {
      url: `http://127.0.0.1:${port}`,
      getHits: () => hits,
      async close() {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      },
    };
  }

  // Two distinct domains pointing to the same numeric Polygon tokenId test verifyTokenOwner cache independently of domain cache
  mockFreename.setRaw('fastone.virtualsociety', 200, {
    data: {
      host: 'fastone.virtualsociety',
      network: 'POLYGON',
      tld: 'virtualsociety',
      sld: 'fastone',
      tokenId: '555001',
      owner: freenameFallbackWallet.address,
      records: [],
    },
  });
  mockFreename.setRaw('fasttwo.virtualsociety', 200, {
    data: {
      host: 'fasttwo.virtualsociety',
      network: 'POLYGON',
      tld: 'virtualsociety',
      sld: 'fasttwo',
      tokenId: '555001',
      owner: freenameFallbackWallet.address,
      records: [],
    },
  });
  mockFreename.setRaw('slowone.virtualsociety', 200, {
    data: {
      host: 'slowone.virtualsociety',
      network: 'POLYGON',
      tld: 'virtualsociety',
      sld: 'slowone',
      tokenId: '555002',
      owner: freenameFallbackWallet.address,
      records: [],
    },
  });
  mockFreename.setRaw('slowtwo.virtualsociety', 200, {
    data: {
      host: 'slowtwo.virtualsociety',
      network: 'POLYGON',
      tld: 'virtualsociety',
      sld: 'slowtwo',
      tokenId: '555002',
      owner: freenameFallbackWallet.address,
      records: [],
    },
  });

  const rpcHang1 = await startMockRpc('hang');
  const rpcError = await startMockRpc('error');
  const rpcGood = await startMockRpc('ok');

  const srvParallel = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: path.join(tmpDir, 's1'),
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonRpcUrls: [rpcHang1.url, rpcError.url, rpcGood.url],
    logger: createSilentLogger(),
  });

  const rpcHangA = await startMockRpc('hang');
  const rpcHangB = await startMockRpc('hang');
  const rpcHangC = await startMockRpc('hang');
  const srvAllHang = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: path.join(tmpDir, 's2'),
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonRpcUrls: [rpcHangA.url, rpcHangB.url, rpcHangC.url],
    logger: createSilentLogger(),
  });

  try {
    // 1. Even with a hanging RPC first and failing RPC second, parallel query resolves via 3rd RPC quickly (< 1.5s)
    const p1 = await srvParallel.listen();
    const t0 = Date.now();
    const fastRes = (await (
      await fetch(`http://127.0.0.1:${p1}/api/web3/resolve/fastone.virtualsociety`)
    ).json()) as { ownerAddresses: string[] };
    const fastElapsed = Date.now() - t0;
    assert.ok(fastElapsed < 1800, `Expected parallel RPC resolution under 1.8s, took ${fastElapsed}ms`);
    assert.deepEqual(fastRes.ownerAddresses, [onChainOwnerWallet.address.toLowerCase()]);
    const hitsAfterFirst = rpcGood.getHits();
    assert.equal(hitsAfterFirst, 1);

    // 2. Second domain with same tokenId 555001 hits 60s tokenOwnerCache without re-querying RPC
    const fastTwoRes = (await (
      await fetch(`http://127.0.0.1:${p1}/api/web3/resolve/fasttwo.virtualsociety`)
    ).json()) as { ownerAddresses: string[] };
    assert.deepEqual(fastTwoRes.ownerAddresses, [onChainOwnerWallet.address.toLowerCase()]);
    assert.equal(rpcGood.getHits(), hitsAfterFirst, 'Success ownerOf check must be cached for 60s');

    // 3. When all 3 RPCs hang, overall budget (~3s) caps total wait cleanly under 4.5s (vs ~12s sequential) and falls back to Freename owner
    const p2 = await srvAllHang.listen();
    const t1 = Date.now();
    const slowRes = (await (
      await fetch(`http://127.0.0.1:${p2}/api/web3/resolve/slowone.virtualsociety`)
    ).json()) as { ownerAddresses: string[]; status: string };
    const slowElapsed = Date.now() - t1;
    assert.ok(
      slowElapsed >= 2500 && slowElapsed < 4800,
      `Expected ~3s overall RPC budget fallback, took ${slowElapsed}ms`,
    );
    assert.equal(slowRes.status, 'resolved');
    assert.deepEqual(slowRes.ownerAddresses, [freenameFallbackWallet.address.toLowerCase()]);
    const hangHitsAfterFirst = rpcHangA.getHits();
    assert.equal(hangHitsAfterFirst, 1);

    // 4. Second domain with same unavailable tokenId 555002 hits 10s failure cache immediately (< 500ms)
    const t2 = Date.now();
    const slowTwoRes = (await (
      await fetch(`http://127.0.0.1:${p2}/api/web3/resolve/slowtwo.virtualsociety`)
    ).json()) as { ownerAddresses: string[] };
    const cachedFailElapsed = Date.now() - t2;
    assert.ok(cachedFailElapsed < 500, `Expected cached failure to respond immediately, took ${cachedFailElapsed}ms`);
    assert.deepEqual(slowTwoRes.ownerAddresses, [freenameFallbackWallet.address.toLowerCase()]);
    assert.equal(rpcHangA.getHits(), hangHitsAfterFirst, 'Unavailable ownerOf check must be cached for 10s');
  } finally {
    await srvParallel.close();
    await srvAllHang.close();
    await rpcHang1.close();
    await rpcError.close();
    await rpcGood.close();
    await rpcHangA.close();
    await rpcHangB.close();
    await rpcHangC.close();
    await mockFreename.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveFreenameDomain caches unreadable and unreachable responses for 10-15s without re-hitting Freename', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-freename-cache-'));
  const hitCounts = new Map<string, number>();

  const countingFreename = http.createServer((req, res) => {
    const prefix = '/api/v1/resolver/resolve/';
    const rawUrl = req.url ?? '';
    const domain = decodeURIComponent(rawUrl.slice(prefix.length).split('?')[0]).toLowerCase();
    hitCounts.set(domain, (hitCounts.get(domain) ?? 0) + 1);
    if (domain === 'badjson.virtualsociety') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ unexpected: true }));
      return;
    }
    res.statusCode = 503;
    res.end('Upstream unavailable');
  });
  await new Promise<void>((resolve) => countingFreename.listen(0, '127.0.0.1', () => resolve()));
  const fPort = (countingFreename.address() as { port: number }).port;

  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: `http://127.0.0.1:${fPort}`,
    polygonVerifier: null,
    logger: createSilentLogger(),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;

    for (let i = 0; i < 3; i++) {
      const r = (await (
        await fetch(`${base}/api/web3/resolve/badjson.virtualsociety`)
      ).json()) as { status: string };
      assert.equal(r.status, 'unreadable');
    }
    assert.equal(hitCounts.get('badjson.virtualsociety'), 1, 'unreadable must be cached across repeated resolves');

    for (let i = 0; i < 3; i++) {
      const r = (await (
        await fetch(`${base}/api/web3/resolve/downnode.virtualsociety`)
      ).json()) as { status: string };
      assert.equal(r.status, 'unreachable');
    }
    assert.equal(hitCounts.get('downnode.virtualsociety'), 1, 'unreachable must be cached across repeated resolves');
  } finally {
    await srv.close();
    await new Promise<void>((resolve) => countingFreename.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/leaderboard rejects claiming 30 deliveries in 6 seconds while allowing normal 6s and high-level runs', async () => {
  // Pure function check first
  const capAt6s = computeMaxPlausibleRawScore({
    deliveredCount: 30,
    level: 1,
    maxCombo: 60,
    runDurationMs: 6_000,
  });
  assert.ok(capAt6s < 25_000, `Expected 6s 30-delivery cap to stay low, got ${capAt6s}`);
  const capAt45sL8 = computeMaxPlausibleRawScore({
    deliveredCount: 25,
    level: 8,
    maxCombo: 50,
    runDurationMs: 45_000,
  });
  const untimedL8 = computeMaxPlausibleRawScore({
    deliveredCount: 25,
    level: 8,
    maxCombo: 50,
  });
  assert.equal(capAt45sL8, untimedL8, `Expected 45s Level 8 cap to match untimed ceiling (${untimedL8}), got ${capAt45sL8}`);

  // End-to-end 6s server test using production default minRunDurationMs (6000ms)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-duration-score-'));
  const mockFreename = await startMockFreenameServer();
  const walletA = ethers.Wallet.createRandom();
  const walletB = ethers.Wallet.createRandom();
  mockFreename.setDomainOwner('speedy.virtualsociety', walletA.address);
  mockFreename.setDomainOwner('witness.virtualsociety', walletB.address);

  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonVerifier: null,
    logger: createSilentLogger(),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}/ws`;

    const authA = await signInVerifiedOwner(base, walletA, 'speedy.virtualsociety');
    const authB = await signInVerifiedOwner(base, walletB, 'witness.virtualsociety');

    const wsA = await connectWsAndWaitAuth(wsBase, authA.identity.token, 1);
    const wsB = await connectWsAndWaitAuth(wsBase, authB.identity.token, 1);
    wsA.send(JSON.stringify({ type: 'run:start', roomLevel: 1 }));
    await new Promise((r) => setTimeout(r, 6080));

    // Claiming 30 deliveries in 6s must fail with 400 (and not consume the run!)
    const bogusRes = await fetch(`${base}/api/leaderboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authA.identity.token}`,
      },
      body: JSON.stringify({
        score: 8000,
        level: 1,
        deliveredCount: 30,
        maxCombo: 60,
        vehicleId: 'classic_van',
      }),
    });
    assert.equal(bogusRes.status, 400);

    // Legitimate 6s run with realistic 3 deliveries succeeds and ranks!
    const validRes = await fetch(`${base}/api/leaderboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authA.identity.token}`,
      },
      body: JSON.stringify({
        score: 1800,
        level: 1,
        deliveredCount: 3,
        maxCombo: 3,
        vehicleId: 'classic_van',
      }),
    });
    assert.equal(validRes.status, 200);
    const validJson = (await validRes.json()) as { ranked: boolean };
    assert.equal(validJson.ranked, true);

    wsA.close();
    wsB.close();
  } finally {
    await srv.close();
    await mockFreename.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('discoverOwnedDomains handles slow multi-token scan (>3s) sequentially on one RPC without tripling load', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-discovery-seq-'));
  const mockFreename = await startMockFreenameServer();
  const wallet = ethers.Wallet.createRandom();
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  const iface = new ethers.Interface([
    'function balanceOf(address owner) view returns (uint256)',
    'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
    'function tokenURI(uint256 tokenId) view returns (string)',
  ]);

  const tokenCount = 9; // 3 batches of 4 indices + tokenURI lookups -> easily > 3.5s at 450ms/batch

  async function startSlowCollectionRpc(delayMs: number) {
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits += 1;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        const handleSingle = (body: {
          id?: unknown;
          method?: string;
          params?: [{ data?: string }];
        }) => {
          const callData = body.params?.[0]?.data ?? '';
          const selector = callData.slice(0, 10).toLowerCase();
          let encoded = '0x';
          if (selector === '0x70a08231') {
            encoded = abiCoder.encode(['uint256'], [BigInt(tokenCount)]);
          } else if (selector === '0x2f745c59') {
            const [, idx] = iface.decodeFunctionData('tokenOfOwnerByIndex', callData);
            encoded = abiCoder.encode(['uint256'], [BigInt(8000 + Number(idx))]);
          } else if (selector === '0xc87b56dd') {
            const [tid] = iface.decodeFunctionData('tokenURI', callData);
            encoded = abiCoder.encode(
              ['string'],
              [`https://metadata.freename.io/metadata/${tid.toString()}`],
            );
          }
          return { jsonrpc: '2.0', id: body.id ?? 1, result: encoded };
        };
        const responsePayload = Array.isArray(parsed)
          ? parsed.map(handleSingle)
          : handleSingle(
              parsed as { id?: unknown; method?: string; params?: [{ data?: string }] },
            );
        setTimeout(() => {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(responsePayload));
        }, delayMs);
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    return {
      url: `http://127.0.0.1:${port}`,
      getHits: () => hits,
      async close() {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      },
    };
  }

  const rpcPrimary = await startSlowCollectionRpc(700);
  const rpcSecondary = await startSlowCollectionRpc(700);
  const rpcTertiary = await startSlowCollectionRpc(700);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://metadata.freename.io/metadata/')) {
      const tid = decodeURIComponent(url.split('/').pop() ?? '0');
      const idx = Number(tid) - 8000;
      return new Response(
        JSON.stringify({
          name: `token${idx}.virtualsociety`,
          itemType: 'SECOND_LEVEL_DOMAIN',
          attributes: { tld: 'virtualsociety', type: 'SECOND_LEVEL_DOMAIN' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonRpcUrls: [rpcPrimary.url, rpcSecondary.url, rpcTertiary.url],
    logger: createSilentLogger(),
  });

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;

    const nonceRes = await fetch(`${base}/api/auth/nonce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: wallet.address }),
    });
    const { message } = (await nonceRes.json()) as { message: string };
    const signature = await wallet.signMessage(message);

    const t0 = Date.now();
    const verifyRes = await fetch(`${base}/api/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: wallet.address, signature }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(verifyRes.status, 200);
    const verifyJson = (await verifyRes.json()) as {
      identity: { ownedDomains: { domain: string }[]; domainVerified: boolean };
    };
    assert.ok(elapsed > 3000, `Expected slow scan > 3s to confirm budget allows >3s discovery, took ${elapsed}ms`);
    assert.equal(verifyJson.identity.domainVerified, true);
    assert.equal(verifyJson.identity.ownedDomains.length, tokenCount);
    assert.ok(rpcPrimary.getHits() > 0, 'Primary RPC should handle discovery');
    assert.equal(rpcSecondary.getHits(), 0, 'Secondary RPC must not receive parallel scan load');
    assert.equal(rpcTertiary.getHits(), 0, 'Tertiary RPC must not receive parallel scan load');
  } finally {
    globalThis.fetch = origFetch;
    await srv.close();
    await rpcPrimary.close();
    await rpcSecondary.close();
    await rpcTertiary.close();
    await mockFreename.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/wallet/domains/add passes bypassCache to verifyTokenOwner and rejects former owner immediately after transfer', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-bypass-owner-cache-'));
  const mockFreename = await startMockFreenameServer();
  const walletOld = ethers.Wallet.createRandom();
  const walletNew = ethers.Wallet.createRandom();
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();

  let currentOwner = walletOld.address;
  let ownerOfHits = 0;

  // Freename still reports stale owner walletOld even after transfer, so only live on-chain ownerOf distinguishes them
  mockFreename.setRaw('hotpotato.virtualsociety', 200, {
    data: {
      host: 'hotpotato.virtualsociety',
      network: 'POLYGON',
      tld: 'virtualsociety',
      sld: 'hotpotato',
      tokenId: '991234',
      owner: walletOld.address,
      records: [],
    },
  });

  const rpcSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: unknown;
        params?: [{ data?: string }];
      };
      const selector = (parsed.params?.[0]?.data ?? '').slice(0, 10).toLowerCase();
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      if (selector === '0x6352211e') {
        // ownerOf(uint256)
        ownerOfHits += 1;
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id ?? 1,
            result: abiCoder.encode(['address'], [currentOwner]),
          }),
        );
        return;
      }
      // balanceOf(address) returns 0 so fallback scan doesn't match
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id ?? 1,
          result: abiCoder.encode(['uint256'], [0n]),
        }),
      );
    });
  });
  await new Promise<void>((resolve) => rpcSrv.listen(0, '127.0.0.1', () => resolve()));
  const rpcUrl = `http://127.0.0.1:${(rpcSrv.address() as { port: number }).port}`;

  const srv = await createAppServer({
    port: 0,
    isProd: false,
    mountVite: false,
    dataDir: tmpDir,
    sessionSecret: TEST_SECRET,
    freenameApiBase: mockFreename.baseUrl,
    polygonRpcUrls: [rpcUrl],
    logger: createSilentLogger(),
  });

  async function signInBareWallet(base: string, w: ethers.HDNodeWallet) {
    const nRes = await fetch(`${base}/api/auth/nonce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: w.address }),
    });
    const { message } = (await nRes.json()) as { message: string };
    const signature = await w.signMessage(message);
    const vRes = await fetch(`${base}/api/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: w.address, signature }),
    });
    return ((await vRes.json()) as { identity: { token: string } }).identity.token;
  }

  try {
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;

    // 1. Warm the 60s tokenOwnerCache with walletOld via regular /api/web3/resolve
    const warmRes = (await (
      await fetch(`${base}/api/web3/resolve/hotpotato.virtualsociety`)
    ).json()) as { ownerAddresses: string[] };
    assert.deepEqual(warmRes.ownerAddresses, [walletOld.address.toLowerCase()]);
    assert.equal(ownerOfHits, 1);

    // 2. Transfer NFT on-chain to walletNew (well within the 60s cache window)
    currentOwner = walletNew.address;

    const tokenOld = await signInBareWallet(base, walletOld);
    const tokenNew = await signInBareWallet(base, walletNew);

    // 3. Old owner tries /api/wallet/domains/add -> bypassCache forces live ownerOf check and rejects with 403!
    const oldAddRes = await fetch(`${base}/api/wallet/domains/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenOld}`,
      },
      body: JSON.stringify({ domain: 'hotpotato.virtualsociety' }),
    });
    assert.equal(oldAddRes.status, 403);
    assert.ok(ownerOfHits >= 2, 'bypassCache must query live ownerOf instead of returning cached old owner');

    // 4. New owner adds the transferred domain -> succeeds with 200!
    const newAddRes = await fetch(`${base}/api/wallet/domains/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenNew}`,
      },
      body: JSON.stringify({ domain: 'hotpotato.virtualsociety' }),
    });
    assert.equal(newAddRes.status, 200);
  } finally {
    await srv.close();
    rpcSrv.closeAllConnections?.();
    await new Promise<void>((resolve) => rpcSrv.close(() => resolve()));
    await mockFreename.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});




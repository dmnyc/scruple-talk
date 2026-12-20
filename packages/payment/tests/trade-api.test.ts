import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatAddressBech32m,
  type SimulateTradeTxResponse,
  type TradeAttestResponse,
  type TradeAttestationsResponse,
  type TradeVerifyTxResponse,
} from '@scruple-talk/shared';
import { openDatabase, type DatabaseSync } from '@scruple-talk/shared/db';
import {
  MockAddressAllocator,
  MockPaymentBackend,
  ScrupleExplorerPaymentBackend,
  ScrupleRpcPaymentBackend,
  createPaymentModule,
} from '../src/index.js';

const ADDR_HASH_A = '1111111111111111111111111111111111111111111111111111111111111111';
const ADDR_HASH_B = '2222222222222222222222222222222222222222222222222222222222222222';
const ADDR_A = formatAddressBech32m('devnet', 1, ADDR_HASH_A)!;
const ADDR_B = formatAddressBech32m('devnet', 1, ADDR_HASH_B)!;

const TXID_CLEAN = 'a'.repeat(64);
const TXID_DS = 'b'.repeat(64);
const TXID_CONF = 'c'.repeat(64);
const TXID_MISSING = 'd'.repeat(64);

async function startTestServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port.');
  }

  return {
    server,
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function readBodyText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

describe('P2P Trade Verification & Attestation API (@scruple-talk/payment)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  function openMemDb(): DatabaseSync {
    const db = openDatabase(':memory:');
    cleanups.push(() => db.close());
    return db;
  }

  // ---------------------------------------------------------------------------
  // 1. Backend verifyTransaction implementations (mock, rpc, explorer)
  // ---------------------------------------------------------------------------

  describe('PaymentBackend.verifyTransaction()', () => {
    it('MockPaymentBackend verifies 0-conf, confirmed, double-spent, and missing transactions', async () => {
      const backend = new MockPaymentBackend({ network: 'devnet' });

      const missing = await backend.verifyTransaction(TXID_MISSING);
      expect(missing.found).toBe(false);
      expect(missing.outputs).toEqual([]);

      await backend.simulateDeposit({
        addressOrHash: ADDR_A,
        amountGrains: 250_000n,
        confirmations: 0,
        txid: TXID_CLEAN,
      });

      const mempool = await backend.verifyTransaction(TXID_CLEAN);
      expect(mempool.found).toBe(true);
      expect(mempool.confirmations).toBe(0);
      expect(mempool.inMempool).toBe(true);
      expect(mempool.doubleSpendDetected).toBe(false);
      expect(mempool.outputs).toEqual([{ addrHash: ADDR_HASH_A, amountGrains: 250_000n }]);

      backend.confirmTransaction(TXID_CLEAN, 3);
      const confirmed = await backend.verifyTransaction(TXID_CLEAN);
      expect(confirmed.found).toBe(true);
      expect(confirmed.confirmations).toBe(3);
      expect(confirmed.inMempool).toBe(false);
      expect(confirmed.doubleSpendDetected).toBe(false);

      await backend.simulateDeposit({
        addressOrHash: ADDR_A,
        amountGrains: 100_000n,
        confirmations: 0,
        txid: TXID_DS,
        doubleSpendDetected: true,
      });
      const ds = await backend.verifyTransaction(TXID_DS);
      expect(ds.found).toBe(true);
      expect(ds.inMempool).toBe(true);
      expect(ds.doubleSpendDetected).toBe(true);
    });

    it('ScrupleRpcPaymentBackend verifies via get_tx + dsproofs and handles not found', async () => {
      const seenMethods: string[] = [];
      const rpcServer = await startTestServer(async (req, res) => {
        const raw = await readBodyText(req);
        const body = JSON.parse(raw) as { method: string; params: Record<string, unknown> };
        seenMethods.push(body.method);

        res.setHeader('Content-Type', 'application/json');
        if (body.method === 'dsproofs') {
          res.end(
            JSON.stringify({
              ok: true,
              result: [{ original_txid: TXID_DS, conflicting_txid: 'e'.repeat(64) }],
            }),
          );
          return;
        }
        if (body.method === 'get_tx') {
          const txid = String(body.params.txid ?? '');
          if (txid === TXID_CLEAN) {
            res.end(
              JSON.stringify({
                ok: true,
                result: {
                  txid: TXID_CLEAN,
                  status: 'mempool',
                  confirmations: 0,
                  double_spend_detected: false,
                  outputs: [{ addr_hash: ADDR_HASH_A, amount: 500_000 }],
                },
              }),
            );
            return;
          }
          if (txid === TXID_DS) {
            res.end(
              JSON.stringify({
                ok: true,
                result: {
                  txid: TXID_DS,
                  status: 'mempool',
                  confirmations: 0,
                  double_spend_detected: false, // caught by dsproofs!
                  outputs: [{ addr_hash: ADDR_HASH_A, amount: 500_000 }],
                },
              }),
            );
            return;
          }
          res.end(JSON.stringify({ ok: false, error: 'tx not found' }));
          return;
        }
        res.statusCode = 400;
        res.end(JSON.stringify({ ok: false, error: 'unsupported method' }));
      });
      cleanups.push(() => rpcServer.close());

      const backend = new ScrupleRpcPaymentBackend({
        rpcUrl: rpcServer.url,
        network: 'mainnet',
        allocator: new MockAddressAllocator({ network: 'mainnet' }),
        cookie: '0'.repeat(64),
      });

      const clean = await backend.verifyTransaction(TXID_CLEAN);
      expect(clean.found).toBe(true);
      expect(clean.inMempool).toBe(true);
      expect(clean.doubleSpendDetected).toBe(false);
      expect(clean.outputs).toEqual([{ addrHash: ADDR_HASH_A, amountGrains: 500_000n }]);

      const ds = await backend.verifyTransaction(TXID_DS);
      expect(ds.found).toBe(true);
      expect(ds.doubleSpendDetected).toBe(true);

      const missing = await backend.verifyTransaction(TXID_MISSING);
      expect(missing.found).toBe(false);
      expect(seenMethods).toContain('get_tx');
      expect(seenMethods).toContain('dsproofs');
    });

    it('ScrupleExplorerPaymentBackend verifies via /api/tx/<txid> and handles 404 & dsproof', async () => {
      const explorerServer = await startTestServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === `/api/tx/${TXID_CONF}`) {
          res.end(
            JSON.stringify({
              txid: TXID_CONF,
              status: 'confirmed',
              confirmations: 6,
              block_height: 1234,
              double_spend_detected: false,
              outputs: [{ bech32m: ADDR_A, amount: '750000' }],
            }),
          );
          return;
        }
        if (req.url === `/api/tx/${TXID_DS}`) {
          res.end(
            JSON.stringify({
              txid: TXID_DS,
              status: 'mempool',
              confirmations: 0,
              double_spend_detected: true,
              outputs: [{ addr_hash: ADDR_HASH_A, amount: 750_000 }],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
      });
      cleanups.push(() => explorerServer.close());

      const backend = new ScrupleExplorerPaymentBackend({
        explorerUrl: explorerServer.url,
        network: 'mainnet',
        allocator: new MockAddressAllocator({ network: 'mainnet' }),
      });

      const conf = await backend.verifyTransaction(TXID_CONF);
      expect(conf.found).toBe(true);
      expect(conf.confirmations).toBe(6);
      expect(conf.inMempool).toBe(false);
      expect(conf.doubleSpendDetected).toBe(false);
      expect(conf.outputs).toEqual([{ addrHash: ADDR_HASH_A, amountGrains: 750_000n }]);

      const ds = await backend.verifyTransaction(TXID_DS);
      expect(ds.found).toBe(true);
      expect(ds.inMempool).toBe(true);
      expect(ds.doubleSpendDetected).toBe(true);

      const missing = await backend.verifyTransaction(TXID_MISSING);
      expect(missing.found).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. End-to-End HTTP Trade Endpoints & Privacy Guarantees
  // ---------------------------------------------------------------------------

  describe('HTTP Trade Endpoints (/api/trade/* & /api/dev/simulate-trade-tx)', () => {
    it('simulates, verifies, attests, upgrades confirmations, rejects replay/dsproof, and preserves strict privacy', async () => {
      const db = openMemDb();
      const mod = createPaymentModule({
        db,
        backendMode: 'mock',
        network: 'devnet',
        devSimulateEnabled: true,
      });

      const server = await startTestServer(async (req, res) => {
        const handled = await mod.router(req, res);
        if (!handled) {
          res.statusCode = 404;
          res.end();
        }
      });
      cleanups.push(() => server.close());

      // 1. Register a simulated 0-conf trade tx to ADDR_A (no admission invoice required!)
      const simRes = await fetch(`${server.url}/api/dev/simulate-trade-tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          address: ADDR_A,
          grains: 2_500_000,
          confirmations: 0,
          txid: TXID_CLEAN,
        }),
      });
      expect(simRes.status).toBe(200);
      const simBody = (await simRes.json()) as SimulateTradeTxResponse;
      expect(simBody.txid).toBe(TXID_CLEAN);
      expect(simBody.addrHash).toBe(ADDR_HASH_A);
      expect(simBody.grains).toBe(2_500_000);
      expect(simBody.inMempool).toBe(true);

      // 2. GET /api/trade/verify-tx/:txid with matching address & minGrains
      const verifyMatchRes = await fetch(
        `${server.url}/api/trade/verify-tx/${TXID_CLEAN}?address=${encodeURIComponent(ADDR_A)}&minGrains=2000000`,
      );
      expect(verifyMatchRes.status).toBe(200);
      const verifyMatch = (await verifyMatchRes.json()) as TradeVerifyTxResponse;
      expect(verifyMatch.found).toBe(true);
      expect(verifyMatch.inMempool).toBe(true);
      expect(verifyMatch.doubleSpendDetected).toBe(false);
      expect(verifyMatch.matchedAddress).toBe(true);
      expect(verifyMatch.matchedGrains).toBe(2_500_000);

      // 3. GET /api/trade/verify-tx/:txid with non-matching address
      const verifyWrongRes = await fetch(
        `${server.url}/api/trade/verify-tx/${TXID_CLEAN}?address=${encodeURIComponent(ADDR_B)}`,
      );
      expect(verifyWrongRes.status).toBe(200);
      const verifyWrong = (await verifyWrongRes.json()) as TradeVerifyTxResponse;
      expect(verifyWrong.found).toBe(true);
      expect(verifyWrong.matchedAddress).toBe(false);
      expect(verifyWrong.matchedGrains).toBe(0);

      // 4. POST /api/trade/attest-tx rejects wrong recipient address or too-high minGrains
      const attestWrongAddrRes = await fetch(`${server.url}/api/trade/attest-tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tradeId: 'trade-001',
          txid: TXID_CLEAN,
          recipientAddress: ADDR_B,
          minGrains: 2_500_000,
        }),
      });
      expect(attestWrongAddrRes.status).toBe(200);
      const attestWrongAddr = (await attestWrongAddrRes.json()) as TradeAttestResponse;
      expect(attestWrongAddr.verified).toBe(false);
      expect(attestWrongAddr.reason).toMatch(/recipient/i);

      const attestUnderpaidRes = await fetch(`${server.url}/api/trade/attest-tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tradeId: 'trade-001',
          txid: TXID_CLEAN,
          recipientAddress: ADDR_A,
          minGrains: 5_000_000,
        }),
      });
      expect(attestUnderpaidRes.status).toBe(200);
      const attestUnderpaid = (await attestUnderpaidRes.json()) as TradeAttestResponse;
      expect(attestUnderpaid.verified).toBe(false);
      expect(attestUnderpaid.reason).toMatch(/minimum grains/i);

      // 5. POST /api/trade/attest-tx succeeds for matching trade
      const attestOkRes = await fetch(`${server.url}/api/trade/attest-tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tradeId: 'trade-001',
          txid: TXID_CLEAN,
          recipientAddress: ADDR_A,
          minGrains: 2_500_000,
        }),
      });
      expect(attestOkRes.status).toBe(200);
      const attestOk = (await attestOkRes.json()) as TradeAttestResponse;
      expect(attestOk.tradeId).toBe('trade-001');
      expect(attestOk.verified).toBe(true);
      expect(attestOk.confirmations).toBe(0);
      expect(attestOk.verifiedAt).toBeGreaterThan(0);

      // Verify SQLite stores ONLY sha256(txid) — never raw txid, address, or amount
      const row = db
        .prepare('SELECT trade_id, txid_hash, confirmations, verified_at FROM trade_attestations WHERE trade_id = ?')
        .get('trade-001') as {
        trade_id: string;
        txid_hash: string;
        confirmations: number;
        verified_at: number;
      };
      const expectedHash = createHash('sha256').update(TXID_CLEAN, 'utf8').digest('hex');
      expect(row.txid_hash).toBe(expectedHash);
      expect(row.txid_hash).not.toBe(TXID_CLEAN);

      // 6. Replay protection: reusing the same txid on a DIFFERENT tradeId fails with 409
      const replayRes = await fetch(`${server.url}/api/trade/attest-tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tradeId: 'trade-fake-002',
          txid: TXID_CLEAN,
          recipientAddress: ADDR_A,
        }),
      });
      expect(replayRes.status).toBe(409);

      // 7. Re-attesting SAME tradeId + SAME txid after confirmation upgrades confirmations idempotently
      (mod.backend as MockPaymentBackend).confirmTransaction(TXID_CLEAN, 4);
      const upgradeRes = await fetch(`${server.url}/api/trade/attest-tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tradeId: 'trade-001',
          txid: TXID_CLEAN,
        }),
      });
      expect(upgradeRes.status).toBe(200);
      const upgraded = (await upgradeRes.json()) as TradeAttestResponse;
      expect(upgraded.verified).toBe(true);
      expect(upgraded.confirmations).toBe(4);

      // 8. Double-spent 0-conf tx must be rejected from attestation
      await fetch(`${server.url}/api/dev/simulate-trade-tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          address: ADDR_B,
          grains: 1_000_000,
          confirmations: 0,
          txid: TXID_DS,
          doubleSpendDetected: true,
        }),
      });
      const dsAttestRes = await fetch(`${server.url}/api/trade/attest-tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tradeId: 'trade-ds-003',
          txid: TXID_DS,
          recipientAddress: ADDR_B,
        }),
      });
      expect(dsAttestRes.status).toBe(200);
      const dsAttest = (await dsAttestRes.json()) as TradeAttestResponse;
      expect(dsAttest.verified).toBe(false);
      expect(dsAttest.doubleSpendDetected).toBe(true);

      // 9. Public GET /api/trade/attestations returns ONLY privacy-safe boolean + confirmations + verifiedAt
      const batchRes = await fetch(
        `${server.url}/api/trade/attestations?tradeIds=trade-001,trade-ds-003,trade-unknown`,
      );
      expect(batchRes.status).toBe(200);
      const rawBatchText = await batchRes.text();
      expect(rawBatchText).not.toContain(TXID_CLEAN);
      expect(rawBatchText).not.toContain(expectedHash);
      expect(rawBatchText).not.toContain(ADDR_A);
      expect(rawBatchText).not.toContain(ADDR_HASH_A);
      expect(rawBatchText).not.toContain('2500000');

      const batchBody = JSON.parse(rawBatchText) as TradeAttestationsResponse;
      expect(Object.keys(batchBody.attestations)).toEqual(['trade-001']);
      expect(batchBody.attestations['trade-001']).toEqual({
        verified: true,
        confirmations: 4,
        verifiedAt: attestOk.verifiedAt,
      });
    });

    it('blocks POST /api/dev/simulate-trade-tx with 403 when dev simulator is disabled', async () => {
      const db = openMemDb();
      const mod = createPaymentModule({
        db,
        backendMode: 'mock',
        network: 'devnet',
        devSimulateEnabled: false,
      });

      const server = await startTestServer(async (req, res) => {
        const handled = await mod.router(req, res);
        if (!handled) {
          res.statusCode = 404;
          res.end();
        }
      });
      cleanups.push(() => server.close());

      const res = await fetch(`${server.url}/api/dev/simulate-trade-tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: ADDR_A, grains: 100_000 }),
      });
      expect(res.status).toBe(403);
    });
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PRICING_MODELS,
  QUOTA_CACHE_ALPHA,
  formatModelLabel,
  getPricingTable,
} from '../pricing.mjs';
import {
  getGeneralOverview,
  getOverview,
  getQuotaHistory,
  getSwarmDetail,
} from '../scanner.mjs';

function makeTempWorkspace(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return root;
}

function writeTranscript(root, convId, lines) {
  const dir = join(root, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf-8');
}

function startMockLs(getBuckets) {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url && req.url.includes('RetrieveUserQuotaSummary')) {
        res.end(
          JSON.stringify({
            groups: [
              {
                displayName: 'Gemini',
                buckets: getBuckets(),
              },
            ],
          })
        );
      } else {
        res.end(JSON.stringify({ userStatus: { userTier: { name: 'Google AI Pro' } } }));
      }
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function withIsolatedEnv(fn) {
  const prev = {
    appData: process.env.ANTIGRAVITY_APP_DATA_DIR,
    execData: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
    swAppData: process.env.SWARM_COST_APP_DATA_DIR,
    qhPath: process.env.SWARM_COST_QUOTA_HISTORY_PATH,
    lsAddr: process.env.ANTIGRAVITY_LS_ADDRESS,
    csrf: process.env.ANTIGRAVITY_CSRF_TOKEN,
  };
  delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      const restore = (k, v) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      restore('ANTIGRAVITY_APP_DATA_DIR', prev.appData);
      restore('ANTIGRAVITY_EXECUTABLE_DATA_DIR', prev.execData);
      restore('SWARM_COST_APP_DATA_DIR', prev.swAppData);
      restore('SWARM_COST_QUOTA_HISTORY_PATH', prev.qhPath);
      restore('ANTIGRAVITY_LS_ADDRESS', prev.lsAddr);
      restore('ANTIGRAVITY_CSRF_TOKEN', prev.csrf);
    });
}

test('pricing table matches Gemini 4 hierarchy and alpha = 0.1', () => {
  assert.equal(QUOTA_CACHE_ALPHA, 0.1);
  const pt = getPricingTable();
  assert.equal(pt.quotaFormula.alpha, 0.1);
  const byId = Object.fromEntries(PRICING_MODELS.map((m) => [m.id, m]));
  assert.deepEqual([byId['gemini-4-carbon'].inputPer1M, byId['gemini-4-carbon'].outputPer1M], [4, 20]);
  assert.deepEqual([byId['gemini-4-neon'].inputPer1M, byId['gemini-4-neon'].outputPer1M], [3, 15]);
  assert.deepEqual([byId['gemini-4-argon'].inputPer1M, byId['gemini-4-argon'].outputPer1M], [2, 10]);
  assert.deepEqual(
    [
      byId['gemini-4-hydrogen'].inputPer1M,
      byId['gemini-4-hydrogen'].cacheReadPer1M,
      byId['gemini-4-hydrogen'].outputPer1M,
    ],
    [1.5, 0.075, 7.5]
  );
  assert.equal(formatModelLabel('gemini-4-hydrogen-xhigh'), 'Gemini 4 Hydrogen (XHigh)');
});

test('fresh account switch applies Bayesian smoothing, isolates foreign account, and locks plateau', async () => {
  await withIsolatedEnv(async () => {
    const tmpDir = makeTempWorkspace('scm-plateau-');
    const tmpQh = join(tmpDir, 'quota-history.jsonl');
    const baseT = Date.now() - 600_000;
    const wkResetFuture = new Date(Date.now() + 6 * 86400_000).toISOString();
    const oldWkReset = new Date(Date.now() + 3 * 86400_000).toISOString();
    const h5ResetFuture = new Date(baseT + 1.8e7).toISOString();

    writeFileSync(
      tmpQh,
      [
        JSON.stringify({
          ts: baseT - 100_000,
          gemini: { h5: 60, wk: 80, h5Reset: new Date(baseT + 1e7).toISOString(), wkReset: oldWkReset },
        }),
        JSON.stringify({
          ts: baseT,
          gemini: { h5: 96.8, wk: 99.2, h5Reset: h5ResetFuture, wkReset: wkResetFuture },
        }),
      ].join('\n') + '\n'
    );

    const convId = '11111111-1111-2222-3333-444444444444';
    const baseLines = [
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        created_at: new Date(baseT - 120_000).toISOString(),
        input_tokens: 4_000_000,
        cache_read_tokens: 0,
        output_tokens: 200_000,
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-high',
        created_at: new Date(baseT - 10_000).toISOString(),
        input_tokens: 300_000,
        cache_read_tokens: 0,
        output_tokens: 20_000,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-high',
        created_at: new Date(baseT + 20_000).toISOString(),
        input_tokens: 500_000,
        cache_read_tokens: 0,
        output_tokens: 30_000,
      }),
    ];
    writeTranscript(tmpDir, convId, baseLines);

    const { srv, port } = await startMockLs(() => [
      { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.968, resetTime: h5ResetFuture },
      { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.992, resetTime: wkResetFuture },
    ]);

    try {
      process.env.SWARM_COST_APP_DATA_DIR = tmpDir;
      process.env.SWARM_COST_QUOTA_HISTORY_PATH = tmpQh;
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'test';

      const ov1 = await getOverview({ force: true });
      const g1 = await getGeneralOverview({ force: true });

      // Append an active step AFTER the 99.2% plateau timestamp while official wk% remains 99.2%.
      writeTranscript(tmpDir, convId, [
        ...baseLines,
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-hydrogen-high',
          created_at: new Date(baseT + 25_000).toISOString(),
          input_tokens: 600_000,
          cache_read_tokens: 0,
          output_tokens: 40_000,
        }),
      ]);
      await new Promise((r) => setTimeout(r, 25));
      const ov2 = await getOverview({ force: true });
      const g2 = await getGeneralOverview({ force: true });

      assert.equal(ov1.quotaCalibration.gemini.weightUsdPerWeeklyPct, ov2.quotaCalibration.gemini.weightUsdPerWeeklyPct);
      assert.equal(g1.quotaCalibration.gemini.weightUsdPerWeeklyPct, g2.quotaCalibration.gemini.weightUsdPerWeeklyPct);

      // Expected: (2.0 * 1.2 + 0.60) / (2.0 + 0.8) = 3.00 / 2.8 = 1.071429
      const expected = 3.0 / 2.8;
      assert.ok(
        Math.abs(g1.quotaCalibration.gemini.weightUsdPerWeeklyPct - expected) < 0.0005,
        `expected ~${expected.toFixed(6)}, got ${g1.quotaCalibration.gemini.weightUsdPerWeeklyPct}`
      );
    } finally {
      srv.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test('40-minute close-reset switch bridged by idle 100% does not leak foreign account burn', async () => {
  await withIsolatedEnv(async () => {
    const tmpDir = makeTempWorkspace('scm-switch-');
    const tmpQh = join(tmpDir, 'quota-history.jsonl');
    const baseT = Date.now() - 18_000_000;
    const resetC = new Date(baseT + 7 * 86400_000).toISOString();
    const resetD_idle1 = new Date(baseT + 7 * 86400_000 + 18 * 60_000).toISOString();
    const resetD_idle2 = new Date(baseT + 7 * 86400_000 + 28 * 60_000).toISOString();
    const resetD_lock = new Date(baseT + 7 * 86400_000 + 40 * 60_000).toISOString();
    const h5ResetC = new Date(baseT + 5 * 3600_000 + 1_000_000).toISOString();
    const h5ResetD = new Date(baseT + 5 * 3600_000 + 2_400_000).toISOString();

    writeFileSync(
      tmpQh,
      [
        JSON.stringify({ ts: baseT + 100_000, gemini: { h5: 99.7, wk: 99.9, h5Reset: h5ResetC, wkReset: resetC } }),
        JSON.stringify({ ts: baseT + 600_000, gemini: { h5: 100, wk: 100, h5Reset: h5ResetD, wkReset: resetD_idle1 } }),
        JSON.stringify({ ts: baseT + 1_200_000, gemini: { h5: 100, wk: 100, h5Reset: h5ResetD, wkReset: resetD_idle2 } }),
        JSON.stringify({ ts: baseT + 1_800_000, gemini: { h5: 96.1, wk: 99.0, h5Reset: h5ResetD, wkReset: resetD_lock } }),
        JSON.stringify({ ts: baseT + 9_000_000, gemini: { h5: 25.7, wk: 81.4, h5Reset: h5ResetD, wkReset: resetD_lock } }),
        JSON.stringify({ ts: baseT + 9_100_000, gemini: { h5: 100, wk: 99.9, h5Reset: h5ResetC, wkReset: resetC } }),
        JSON.stringify({ ts: baseT + 10_000_000, gemini: { h5: 92.0, wk: 97.9, h5Reset: h5ResetC, wkReset: resetC } }),
      ].join('\n') + '\n'
    );

    const convId = '22222222-1111-2222-3333-444444444444';
    const workerId = '33333333-1111-2222-3333-444444444444';
    writeTranscript(tmpDir, convId, [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: new Date(baseT + 9_400_000).toISOString(),
        content: 'run switch test round 1',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        created_at: new Date(baseT + 5_000_000).toISOString(),
        input_tokens: 9_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        created_at: new Date(baseT + 9_500_000).toISOString(),
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      }),
    ]);

    const swarmDir = join(tmpDir, 'brain', convId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Switch Test Swarm',
        members: [
          { name: 'coordinator', role: 'coordinator', conversation_id: convId, model: 'gemini-4-neon-high' },
          { name: 'worker-1', role: 'worker', conversation_id: workerId, model: 'gemini-4-hydrogen-high' },
        ],
      })
    );
    writeTranscript(tmpDir, workerId, [
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-high',
        created_at: new Date(baseT + 9_600_000).toISOString(),
        input_tokens: 100_000,
        cache_read_tokens: 900_000,
        output_tokens: 10_000,
      }),
    ]);

    let liveWkFrac = 0.979;
    const { srv, port } = await startMockLs(() => [
      { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.92, resetTime: h5ResetC },
      { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: liveWkFrac, resetTime: resetC },
    ]);

    try {
      process.env.SWARM_COST_APP_DATA_DIR = tmpDir;
      process.env.SWARM_COST_QUOTA_HISTORY_PATH = tmpQh;
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'test';

      const ov = await getOverview({ force: true });
      const det = await getSwarmDetail({ id: convId, round: 'latest', force: true });
      const qh = await getQuotaHistory({ pool: 'gemini', range: 'cycles', force: true });

      // Account C pre-plateau burn = $3.00 (neon) + (0.1*1.5 + 0.9*1.5*0.1 + 0.01*7.5) = $3.00 + $0.36 = $3.36
      const expected = (2.0 * 1.2 + 3.36) / (2.0 + 2.1);
      assert.ok(
        Math.abs(ov.quotaCalibration.gemini.weightUsdPerWeeklyPct - expected) < 0.001,
        `expected ~${expected.toFixed(6)}, got ${ov.quotaCalibration.gemini.weightUsdPerWeeklyPct}`
      );
      assert.equal(ov.quotaCalibration.gemini.weightUsdPerWeeklyPct, det.quotaCalibration.gemini.weightUsdPerWeeklyPct);
      assert.equal(ov.quotaCalibration.gemini.weightUsdPerWeeklyPct, qh.quota.usdPerPct);

      // Verify round summary includes inputTokens and cacheReadTokens for UI cache-hit badges.
      assert.ok(Array.isArray(det.rounds) && det.rounds.length === 1);
      assert.equal(typeof det.rounds[0].inputTokens, 'number');
      assert.equal(typeof det.rounds[0].cacheReadTokens, 'number');
      assert.equal(det.rounds[0].cacheReadTokens, 900_000);

      // Verify calibration cache invalidates cleanly when official remaining% changes.
      liveWkFrac = 0.957;
      const ovUpdated = await getOverview({ force: true });
      assert.notEqual(
        ovUpdated.quotaCalibration.gemini.weeklyUsedPct,
        ov.quotaCalibration.gemini.weeklyUsedPct
      );
      assert.equal(ovUpdated.quotaCalibration.gemini.weeklyUsedPct, 4.3);
    } finally {
      srv.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

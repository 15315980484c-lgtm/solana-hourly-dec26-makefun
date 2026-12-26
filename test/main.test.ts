import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { signal, targetWeights, median } from '../strategy.ts';

test('signal needs minimum bars and detects trend/dip', () => {
  assert.equal(signal('SOL', [1, 2, 3]), null);
  const up = signal('SOL', Array.from({ length: 30 }, (_, i) => 100 * Math.pow(1.01, i)));
  assert.ok(up && up.trend > 0 && up.rsi > 90 && up.score > 0);
  const dipCloses = [...Array.from({ length: 25 }, () => 100), 97, 95, 93];
  const dip = signal('SOL', dipCloses);
  assert.ok(dip && dip.z < -0.7 && dip.rsi < 45);
});

test('targetWeights caps weight, ranks, and de-risks in down regime', () => {
  const mk = (symbol: string, trend: number, score: number) => ({
    symbol, trend, momentum: 0, z: 0, rsi: 50, vol: 0.005, score,
  });
  const up = targetWeights([mk('A', 0.02, 0.05), mk('B', 0.01, 0.03), mk('C', 0.005, 0.01),
    mk('D', 0.002, 0.005), mk('E', 0.001, 0.001)]);
  assert.equal(up.size, 4);
  for (const w of up.values()) assert.ok(w <= 0.24 && w > 0);
  assert.ok([...up.values()].reduce((a, x) => a + x, 0) > 0.8);
  const down = targetWeights([mk('A', -0.02, 0.0), mk('B', -0.02, -0.01), mk('C', -0.05, 0.1)]);
  assert.ok(!down.has('C'), 'collapsing trend is never bought');
  assert.ok([...down.values()].reduce((a, x) => a + x, 0) <= 0.38 + 1e-9);
  assert.equal(median([3, 1, 2]), 2);
});

test('bot speaks bars-replay/v1 and buys in a rising market', async () => {
  const hello = {
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1',
    symbols: [{ symbol: 'SOL', mint: 'x', price_scale: 6, qty_scale: 9 }],
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
    bar_interval: '1h', first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  };
  const lines: string[] = [JSON.stringify(hello)];
  for (let i = 0; i < 20; i++) {
    const c = String(Math.round(100_000_000 * Math.pow(1.01, i)));
    lines.push(JSON.stringify({
      type: 'batch', seq: i, t: i * 3600000,
      bars: [{ symbol: 'SOL', t: i * 3600000, o: c, h: c, l: c, c, v: null, o_depth: ['9000000000000'], c_depth: ['9000000000000'] }],
      fills: [],
      account: { cash_quote_units: '10000000000', positions: [], equity_quote_units: '10000000000' },
    }));
  }
  lines.push(JSON.stringify({
    type: 'done', seq: 20, reason: 'end_of_data',
    account: { cash_quote_units: '10000000000', positions: [], equity_quote_units: '10000000000' },
  }));
  const out = await new Promise<string>((resolve, reject) => {
    const p = spawn(process.execPath, ['main.ts'], { cwd: new URL('..', import.meta.url).pathname });
    let buf = '';
    p.stdout.on('data', (d) => (buf += d));
    p.on('error', reject);
    p.on('close', () => resolve(buf));
    p.stdin.end(lines.join('\n') + '\n');
  });
  const replies = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(replies.length, 20);
  const buys = replies.flatMap((r) => r.orders).filter((o: any) => o.side === 'buy');
  assert.ok(buys.length >= 1, 'expected at least one buy');
  assert.ok(BigInt(buys[0].notional_quote_units) <= 2_500_000_000n, 'within 25% weight cap');
});

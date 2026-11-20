import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './runtime.mjs';
import '../../rules.js';

const R = globalThis.StackRules;

// A legal game that ends with a king captured: each side declares a seeded random move (the king when it can), the other lets it resolve.
function playedGame() {
  const G = R.freshGame(null), acts = [];
  let seed = 7;
  while (G.phase !== 'over' && acts.length < 3000) {
    let a = { t: 'resolve' };
    if (G.phase === 'move') {
      const ms = R.availableMoves(G), king = ms.find(m => G.st.board[m.to]?.t === 'k');
      const m = king || ms[(seed = (seed * 1103515245 + 12345) % 2147483648) % ms.length];
      a = { t: 'move', from: m.from, to: m.to, ...(m.promo ? { p: 'q' } : {}) };
    }
    R.drain(R.startAction(G, a));
    acts.push(a);
  }
  return { acts, winner: G.result.winner };
}

test('HardBot: rated games against the computer', async () => {
  const srv = await startServer({ port: 0 });
  const post = (path, body, token) => fetch(srv.http + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body)
  });
  const get = path => fetch(srv.http + path).then(r => r.json());
  try {
    assert.deepEqual(await get('/api/profile/easybot'), { name: 'EasyBot', rating: 1200, w: 0, l: 0, d: 0, games: [] });
    const { token } = await (await post('/api/signup', { name: 'Bror', password: 'secret1' })).json();
    assert.equal((await post('/api/signup', { name: 'hardbot', password: 'secret1' })).status, 409);
    assert.equal((await post('/api/bot/start', { color: 'w', level: 'hard' })).status, 401);
    assert.equal((await post('/api/bot/start', { color: 'x', level: 'hard' }, token)).status, 400);
    assert.equal((await post('/api/bot/start', { color: 'w', level: 'expert' }, token)).status, 400);
    for (const n of ['EasyBot', 'normalbot']) assert.equal((await post('/api/signup', { name: n, password: 'secret1' })).status, 409);

    // A real game, won by whoever the playout makes win.
    const { acts, winner } = playedGame();
    const { id } = await (await post('/api/bot/start', { color: winner, level: 'hard' }, token)).json();
    assert.equal((await post('/api/bot/finish', { id, actions: acts.slice(0, 3) }, token)).status, 400); // not over
    assert.equal((await post('/api/bot/finish', { id, actions: [{ t: 'move', from: 0, to: 63 }] }, token)).status, 400); // illegal
    assert.equal((await post('/api/bot/update', { id, actions: acts.slice(0, 3) }, token)).status, 200);
    const fin = await (await post('/api/bot/finish', { id, actions: acts }, token)).json();
    assert.deepEqual(fin, { rating: 1220, bot: 1180 });
    assert.equal((await post('/api/bot/finish', { id, actions: acts }, token)).status, 404); // counted once
    let lb = await get('/api/leaderboard');
    assert.deepEqual(lb, [{ name: 'Bror', rating: 1220, w: 1, l: 0, d: 0 }, { name: 'EasyBot', rating: 1200, w: 0, l: 0, d: 0 }, { name: 'NormalBot', rating: 1200, w: 0, l: 0, d: 0 }, { name: 'HardBot', rating: 1180, w: 0, l: 1, d: 0 }]);
    const prof = await get('/api/profile/hardbot');
    assert.equal(prof.games[0].opponent.name, 'Bror');
    assert.equal(prof.games[0].actions.length, acts.length);
    assert.equal((await post('/api/login', { name: 'HardBot', password: '' })).status, 401);

    // Resigning loses.
    const g2 = await (await post('/api/bot/start', { color: 'b', level: 'hard' }, token)).json();
    const r2 = await (await post('/api/bot/finish', { id: g2.id, actions: [acts[0], { t: 'resign' }] }, token)).json();
    assert.ok(r2.rating < 1220 && r2.bot > 1180);

    // Starting a new game while one is open loses the open one, with the moves sent so far.
    const g3 = await (await post('/api/bot/start', { color: 'w', level: 'hard' }, token)).json();
    await post('/api/bot/update', { id: g3.id, actions: acts.slice(0, 2) }, token);
    await post('/api/bot/start', { color: 'w', level: 'hard' }, token);
    lb = await get('/api/leaderboard');
    assert.deepEqual(lb.filter(p => p.w + p.l).map(p => [p.name, p.w, p.l]), [['HardBot', 2, 1], ['Bror', 1, 2]]);
    const mine = await get('/api/profile/bror');
    assert.equal(mine.games[0].result, 'loss');
    assert.equal(mine.games[0].actions.length, 2);

    // Each level is its own account: a win against EasyBot moves EasyBot, not HardBot.
    const g4 = await (await post('/api/bot/start', { color: winner, level: 'easy' }, token)).json();
    await post('/api/bot/finish', { id: g4.id, actions: acts }, token);
    const g5 = await (await post('/api/bot/start', { color: winner, level: 'normal' }, token)).json();
    await post('/api/bot/finish', { id: g5.id, actions: acts }, token);
    lb = await get('/api/leaderboard');
    assert.deepEqual(lb.map(p => [p.name, p.w, p.l]).sort(), [['Bror', 3, 3], ['EasyBot', 0, 1], ['HardBot', 3, 1], ['NormalBot', 0, 1]]);
  } finally {
    await srv.stop();
  }
});

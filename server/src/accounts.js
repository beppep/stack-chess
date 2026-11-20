// Optional accounts: one Durable Object ('main') holds every account, login session and finished game.
// The page calls it over HTTP (/api/*); Room and Lobby call whoami() and report() directly.
import { DurableObject } from 'cloudflare:workers';
import { rate } from './elo.js';
import { newSalt, hashPassword, checkPassword } from './password.js';
import '../../rules.js';

const R = globalThis.StackRules;
// Each computer level has an account too. Its games are played in the player's browser and
// reported here; the server replays every action with the rules before rating it.
const BOTS = { easy: { key: 'easybot', name: 'EasyBot' }, normal: { key: 'normalbot', name: 'NormalBot' }, hard: { key: 'hardbot', name: 'HardBot' } };
const botOf = level => BOTS[level] || BOTS.hard;

const NAME = /^[A-Za-z0-9_-]{3,20}$/;
const TRIES = 5;                      // wrong passwords before a name is locked
const LOCK = 15 * 60 * 1000;          // for this long
const CORS = {
  'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const newToken = () => [...crypto.getRandomValues(new Uint8Array(32))].map(x => x.toString(16).padStart(2, '0')).join('');
const gameKey = (key, endedAt) => 'game:' + key + ':' + String(9999999999999 - endedAt).padStart(13, '0');

export class Accounts extends DurableObject {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
    let body = {};
    if (req.method === 'POST') { try { body = (await req.json()) || {}; } catch (_) {} }
    if (req.method === 'POST' && path === '/api/signup') return this.signup(body.name, body.password);
    if (req.method === 'POST' && path === '/api/login') return this.login(body.name, body.password);
    if (req.method === 'POST' && path === '/api/logout') { await this.ctx.storage.delete('session:' + bearer); return json({}); }
    if (req.method === 'GET' && path === '/api/me') {
      const me = await this.whoami(bearer);
      return me ? json({ name: me.name, rating: me.rating }) : json({}, 401);
    }
    if (req.method === 'GET' && path === '/api/leaderboard') return this.leaderboard();
    if (req.method === 'POST' && path.startsWith('/api/bot/')) {
      const me = await this.whoami(bearer);
      if (!me) return json({}, 401);
      if (path === '/api/bot/start') return this.botStart(me, body.color, body.level);
      if (path === '/api/bot/update') return this.botFinish(me, body.id, body.actions, false);
      if (path === '/api/bot/finish') return this.botFinish(me, body.id, body.actions, true);
    }
    if (req.method === 'GET' && path === '/api/games') {
      const me = await this.whoami(bearer);
      return me ? this.games(me.key) : json({}, 401);
    }
    if (req.method === 'GET' && path.startsWith('/api/profile/')) {
      let who;
      try { who = decodeURIComponent(path.slice(13)).toLowerCase(); } catch (_) { return json({}, 404); }
      return this.profile(who);
    }
    return json({}, 404);
  }

  async startSession(key, name, rating) {
    const token = newToken();
    await this.ctx.storage.put('session:' + token, key);
    return json({ token, name, rating });
  }

  async signup(name, password) {
    if (typeof name !== 'string' || !NAME.test(name)) return json({ error: 'Names are 3-20 letters, digits, _ or -.' }, 400);
    if (typeof password !== 'string' || password.length < 6 || password.length > 200) return json({ error: 'Passwords are 6-200 characters.' }, 400);
    const key = name.toLowerCase(), salt = newSalt(), hash = await hashPassword(password, salt);
    if (Object.values(BOTS).some(b => b.key === key) || (await this.ctx.storage.get('user:' + key))) return json({ error: 'That name is taken.' }, 409);
    const user = { name, salt, hash, rating: 1200, rated: 0, w: 0, l: 0, d: 0, created: Date.now() };
    await this.ctx.storage.put('user:' + key, user);
    return this.startSession(key, name, user.rating);
  }

  async login(name, password) {
    const bad = () => json({ error: 'Wrong name or password.' }, 401);
    if (typeof name !== 'string' || !NAME.test(name) || typeof password !== 'string' || password.length > 200) return bad();
    const key = name.toLowerCase(), st = this.ctx.storage;
    const user = await st.get('user:' + key);
    if (!user || user.bot) return bad(); // unknown names get no fail record; nobody logs in as the bot
    // Count the attempt before the slow hash so parallel guesses all count; a success clears it.
    let fail = (await st.get('fail:' + key)) || { n: 0, until: 0 };
    if (fail.until && fail.until <= Date.now()) fail = { n: 0, until: 0 };
    if (fail.until > Date.now()) return json({ error: 'Too many wrong passwords. Try again in 15 minutes.' }, 429);
    fail.n++;
    if (fail.n >= TRIES) fail.until = Date.now() + LOCK;
    await st.put('fail:' + key, fail);
    if (!(await checkPassword(password, user.salt, user.hash))) return bad();
    await st.delete('fail:' + key);
    return this.startSession(key, user.name, user.rating);
  }

  async whoami(token) {
    if (typeof token !== 'string' || !token) return null;
    const key = await this.ctx.storage.get('session:' + token);
    const user = key && (await this.ctx.storage.get('user:' + key));
    return user ? { key, name: user.name, rating: user.rating } : null;
  }

  async leaderboard() {
    const users = [...(await this.ctx.storage.list({ prefix: 'user:' })).values()];
    // The computer levels are listed from the start, at 1200 until their first rated game.
    for (const b of Object.values(BOTS)) if (!users.some(u => u.name === b.name)) users.push({ name: b.name, rating: 1200, w: 0, l: 0, d: 0 });
    users.sort((a, b) => b.rating - a.rating || (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1));
    return json(users.slice(0, 100).map(({ name, rating, w, l, d }) => ({ name, rating, w, l, d })));
  }

  async profile(key) {
    const bot = Object.values(BOTS).find(b => b.key === key);
    const user = (await this.ctx.storage.get('user:' + key)) || (bot && { name: bot.name, rating: 1200, w: 0, l: 0, d: 0 });
    if (!user) return json({}, 404);
    const games = [...(await this.ctx.storage.list({ prefix: 'game:' + key + ':', limit: 50 })).values()];
    return json({ name: user.name, rating: user.rating, w: user.w, l: user.l, d: user.d, games });
  }

  // A player's unfinished games, the ones waiting for them first.
  async games(key) {
    const games = [...(await this.ctx.storage.list({ prefix: 'active:' + key + ':' })).values()];
    games.sort((a, b) => b.myTurn - a.myTurn || a.since - b.since);
    return json(games);
  }

  // A room tells us how its game stands, so each player's list stays current.
  async touch(g) {
    const st = this.ctx.storage;
    if (await st.get('done:' + g.code + ':' + g.round)) return; // a late message about a finished round
    for (const c of ['w', 'b']) {
      const me = g.seats[c], opp = g.seats[c === 'w' ? 'b' : 'w'];
      if (!me.key) continue;
      await st.put('active:' + me.key + ':' + g.code, {
        code: g.code, color: c, clock: g.clock, since: g.since, waiting: g.waiting, myTurn: !g.waiting && g.cur === c,
        rated: !!(g.rated && opp.key), opponent: { name: opp.name, account: !!opp.key }
      });
    }
  }
  async forget(code, seats) {
    for (const c of ['w', 'b']) if (seats[c].key) await this.ctx.storage.delete('active:' + seats[c].key + ':' + code);
  }

  // A finished round. Counted once per code and round; rated only when both players have accounts.
  // An aborted round leaves no trace: no game on the profile, no change to anyone's record.
  async report(r) {
    const st = this.ctx.storage, done = 'done:' + r.code + ':' + r.round;
    if (await st.get(done)) return { applied: false };
    await st.put(done, true);
    await this.forget(r.code, r.seats);
    if (r.aborted) return { applied: true };
    const users = {};
    for (const c of ['w', 'b']) users[c] = r.seats[c].key && (await st.get('user:' + r.seats[c].key));
    const score = r.winner === 'w' ? 1 : r.winner === 'b' ? 0 : 0.5;
    const rated = !!(r.rated && users.w && users.b && r.seats.w.key !== r.seats.b.key);
    const now = rated ? rate(users.w, users.b, score) : null;
    const ratings = rated ? { w: now.a, b: now.b } : undefined;
    for (const c of ['w', 'b']) {
      const u = users[c];
      if (!u) continue;
      const key = r.seats[c].key, o = c === 'w' ? 'b' : 'w';
      const result = r.winner === c ? 'win' : r.winner ? 'loss' : 'draw';
      const before = u.rating;
      u[result === 'win' ? 'w' : result === 'loss' ? 'l' : 'd']++;
      if (rated) { u.rating = ratings[c]; u.rated++; }
      await st.put('user:' + key, u);
      await st.put(gameKey(key, r.endedAt), {
        code: r.code, round: r.round, clock: r.clock, hostColor: r.hostColor, actions: r.actions, endedAt: r.endedAt,
        color: c, opponent: { name: r.seats[o].name, account: !!r.seats[o].key }, result, rated, rating: u.rating, delta: u.rating - before
      });
    }
    return rated ? { applied: true, ratings } : { applied: true };
  }

  // A rated game against a computer level starts with the player's first action. A player has one at a time:
  // starting another while one is open counts the open one as a loss, so leaving a lost game doesn't help.
  async botStart(me, color, level) {
    if ((color !== 'w' && color !== 'b') || !BOTS[level]) return json({}, 400);
    const st = this.ctx.storage, bot = BOTS[level];
    if (!(await st.get('user:' + bot.key))) {
      await st.put('user:' + bot.key, { name: bot.name, bot: true, rating: 1200, rated: 0, w: 0, l: 0, d: 0, created: Date.now() });
    }
    const open = await st.get('botopen:' + me.key);
    if (open) await this.botReport(me, open, open.actions || [], R.other(open.color));
    const g = { id: newToken().slice(0, 16), color, level, started: Date.now() };
    await st.put('botopen:' + me.key, g);
    return json({ id: g.id });
  }

  // Checks a game against a computer level with the rules. done: it must be over, or end in the player resigning.
  // Returns the checked actions and the winner, or null.
  botCheck(g, actions, done) {
    if (!Array.isArray(actions) || actions.length > 4000) return null;
    const G = R.freshGame(null), acts = [];
    for (const [i, a0] of actions.entries()) {
      if (!a0 || typeof a0 !== 'object' || G.phase === 'over') return null;
      if (a0.t === 'resign' && done && i === actions.length - 1) { acts.push({ t: 'resign', c: g.color }); break; }
      if (a0.t !== 'move' && a0.t !== 'resolve') return null;
      const a = { t: a0.t, c: G.cur };
      if (a.t === 'move') { a.from = a0.from; a.to = a0.to; if (a0.p) a.p = String(a0.p); }
      const gen = R.startAction(G, a);
      if (!gen) return null;
      R.drain(gen);
      acts.push(a);
    }
    const last = acts[acts.length - 1];
    if (last && last.t === 'resign') return { acts, winner: R.other(g.color) };
    if (G.phase === 'over') return done ? { acts, winner: G.result?.winner || null } : null;
    return done ? null : { acts };
  }

  // The page sends the moves so far after each of the player's turns (kept for the record if the game is
  // left), and with done when it is over.
  async botFinish(me, id, actions, done = true) {
    const st = this.ctx.storage, g = await st.get('botopen:' + me.key);
    if (!g || g.id !== id) return json({ error: 'No such game.' }, 404);
    const c = this.botCheck(g, actions, done);
    if (!c) return json({ error: 'Bad game.' }, 400);
    if (!done) { g.actions = c.acts; await st.put('botopen:' + me.key, g); return json({}); }
    const res = await this.botReport(me, g, c.acts, c.winner);
    return json({ rating: res.ratings ? res.ratings[g.color] : me.rating, bot: res.ratings ? res.ratings[R.other(g.color)] : null });
  }

  // Rated like an online game: the player is the "host", the bot the "guest".
  async botReport(me, g, acts, winner) {
    const bot = botOf(g.level);
    await this.ctx.storage.delete('botopen:' + me.key);
    const bc = R.other(g.color);
    const actions = acts.map(a => ({ ...a, by: a.c === g.color ? 'host' : 'guest' }));
    return this.report({
      code: 'bot-' + g.id, round: 1, clock: null, hostColor: g.color, actions, endedAt: Date.now(), rated: true, winner, aborted: false,
      seats: { [g.color]: { key: me.key, name: me.name }, [bc]: { key: bot.key, name: bot.name } }
    });
  }
}

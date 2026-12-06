// Big Deal — live shared money tracker for a dealer-doubles card game.
// Zero dependencies: plain Node.js (18+). Run: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const START_MONEY = 250000;
// Temporary single-table mode. Restore random room allocation when multi-room mode returns.
const SINGLE_ROOM = 'BIGDL';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'rooms.json');
const INDEX = path.join(__dirname, 'public', 'index.html');

const useBlob = Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
const blob = useBlob ? require('@vercel/blob') : null;
const isConflict = e => useBlob && (e?.constructor?.name === 'BlobPreconditionFailedError' || /precondition|etag|conflict/i.test(e?.message || ''));
const conflictDelay = attempt => new Promise(resolve => setTimeout(resolve, Math.min(1200, 80 * 2 ** attempt) + Math.random() * 120));
const roomPath = code => 'rooms/' + code + '.json';
const VERSION_MAX = 999999999999;
const versionPrefix = code => 'room-versions/' + code + '/';
const versionPath = (code, version) => versionPrefix(code) + String(VERSION_MAX - version).padStart(12, '0') + '.json';
async function readRoom(code) {
  if (!/^[A-Z0-9]{5}$/.test(code)) return null;
  if (!useBlob) {
    const room = rooms.get(code);
    return room ? { room, etag: null } : null;
  }
  // Immutable versions are ordered newest-first by reverse numeric pathname.
  // Listing is an origin metadata operation; the object itself cannot be stale.
  let newest = null, cursor;
  do {
    const page = await blob.list({ prefix: versionPrefix(code), limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const item of page.blobs) if (!newest || item.pathname < newest) newest = item.pathname;
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  const pathname = newest || roomPath(code);
  const result = await blob.get(pathname, { access: 'private', useCache: false });
  if (!result) return null;
  const room = await new Response(result.stream).json();
  if (room.code !== code) throw new Error('Room code mismatch');
  return { room, etag: result.blob.etag };
}
async function writeRoom(room, etag) {
  room.updated = Math.max(Date.now(), (room.updated || 0) + 1);
  room.version = (room.version || 0) + 1;
  if (!useBlob) { rooms.set(room.code, room); broadcast(room); return; }
  // Only one writer can create a given next version. Never overwrite a room.
  try {
    await blob.put(versionPath(room.code, room.version), JSON.stringify(room), {
      access: 'private', addRandomSuffix: false, contentType: 'application/json',
      allowOverwrite: false
    });
  } catch (e) {
    if (/already exists|overwrite|conflict|precondition/i.test(e?.message || '')) {
      throw new Error('Room version conflict');
    }
    throw e;
  }
}
const rooms = new Map(); // code -> room
const clients = new Map(); // code -> Set(res)

// ---------- persistence (survives restarts when the host keeps the disk) ----------
function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const r of raw) rooms.set(r.code, r);
  } catch (_) {}
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(DATA_FILE, JSON.stringify([...rooms.values()]), () => {});
  }, 500);
}
if (!useBlob) load();

// ---------- helpers ----------
/* Multi-room code generation disabled in single-table mode.
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  let s;
  do {
    s = '';
    for (let i = 0; i < 5; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  } while (rooms.has(s));
  return s;
}
*/
const newId = () => crypto.randomBytes(12).toString('hex');
const fmt = (n) => Math.round(n).toLocaleString('en-US');
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 20);

function publicState(room) {
  return {
    code: room.code,
    version: room.version || 0,
    hostId: room.hostId,
    round: room.round,
    roundOpen: room.roundOpen,
    dealerId: room.dealerId,
    startMoney: START_MONEY,
    players: room.players.map((p) => ({ id: p.id, name: p.name, money: p.money })),
    log: room.log.slice(-60),
    history: room.history,
    canUndo: room.undo.length > 0,
    pendingShowdown: room.pendingShowdown || null,
    billionCelebration: room.billionCelebration || null,
    updated: room.updated,
  };
}

function broadcast(room) {
  room.updated = Date.now();
  save();
  const set = clients.get(room.code);
  if (!set) return;
  const msg = `data: ${JSON.stringify(publicState(room))}\n\n`;
  for (const res of set) res.write(msg);
}

function addLog(room, kind, text, by) {
  room.log.push({ t: Date.now(), kind, text, by: by ? by.name : null });
  if (room.log.length > 300) room.log.splice(0, room.log.length - 300);
}

function snapshotForUndo(room) {
  room.undo.push(
    JSON.stringify({
      money: room.players.map((p) => [p.id, p.money]),
      dealerId: room.dealerId,
      round: room.round,
      roundOpen: room.roundOpen,
      historyLen: room.history.length,
    })
  );
  if (room.undo.length > 50) room.undo.shift();
}

function closeRound(room) {
  if (!room.roundOpen) return;
  const dealer = room.players.find((p) => p.id === room.dealerId);
  room.history.push({
    round: room.round,
    dealer: dealer ? dealer.name : '—',
    balances: Object.fromEntries(room.players.map((p) => [p.id, p.money])),
    names: Object.fromEntries(room.players.map((p) => [p.id, p.name])),
    t: Date.now(),
  });
  room.roundOpen = false;
}

// ---------- game actions ----------
function act(room, me, body) {
  const find = (id) => room.players.find((p) => p.id === id);
  const isHost = me.id === room.hostId;
  switch (body.type) {
    case 'deal': {
      const dealer = find(body.dealerId);
      if (!dealer) throw 'Pick a dealer';
      snapshotForUndo(room);
      closeRound(room);
      room.round += 1;
      room.roundOpen = true;
      room.dealerId = dealer.id;
      const before = dealer.money;
      dealer.money = before * 2;
      addLog(room, 'deal', `Round ${room.round}: ${dealer.name} deals — ${fmt(before)} ×2 = ${fmt(dealer.money)}`, me);
      return;
    }
    case 'pay': {
      const to = find(body.toId);
      const amount = Math.floor(Number(body.amount));
      if (!to || to.id === me.id) throw 'Pick who to pay';
      if (!Number.isFinite(amount) || amount <= 0) throw 'Enter an amount';
      if (amount > me.money) throw `You only have ${fmt(me.money)}`;
      snapshotForUndo(room);
      me.money -= amount;
      to.money += amount;
      addLog(room, 'pay', `${me.name} paid ${to.name} ${fmt(amount)}`, me);
      Object.assign(room.log[room.log.length - 1], { transfer: { id: newId(), fromId: me.id, toId: to.id, amount } });
      return;
    }
    case 'showdown': {
      if (room.pendingShowdown) throw 'A showdown is already awaiting approval';
      const ids = Array.isArray(body.winnerIds) ? [...new Set(body.winnerIds)] : [body.winnerId];
      const winners = ids.map(find);
      const l = find(body.loserId);
      if (!l || !winners.length || winners.some(w => !w || w.id === l.id))
        throw 'Pick at least one winner and exactly one loser';
      room.pendingShowdown = {
        id: newId(), winnerIds: ids, loserId: l.id, proposedBy: me.id,
        approvedIds: [], balances: Object.fromEntries([...winners, l].map(p => [p.id, p.money]))
      };
      addLog(room, 'showdown', 'Showdown proposed: ' + winners.map(w => w.name).join(', ') + ' ×2; ' + l.name + ' ÷4 — awaiting approval', me);
      return;
    }
    case 'approveShowdown':
    case 'rejectShowdown': {
      const pending = room.pendingShowdown;
      if (!pending || pending.id !== body.showdownId) throw 'This showdown is no longer pending';
      const involved = [...pending.winnerIds, pending.loserId];
      const isParticipant = involved.includes(me.id);
      if (body.type === 'rejectShowdown') {
        if (!isParticipant && me.id !== pending.proposedBy && !isHost) throw 'You cannot cancel this showdown';
        room.pendingShowdown = null;
        addLog(room, 'showdown', 'Showdown cancelled by ' + me.name + ' — balances unchanged', me);
        return;
      }
      if (!isParticipant) throw 'Only involved players can approve';
      if (!pending.approvedIds.includes(me.id)) pending.approvedIds.push(me.id);
      if (!involved.every(id => pending.approvedIds.includes(id))) return;
      if (involved.some(id => !find(id) || find(id).money !== pending.balances[id])) {
        room.pendingShowdown = null;
        addLog(room, 'showdown', 'Showdown cancelled because a balance changed — propose it again', me);
        return;
      }
      snapshotForUndo(room);
      const changes = pending.winnerIds.map(id => {
        const w = find(id), before = w.money;
        w.money *= 2;
        return w.name + ' ' + fmt(before) + ' → ' + fmt(w.money);
      });
      const l = find(pending.loserId), lb = l.money;
      l.money = Math.round(lb / 4);
      room.pendingShowdown = null;
      addLog(room, 'showdown', 'Showdown unanimously approved — ' + [...changes, l.name + ' ' + fmt(lb) + ' → ' + fmt(l.money)].join(', '), me);
      return;
    }
    case 'endRound': {
      if (!room.roundOpen) throw 'No round in progress';
      snapshotForUndo(room);
      closeRound(room);
      addLog(room, 'end', `Round ${room.round} saved`, me);
      return;
    }
    case 'undo': {
      if (!isHost) throw 'Only the host can undo';
      const snap = room.undo.pop();
      if (!snap) throw 'Nothing to undo';
      const s = JSON.parse(snap);
      const m = new Map(s.money);
      for (const p of room.players) if (m.has(p.id)) p.money = m.get(p.id);
      room.dealerId = s.dealerId;
      room.round = s.round;
      room.roundOpen = s.roundOpen;
      room.history.length = s.historyLen;
      addLog(room, 'undo', `${me.name} undid the last action`, me);
      return;
    }
    case 'rename': {
      const p = find(body.playerId || me.id);
      if (!p || (p.id !== me.id && !isHost)) throw 'You cannot rename this player';
      const name = cleanName(body.name);
      if (!name) throw 'Enter your name';
      if (room.players.some(x => x.id !== p.id && x.name.toLowerCase() === name.toLowerCase())) throw 'That name is taken at this table';
      const old = p.name;
      p.name = name;
      addLog(room, 'edit', old + ' changed name to ' + name, me);
      return;
    }
    case 'setMoney': {
      if (!isHost) throw 'Only the host can edit balances';
      const p = find(body.playerId);
      const amount = Math.floor(Number(body.amount));
      if (!p || !Number.isSafeInteger(amount) || amount < 0) throw 'Invalid amount';
      snapshotForUndo(room);
      const before = p.money;
      p.money = amount;
      addLog(room, 'edit', `${me.name} set ${p.name}'s money ${fmt(before)} → ${fmt(amount)}`, me);
      return;
    }
    case 'remove': {
      if (!isHost) throw 'Only the host can remove players';
      const p = find(body.playerId);
      if (!p || p.id === room.hostId) throw 'Cannot remove';
      room.players = room.players.filter((x) => x.id !== p.id);
      if (room.dealerId === p.id) room.dealerId = null;
      room.undo = [];
      addLog(room, 'edit', `${p.name} left the table`, me);
      return;
    }
    case 'reset': {
      if (!isHost) throw 'Only the host can reset';
      for (const p of room.players) p.money = START_MONEY;
      room.round = 0;
      room.roundOpen = false;
      room.dealerId = null;
      room.history = [];
      room.undo = [];
      addLog(room, 'reset', `${me.name} started a new game — everyone back to ${fmt(START_MONEY)}`, me);
      return;
    }
    default:
      throw 'Unknown action';
  }
}

// ---------- HTTP ----------
function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (_) { resolve({}); } });
  });
}
function addPlayer(room, name) {
  const p = { id: newId(), token: newId(), name, money: START_MONEY };
  room.players.push(p);
  return p;
}

const server = http.createServer(async (req, res) => {
  try {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);

  // API
  if (parts[0] === 'api' && parts[1] === 'rooms') {
    // create room
    if (req.method === 'POST' && parts.length === 2) {
      const { name } = await readBody(req);
      const n = cleanName(name);
      if (!n) return json(res, 400, { error: 'Enter your name' });
      const code = SINGLE_ROOM;
      if (await readRoom(code)) return json(res, 409, { error: 'The table is already open. Join it instead.' });
      const room = { code, hostId: null, players: [], round: 0, roundOpen: false, dealerId: null, log: [], history: [], undo: [], created: Date.now(), updated: Date.now() };
      const p = addPlayer(room, n);
      room.hostId = p.id;
      addLog(room, 'join', `${n} opened the table`);
      try { await writeRoom(room, null); } catch (e) { if (isConflict(e)) return json(res, 409, { error: 'The table is already open. Join it instead.' }); throw e; }
      return json(res, 200, { code, playerId: p.id, token: p.token, state: publicState(room) });
    }
    // Reject legacy room API routes; only the single shared table is active.
    if (parts[2] !== SINGLE_ROOM) return json(res, 404, { error: 'Only the shared table is active' });
    const record = await readRoom(SINGLE_ROOM);
    let room = record?.room;
    if (!room) return json(res, 404, { error: 'Room not found' });

    if (req.method === 'GET' && parts.length === 3) return json(res, 200, publicState(room));

    if (req.method === 'POST' && parts[3] === 'join') {
      const { name } = await readBody(req);
      const n = cleanName(name);
      if (!n) return json(res, 400, { error: 'Enter your name' });
      let current = record;
      for (let attempt = 0; attempt < 8; attempt++) {
        if (!current) return json(res, 404, { error: 'Room not found' });
        room = current.room;
        if (room.players.some(p => p.name.toLowerCase() === n.toLowerCase()))
          return json(res, 400, { error: 'That name is taken at this table' });
        const p = addPlayer(room, n);
        addLog(room, 'join', n + ' joined with ' + fmt(START_MONEY));
        try {
          await writeRoom(room, current.etag);
          return json(res, 200, { code: room.code, playerId: p.id, token: p.token, state: publicState(room) });
        } catch (e) {
          if (!isConflict(e)) throw e;
          await conflictDelay(attempt);
          current = await readRoom(room.code);
        }
      }
      return json(res, 409, { error: 'Table is busy — please try joining again' });
    }

    if (req.method === 'GET' && parts[3] === 'stream') {
      if (useBlob) return json(res, 410, { error: 'Use the room state endpoint' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`retry: 2000\ndata: ${JSON.stringify(publicState(room))}\n\n`);
      if (!clients.has(room.code)) clients.set(room.code, new Set());
      clients.get(room.code).add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); clients.get(room.code)?.delete(res); });
      return;
    }

    if (req.method === 'POST' && parts[3] === 'action') {
      const body = await readBody(req);
      let current = record;
      for (let attempt = 0; attempt < 8; attempt++) {
        if (!current) return json(res, 404, { error: 'Room not found' });
        room = current.room;
        const me = room.players.find(p => p.token === body.token);
        if (!me) return json(res, 403, { error: 'You are not at this table — join first' });
        try {
          const before = new Map(room.players.map(p => [p.id, p.money]));
          act(room, me, body);
          if (body.type === 'reset') {
            room.billionCelebrated = [];
            room.billionCelebration = null;
          } else {
            // Once per player per game; only a real upward threshold crossing counts.
            const celebrated = new Set(room.billionCelebrated || []);
            const reached = room.players.filter(p => p.money >= 1000000000 && (before.get(p.id) || 0) < 1000000000 && !celebrated.has(p.id));
            if (reached.length) {
              reached.forEach(p => celebrated.add(p.id));
              room.billionCelebrated = [...celebrated];
              room.billionCelebration = { id: newId(), names: reached.map(p => p.name), at: Date.now() };
            }
          }
          const pending = room.pendingShowdown;
          if (pending && [...pending.winnerIds, pending.loserId].some(id => {
            const p = room.players.find(x => x.id === id);
            return !p || p.money !== pending.balances[id];
          })) {
            room.pendingShowdown = null;
            addLog(room, 'showdown', 'Pending showdown cancelled because a player or balance changed', me);
          }
          if (body.type === 'reset') room.pendingShowdown = null;
        }
        catch (e) { return json(res, 400, { error: String(e) }); }
        try {
          await writeRoom(room, current.etag);
          return json(res, 200, { ok: true, state: publicState(room) });
        } catch (e) {
          if (!isConflict(e)) throw e;
          await conflictDelay(attempt);
          current = await readRoom(room.code);
        }
      }
      return json(res, 409, { error: 'Room changed — please try again' });
    }
    return json(res, 404, { error: 'Not found' });
  }

  // Everything else serves the app (/, /r/CODE)
  fs.readFile(INDEX, (err, data) => {
    if (err) { res.writeHead(500); return res.end('Missing public/index.html'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
  } catch (err) {
    console.error('Room request failed:', err?.constructor?.name || err?.name || 'Error', String(err?.message || '').replace(/https?:\/\/[^\s]+/g, '[url]').slice(0, 240));
    if (!res.headersSent) json(res, err?.name === 'BlobPreconditionFailedError' ? 409 : 503,
      { error: err?.name === 'BlobPreconditionFailedError' ? 'Room changed — please try again' : 'Room service temporarily unavailable' });
    else res.end();
  }
});

// Drop rooms idle for 3 days
/* Multi-room idle cleanup disabled: the single table remains available.
if (!useBlob) setInterval(() => {
  const cutoff = Date.now() - 3 * 864e5;
  for (const [code, r] of rooms) if (r.updated < cutoff && !(clients.get(code)?.size)) rooms.delete(code);
  save();
}, 3600e3); */

server.listen(PORT, () => console.log(`Big Deal running on http://localhost:${PORT}`));

/* Serpent Duel — authoritative game server (zero dependencies) */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ---------- minimal WebSocket server (RFC 6455, text frames) ---------- */
class MiniSocket {
  constructor(socket) {
    this.socket = socket;
    this.readyState = 1;
    this.handlers = { message: [], close: [] };
    this.buf = Buffer.alloc(0);
    socket.on('data', d => this._feed(d));
    const bye = () => this._close();
    socket.on('close', bye); socket.on('error', bye); socket.on('end', bye);
  }
  on(ev, fn) { if (this.handlers[ev]) this.handlers[ev].push(fn); }
  _close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.handlers.close.forEach(f => f());
    this.socket.destroy();
  }
  _feed(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (true) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      const maskOff = off, dataOff = masked ? off + 4 : off;
      if (this.buf.length < dataOff + len) return;
      let payload = this.buf.subarray(dataOff, dataOff + len);
      if (masked) {
        const mask = this.buf.subarray(maskOff, maskOff + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = this.buf.subarray(dataOff + len);
      if (opcode === 1) this.handlers.message.forEach(f => f(payload.toString('utf8')));
      else if (opcode === 8) { this._frame(8, Buffer.alloc(0)); this._close(); return; }
      else if (opcode === 9) this._frame(10, payload); // ping -> pong
      // opcode 10 (pong) and continuation/binary ignored
    }
  }
  _frame(opcode, payload) {
    if (this.socket.destroyed) return;
    let header;
    if (payload.length < 126) header = Buffer.from([0x80 | opcode, payload.length]);
    else if (payload.length < 65536) {
      header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }
  send(str) { if (this.readyState === 1) this._frame(1, Buffer.from(str, 'utf8')); }
}

function attachWebSockets(server, onConnection) {
  const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    socket.setNoDelay(true);
    onConnection(new MiniSocket(socket));
  });
}

const PORT = process.env.PORT || 3000;
const COLS = 28, ROWS = 20;
const BASE_TICK = 160, MIN_TICK = 110;
const COST = { venom: 3, whip: 4, shed: 5 };
const MAXE = 10;

/* ---------- static server ---------- */
const server = http.createServer((req, res) => {
  let file = path.join(__dirname, 'public', 'index.html');
  if (!fs.existsSync(file)) file = path.join(__dirname, 'index.html'); // flat layout fallback
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  fs.createReadStream(file).pipe(res);
});

const rooms = new Map(); // code -> room

function code4() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = Array.from({ length: 4 }, () => A[Math.floor(Math.random() * A.length)]).join(''); }
  while (rooms.has(c));
  return c;
}

/* ---------- game ---------- */
function mkSnake(idx) {
  const y1 = 5, y2 = ROWS - 6;
  const body = idx === 0
    ? [{ x: 6, y: y1 }, { x: 5, y: y1 }, { x: 4, y: y1 }, { x: 3, y: y1 }]
    : [{ x: COLS - 7, y: y2 }, { x: COLS - 6, y: y2 }, { x: COLS - 5, y: y2 }, { x: COLS - 4, y: y2 }];
  return {
    body, dir: idx === 0 ? { x: 1, y: 0 } : { x: -1, y: 0 }, queue: [],
    grow: 0, alive: true, energy: 3, slowT: 0, stunT: 0, ghostT: 0
  };
}

function mkGame() {
  return {
    t: 0, tick: BASE_TICK, phase: 'lobby',
    snakes: [mkSnake(0), mkSnake(1)],
    foods: [], projectiles: [], wins: [0, 0], ready: [false, false]
  };
}

function occupied(g, x, y) {
  return g.snakes.some(s => s.body.some(b => b.x === x && b.y === y)) ||
         g.foods.some(f => f.x === x && f.y === y);
}

function spawnFood(g, gold) {
  for (let i = 0; i < 200; i++) {
    const x = 1 + Math.floor(Math.random() * (COLS - 2));
    const y = 1 + Math.floor(Math.random() * (ROWS - 2));
    if (!occupied(g, x, y)) { g.foods.push({ x, y, gold: !!gold }); return; }
  }
}

function resetRound(g) {
  g.snakes = [mkSnake(0), mkSnake(1)];
  g.foods = []; g.projectiles = []; g.t = 0; g.tick = BASE_TICK;
  g.ready = [false, false];
  spawnFood(g); spawnFood(g); spawnFood(g);
}

function step(room) {
  const g = room.game;
  const events = [];
  g.t++;

  for (const s of g.snakes) {
    if (s.slowT > 0) s.slowT--;
    if (s.stunT > 0) s.stunT--;
    if (s.ghostT > 0) s.ghostT--;
  }

  // projectiles: 2 substeps per tick
  for (const p of [...g.projectiles]) {
    let done = false;
    for (let sub = 0; sub < 2 && !done; sub++) {
      p.x += p.dx; p.y += p.dy;
      if (p.x < 0 || p.y < 0 || p.x >= COLS || p.y >= ROWS) {
        g.projectiles.splice(g.projectiles.indexOf(p), 1); done = true; break;
      }
      const o = g.snakes[1 - p.owner];
      if (o.ghostT <= 0 && o.body.some(b => b.x === p.x && b.y === p.y)) {
        o.slowT = 12;
        events.push({ e: 'venomHit', x: p.x, y: p.y });
        g.projectiles.splice(g.projectiles.indexOf(p), 1); done = true;
      }
    }
  }

  // movement
  const moved = [false, false];
  g.snakes.forEach((s, i) => {
    if (s.stunT > 0) return;
    if (s.slowT > 0 && g.t % 2 === 1) return;
    moved[i] = true;
    if (s.queue.length) s.dir = s.queue.shift();
    const h = { x: s.body[0].x + s.dir.x, y: s.body[0].y + s.dir.y };
    s.body.unshift(h);
    const fi = g.foods.findIndex(f => f.x === h.x && f.y === h.y);
    if (fi >= 0) {
      const f = g.foods.splice(fi, 1)[0];
      s.grow += f.gold ? 3 : 1;
      s.energy = Math.min(MAXE, s.energy + (f.gold ? 5 : 2));
      events.push({ e: 'eat', x: f.x, y: f.y, gold: f.gold });
      spawnFood(g, Math.random() < 0.12);
      g.tick = Math.max(MIN_TICK, g.tick - 1);
    }
    if (s.grow > 0) s.grow--; else s.body.pop();
  });

  // collisions
  const dead = [false, false];
  g.snakes.forEach((s, i) => {
    if (!moved[i]) return;
    const h = s.body[0], o = g.snakes[1 - i];
    const ghosts = s.ghostT > 0 || o.ghostT > 0;
    if (h.x < 0 || h.y < 0 || h.x >= COLS || h.y >= ROWS) dead[i] = true;
    else if (s.body.slice(1).some(b => b.x === h.x && b.y === h.y)) dead[i] = true;
    else if (!ghosts) {
      const oStart = moved[1 - i] ? 1 : 0;
      if (o.body.slice(oStart).some(b => b.x === h.x && b.y === h.y)) dead[i] = true;
    }
  });
  const [a, b] = g.snakes;
  if (moved[0] && moved[1] && a.ghostT <= 0 && b.ghostT <= 0) {
    if (a.body[0].x === b.body[0].x && a.body[0].y === b.body[0].y) { dead[0] = dead[1] = true; }
    if (b.body[1] && a.body[1] &&
        a.body[0].x === b.body[1].x && a.body[0].y === b.body[1].y &&
        b.body[0].x === a.body[1].x && b.body[0].y === a.body[1].y) { dead[0] = dead[1] = true; }
  }

  if (dead[0] || dead[1]) {
    g.snakes.forEach((s, i) => {
      if (dead[i]) { s.alive = false; events.push({ e: 'die', who: i, body: s.body }); }
    });
    endRound(room, dead, events);
    return;
  }
  broadcastState(room, events);
  room.timer = setTimeout(() => step(room), g.tick);
}

function endRound(room, dead, events) {
  const g = room.game;
  clearTimeout(room.timer);
  let winner = -1;
  if (!(dead[0] && dead[1])) {
    winner = dead[0] ? 1 : 0;
    g.wins[winner]++;
  }
  const matchOver = winner >= 0 && g.wins[winner] >= 3;
  g.phase = matchOver ? 'matchEnd' : 'roundEnd';
  if (matchOver) g.matchWinner = winner;
  broadcastState(room, events);
  broadcast(room, { type: 'roundEnd', winner, wins: g.wins, matchOver });
}

function tryAbility(room, i, which) {
  const g = room.game;
  if (g.phase !== 'play') return;
  const s = g.snakes[i], o = g.snakes[1 - i];
  if (!s.alive || s.stunT > 0 || !(which in COST) || s.energy < COST[which]) return;
  s.energy -= COST[which];
  const events = [];

  if (which === 'venom') {
    const h = s.body[0];
    g.projectiles.push({ x: h.x + s.dir.x, y: h.y + s.dir.y, dx: s.dir.x, dy: s.dir.y, owner: i });
    events.push({ e: 'venomShot', x: h.x, y: h.y });
  } else if (which === 'whip') {
    const tail = s.body[s.body.length - 1];
    events.push({ e: 'whip', x: tail.x, y: tail.y, who: i });
    const oh = o.body[0];
    if (Math.max(Math.abs(oh.x - tail.x), Math.abs(oh.y - tail.y)) <= 2) {
      o.stunT = 5;
      events.push({ e: 'stun', x: oh.x, y: oh.y });
    }
  } else if (which === 'shed') {
    events.push({ e: 'shed', who: i, segs: s.body.map(bd => ({ ...bd })) });
    s.ghostT = 14;
  }
  broadcastState(room, events);
}

function startCountdown(room) {
  const g = room.game;
  resetRound(g);
  g.phase = 'count';
  let n = 3;
  broadcast(room, { type: 'count', n });
  broadcastState(room, []);
  room.countIv = setInterval(() => {
    if (g.phase !== 'count') { clearInterval(room.countIv); return; }
    n--;
    if (n <= 0) {
      clearInterval(room.countIv);
      g.phase = 'play';
      broadcast(room, { type: 'go' });
      room.timer = setTimeout(() => step(room), g.tick);
    } else broadcast(room, { type: 'count', n });
  }, 650);
}

/* ---------- net ---------- */
function send(ws, msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function broadcast(room, msg) { room.players.forEach(p => p && send(p.ws, msg)); }

function stateMsg(g, events) {
  return {
    type: 'state', phase: g.phase, wins: g.wins,
    snakes: g.snakes.map(s => ({
      body: s.body, dir: s.dir, alive: s.alive, energy: s.energy,
      slowT: s.slowT, stunT: s.stunT, ghostT: s.ghostT
    })),
    foods: g.foods, projectiles: g.projectiles, events: events || []
  };
}
function broadcastState(room, events) { broadcast(room, stateMsg(room.game, events)); }

const DIRS_OK = d => d && [-1, 0, 1].includes(d.x) && [-1, 0, 1].includes(d.y) && Math.abs(d.x) + Math.abs(d.y) === 1;

attachWebSockets(server, (ws) => {
  let room = null, idx = -1;

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.type === 'create') {
      const code = code4();
      room = { code, players: [null, null], game: mkGame(), timer: null, countIv: null };
      rooms.set(code, room);
      idx = 0; room.players[0] = { ws };
      send(ws, { type: 'joined', idx, code });
      return;
    }

    if (m.type === 'join') {
      const code = String(m.code || '').toUpperCase().trim();
      const r = rooms.get(code);
      if (!r) { send(ws, { type: 'error', msg: 'Room not found — check the code.' }); return; }
      const free = r.players[0] ? (r.players[1] ? -1 : 1) : 0;
      if (free === -1) { send(ws, { type: 'error', msg: 'Room is full.' }); return; }
      room = r; idx = free; room.players[idx] = { ws };
      send(ws, { type: 'joined', idx, code });
      if (room.players[0] && room.players[1]) {
        broadcast(room, { type: 'opponentJoined' });
        startCountdown(room);
      }
      return;
    }

    if (!room || idx < 0) return;
    const g = room.game;

    if (m.type === 'dir') {
      if (g.phase !== 'play' || !DIRS_OK(m.dir)) return;
      const s = g.snakes[idx];
      const last = s.queue.length ? s.queue[s.queue.length - 1] : s.dir;
      if (m.dir.x === -last.x && m.dir.y === -last.y) return;
      if (m.dir.x === last.x && m.dir.y === last.y) return;
      if (s.queue.length < 2) s.queue.push(m.dir);
    }
    else if (m.type === 'ability') tryAbility(room, idx, m.which);
    else if (m.type === 'ready') {
      if (g.phase === 'roundEnd' || g.phase === 'matchEnd') {
        if (g.phase === 'matchEnd' && !g.rematchArmed) {
          g.wins = [0, 0]; g.matchWinner = undefined; g.rematchArmed = true;
        }
        g.ready[idx] = true;
        broadcast(room, { type: 'ready', who: idx, ready: g.ready });
        if (g.ready[0] && g.ready[1]) { g.rematchArmed = false; startCountdown(room); }
      }
    }
  });

  ws.on('close', () => {
    if (!room) return;
    clearTimeout(room.timer); clearInterval(room.countIv);
    room.players[idx] = null;
    const other = room.players[0] || room.players[1];
    if (other) {
      room.game = mkGame();
      send(other.ws, { type: 'opponentLeft' });
    } else {
      rooms.delete(room.code);
    }
  });
});

server.listen(PORT, () => console.log('Serpent Duel server on http://localhost:' + PORT));

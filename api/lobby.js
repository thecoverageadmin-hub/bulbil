// Bulbil arkadaş lobisi ve süreli yarışma API'si (Vercel fonksiyonu + Upstash Redis REST)
// Tek uç nokta: POST /api/lobby  { action, ... }

const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const LOBBY_TTL = 60 * 60 * 24 * 30; // 30 gün (her etkinlikte yenilenir)
const DAY_TTL = 60 * 60 * 24 * 9;    // günlük sonuçlar 9 gün tutulur
const RACE_TTL = 60 * 60 * 24;       // yarışma kayıtları 1 gün
const MAX_MEMBERS = 30;
const RACE_DURS = [120, 180, 300, 600];
const RACE_LEAD_MS = 10000;          // başlamadan önce 10 sn geri sayım

async function redis(cmds) {
  const r = await fetch(`${URL_}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error("redis " + r.status);
  const out = await r.json();
  return out.map(x => { if (x.error) throw new Error(x.error); return x.result; });
}

const CODE_CH = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from({ length: 6 }, () => CODE_CH[Math.floor(Math.random() * CODE_CH.length)]).join("");
const okCode = c => typeof c === "string" && /^[A-Z2-9]{6}$/.test(c);
const okPid = p => typeof p === "string" && /^[a-z0-9]{12,40}$/.test(p);
const cleanNick = n => (typeof n === "string" ? n : "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 16);
const int = (v, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo; };

function serverDayNo() { // istemcideki gün numarasıyla aynı mantık (İstanbul saati)
  const now = new Date(Date.now() + 3 * 3600e3); // UTC+3
  const d = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((d - Date.UTC(2026, 10, 30)) / 864e5) + 1;
}

async function loadLobby(code) {
  const [raw] = await redis([["GET", `lobi:${code}`]]);
  return raw ? JSON.parse(raw) : null;
}
const saveLobby = (code, L) => ["SET", `lobi:${code}`, JSON.stringify(L), "EX", LOBBY_TTL];

async function view(code, L, pid) {
  const today = serverDayNo();
  const days = Array.from({ length: 7 }, (_, i) => today - i);
  const cmds = days.map(d => ["HGETALL", `lobi:${code}:g:${d}`]);
  const race = L.race || null;
  if (race) cmds.push(["HGETALL", `lobi:${code}:y:${race.id}`]);
  const res = await redis(cmds);
  const parseHash = arr => { const o = {}; if (Array.isArray(arr)) for (let i = 0; i < arr.length; i += 2) o[arr[i]] = JSON.parse(arr[i + 1]); return o; };
  const dayData = days.map((d, i) => parseHash(res[i]));
  const raceData = race ? parseHash(res[days.length]) : {};
  const pts = r => (r && r.w ? 7 - r.t : 0);
  const members = Object.entries(L.m).map(([id, m]) => {
    const t = dayData[0][id] || {};
    let week = 0; dayData.forEach(dd => { const r = dd[id]; if (r) week += pts(r.k) + pts(r.i); });
    const rs = raceData[id];
    return { me: id === pid, nick: m.n, owner: id === L.o, stars: m.s || 0, streak: m.st || 0,
      k: t.k || null, i: t.i || null, week, race: rs ? { p: rs.p, n: rs.n } : null };
  });
  return { ok: true, code, now: Date.now(), today, owner: L.o === pid,
    race: race ? { id: race.id, seed: race.seed, start: race.start, dur: race.dur, by: L.m[race.by] ? L.m[race.by].n : "" } : null,
    members };
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ ok: false, err: "POST gerekli" });
  if (!URL_ || !TOKEN) return res.status(500).json({ ok: false, err: "Veritabanı bağlı değil" });
  let b = req.body || {};
  if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  const { action, pid } = b;
  try {
    if (!okPid(pid)) return res.status(400).json({ ok: false, err: "Geçersiz oyuncu" });

    if (action === "create") {
      const nick = cleanNick(b.nick); if (!nick) return res.status(400).json({ ok: false, err: "Takma ad gerekli" });
      let code; for (let i = 0; i < 6; i++) { code = newCode(); const [ex] = await redis([["EXISTS", `lobi:${code}`]]); if (!ex) break; }
      const L = { o: pid, c: Date.now(), m: { [pid]: { n: nick, j: Date.now() } }, race: null };
      await redis([saveLobby(code, L)]);
      return res.json(await view(code, L, pid));
    }

    const code = typeof b.code === "string" ? b.code.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
    if (!okCode(code)) return res.status(400).json({ ok: false, err: "Lobi kodu geçersiz" });
    const L = await loadLobby(code);
    if (!L) return res.status(404).json({ ok: false, err: "Böyle bir lobi yok ya da süresi doldu" });

    if (action === "join") {
      const nick = cleanNick(b.nick); if (!nick) return res.status(400).json({ ok: false, err: "Takma ad gerekli" });
      if (!L.m[pid] && Object.keys(L.m).length >= MAX_MEMBERS) return res.status(400).json({ ok: false, err: "Lobi dolu (en fazla 30 kişi)" });
      L.m[pid] = Object.assign(L.m[pid] || { j: Date.now() }, { n: nick });
      await redis([saveLobby(code, L)]);
      return res.json(await view(code, L, pid));
    }

    if (!L.m[pid]) return res.status(403).json({ ok: false, err: "Bu lobinin üyesi değilsin" });

    if (action === "get") {
      const p = b.prof || {};
      if (p && typeof p === "object") { L.m[pid].s = int(p.stars, 0, 1000); L.m[pid].st = int(p.streak, 0, 10000); }
      const cmds = [saveLobby(code, L)];
      // bugünkü günlük sonuçlar (istemci gönderirse)
      const day = int(b.day, 0, 1e6);
      if (b.daily && Math.abs(day - serverDayNo()) <= 1) {
        const r = {};
        for (const m of ["k", "i"]) { const x = b.daily[m]; if (x && typeof x === "object") r[m] = { w: !!x.w, t: int(x.t, 1, 6) }; }
        if (r.k || r.i) cmds.push(["HSET", `lobi:${code}:g:${day}`, pid, JSON.stringify(r)], ["EXPIRE", `lobi:${code}:g:${day}`, DAY_TTL]);
      }
      await redis(cmds);
      return res.json(await view(code, L, pid));
    }

    if (action === "leave") {
      delete L.m[pid];
      if (!Object.keys(L.m).length) { await redis([["DEL", `lobi:${code}`]]); return res.json({ ok: true, left: true }); }
      if (L.o === pid) L.o = Object.keys(L.m)[0];
      await redis([saveLobby(code, L)]);
      return res.json({ ok: true, left: true });
    }

    if (action === "raceStart") {
      const now = Date.now();
      if (L.race && now < L.race.start + L.race.dur * 1000) return res.status(409).json({ ok: false, err: "Zaten devam eden bir yarışma var" });
      const dur = RACE_DURS.includes(Number(b.dur)) ? Number(b.dur) : 180;
      L.race = { id: Math.random().toString(36).slice(2, 10), seed: Math.floor(Math.random() * 1e9), start: now + RACE_LEAD_MS, dur, by: pid };
      await redis([saveLobby(code, L)]);
      return res.json(await view(code, L, pid));
    }

    if (action === "raceScore") {
      const r = L.race;
      if (!r || b.raceId !== r.id) return res.status(409).json({ ok: false, err: "Yarışma bulunamadı" });
      if (Date.now() > r.start + r.dur * 1000 + 15000) return res.status(409).json({ ok: false, err: "Yarışma bitti" });
      const maxWords = Math.ceil(r.dur / 8);
      const n = int(b.solved, 0, maxWords), p = int(b.score, 0, n * 6);
      const key = `lobi:${code}:y:${r.id}`;
      await redis([["HSET", key, pid, JSON.stringify({ p, n })], ["EXPIRE", key, RACE_TTL]]);
      return res.json({ ok: true });
    }

    return res.status(400).json({ ok: false, err: "Bilinmeyen işlem" });
  } catch (e) {
    return res.status(500).json({ ok: false, err: "Sunucu hatası, biraz sonra tekrar dene" });
  }
};

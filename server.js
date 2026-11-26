import express from "express";
import cors from "cors";
import crypto from "node:crypto";
import Database from "better-sqlite3";

// ================= CONFIG =================
const {
  BOT_TOKEN, GAME_ORIGIN = "*", TON_ADDRESS, TRON_ADDRESS,
  PORT = 3000, DB_PATH = "./data.db", TONCENTER_API_KEY, TRONGRID_API_KEY
} = process.env;

if (!BOT_TOKEN || !TON_ADDRESS || !TRON_ADDRESS) {
  console.error("Faltan variables: BOT_TOKEN, TON_ADDRESS, TRON_ADDRESS");
  process.exit(1);
}

const MAX_BOOSTS = 2;                 // debe coincidir con MAX_BOOST_PURCHASES del juego
const ORDER_TTL_MIN = 60;             // minutos que dura una orden
const POLL_MS = 30_000;               // cada cuánto se revisa la blockchain
const USDT_TRC20 = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const USDT_TON_MASTER = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";

// Paquetes: id = multiplicador. Precio en USDT.
const PACKS = {
  "1.5": 5.99, "2.0": 10.99, "3.0": 17.99, "4.0": 25.99,
  "6.0": 45.99, "8.0": 59.99, "10.0": 74.99, "15.0": 99.99
};
const NETWORKS = {
  "USDT-TON":   { address: TON_ADDRESS },
  "USDT-TRC20": { address: TRON_ADDRESS }
};

// ================= BASE DE DATOS =================
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  mult REAL NOT NULL DEFAULT 1,
  boost_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  pack TEXT NOT NULL,
  network TEXT NOT NULL,
  amount_units INTEGER NOT NULL,       -- USDT x 1,000,000
  status TEXT NOT NULL DEFAULT 'pending', -- pending | paid | paid_not_applied
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  tx_hash TEXT UNIQUE,
  paid_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_orders_pending ON orders(status, network, amount_units);
`);

const getPlayer = (id) => {
  db.prepare("INSERT OR IGNORE INTO players (id) VALUES (?)").run(id);
  return db.prepare("SELECT * FROM players WHERE id = ?").get(id);
};

// ================= AUTENTICACIÓN TELEGRAM =================
function verifyInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const dataCheck = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calc = crypto.createHmac("sha256", secret).update(dataCheck).digest("hex");
  const a = Buffer.from(calc, "hex"), b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const age = Date.now() / 1000 - Number(params.get("auth_date") || 0);
  if (age > 86400) return null; // datos con más de 24 h
  try { return JSON.parse(params.get("user")); } catch { return null; }
}

function auth(req, res, next) {
  const header = req.get("Authorization") || "";
  const user = header.startsWith("tma ") ? verifyInitData(header.slice(4)) : null;
  if (!user?.id) return res.status(401).json({ error: "No autorizado. Abre el juego desde Telegram." });
  req.playerId = String(user.id);
  next();
}

// ================= API =================
const app = express();
app.use(cors({ origin: GAME_ORIGIN }));
app.use(express.json());

const fmtUnits = (u) => (u / 1e6).toFixed(3);
const playerView = (p) => ({ mult: p.mult, boostCount: p.boost_count, max: MAX_BOOSTS });

app.get("/health", (_, res) => res.json({ ok: true }));

app.get("/api/me", auth, (req, res) => res.json(playerView(getPlayer(req.playerId))));

app.post("/api/orders", auth, (req, res) => {
  const { pack, network } = req.body || {};
  if (!(pack in PACKS) || !(network in NETWORKS)) return res.status(400).json({ error: "Paquete o red inválidos." });

  const player = getPlayer(req.playerId);
  if (player.boost_count >= MAX_BOOSTS) return res.status(400).json({ error: `Ya tienes el máximo de ${MAX_BOOSTS} boosts.` });

  const now = Date.now();
  const pendingCount = db.prepare(
    "SELECT COUNT(*) c FROM orders WHERE player_id=? AND status='pending' AND expires_at>?"
  ).get(req.playerId, now).c;
  if (pendingCount >= 3) return res.status(429).json({ error: "Tienes demasiadas órdenes pendientes. Espera a que expiren." });

  // Monto único: precio + 0.001..0.099 USDT para identificar el pago sin memo
  const base = Math.round(PACKS[pack] * 1e6);
  const used = new Set(db.prepare(
    "SELECT amount_units FROM orders WHERE status='pending' AND network=? AND created_at>?"
  ).all(network, now - 3 * 3600_000).map(r => r.amount_units));
  let amount = 0;
  for (let i = 0; i < 200; i++) {
    const candidate = base + (1 + Math.floor(Math.random() * 99)) * 1000;
    if (!used.has(candidate)) { amount = candidate; break; }
  }
  if (!amount) return res.status(503).json({ error: "Sistema ocupado, intenta en unos minutos." });

  const id = crypto.randomBytes(6).toString("hex").toUpperCase();
  const expires = now + ORDER_TTL_MIN * 60_000;
  db.prepare(
    "INSERT INTO orders (id, player_id, pack, network, amount_units, created_at, expires_at) VALUES (?,?,?,?,?,?,?)"
  ).run(id, req.playerId, pack, network, amount, now, expires);

  res.json({ orderId: id, amount: fmtUnits(amount), address: NETWORKS[network].address, network, expiresAt: expires });
});

app.get("/api/orders/:id", auth, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=? AND player_id=?").get(req.params.id, req.playerId);
  if (!o) return res.status(404).json({ error: "Orden no encontrada." });
  const status = o.status === "pending" && o.expires_at < Date.now() ? "expired" : o.status;
  res.json({ status, ...playerView(getPlayer(req.playerId)) });
});

// ================= DETECCIÓN DE PAGOS =================
const applyPayment = db.transaction((order, txHash, tsMs) => {
  const player = getPlayer(order.player_id);
  const mult = parseFloat(order.pack);
  if (player.boost_count >= MAX_BOOSTS) {
    db.prepare("UPDATE orders SET status='paid_not_applied', tx_hash=?, paid_at=? WHERE id=?").run(txHash, tsMs, order.id);
    console.warn(`[REEMBOLSO MANUAL] Orden ${order.id} pagada pero el jugador ${order.player_id} ya tiene el máximo. TX: ${txHash}`);
    return;
  }
  db.prepare("UPDATE players SET mult=ROUND(mult+?,2), boost_count=boost_count+1 WHERE id=?").run(mult - 1, order.player_id);
  db.prepare("UPDATE orders SET status='paid', tx_hash=?, paid_at=? WHERE id=?").run(txHash, tsMs, order.id);
  console.log(`[OK] Orden ${order.id} pagada. Boost x${mult} acreditado a ${order.player_id}. TX: ${txHash}`);
});

function handlePayment(network, txHash, amountUnits, tsMs) {
  if (db.prepare("SELECT 1 FROM orders WHERE tx_hash=?").get(txHash)) return; // ya procesado
  const order = db.prepare(
    `SELECT * FROM orders WHERE status='pending' AND network=? AND amount_units=?
     AND created_at<=? AND expires_at>=? ORDER BY created_at DESC LIMIT 1`
  ).get(network, amountUnits, tsMs + 60_000, tsMs);
  if (order) applyPayment(order, txHash, tsMs);
}

async function checkTron() {
  const url = `https://api.trongrid.io/v1/accounts/${TRON_ADDRESS}/transactions/trc20` +
    `?only_to=true&only_confirmed=true&limit=50&contract_address=${USDT_TRC20}`;
  const r = await fetch(url, { headers: TRONGRID_API_KEY ? { "TRON-PRO-API-KEY": TRONGRID_API_KEY } : {} });
  if (!r.ok) throw new Error(`TronGrid ${r.status}`);
  const json = await r.json();
  for (const t of json.data || []) {
    if (t.to !== TRON_ADDRESS || t.token_info?.address !== USDT_TRC20) continue;
    handlePayment("USDT-TRC20", t.transaction_id, Number(t.value), t.block_timestamp);
  }
}

async function checkTon() {
  const url = `https://toncenter.com/api/v3/jetton/transfers?owner_address=${TON_ADDRESS}` +
    `&jetton_master=${USDT_TON_MASTER}&direction=in&limit=50&sort=desc`;
  const r = await fetch(url, { headers: TONCENTER_API_KEY ? { "X-API-Key": TONCENTER_API_KEY } : {} });
  if (!r.ok) throw new Error(`TON Center ${r.status}`);
  const json = await r.json();
  for (const t of json.jetton_transfers || []) {
    if (t.transaction_aborted) continue;
    handlePayment("USDT-TON", t.transaction_hash, Number(t.amount), t.transaction_now * 1000);
  }
}

async function poll() {
  for (const [name, fn] of [["TRON", checkTron], ["TON", checkTon]]) {
    try { await fn(); } catch (e) { console.error(`[${name}] error al consultar:`, e.message); }
  }
}
setInterval(poll, POLL_MS);
poll();

app.listen(PORT, () => console.log(`Servidor listo en puerto ${PORT}`));

const express = require("express");
const crypto = require("crypto");
const http = require("http");
const { Server } = require("socket.io");
const { Pool, types } = require("pg");
types.setTypeParser(20, Number);

const app = express();
const server = http.createServer(app);
const io = new Server(server);
if (!process.env.DATABASE_URL) { console.error("Set DATABASE_URL"); process.exit(1); }
const db = new Pool({ connectionString: process.env.DATABASE_URL });
db.on("error", error => console.error(error.message));

const schema = `
CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY, uid TEXT UNIQUE, name TEXT, role TEXT, pass TEXT, approved BOOLEAN);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, expires BIGINT);
CREATE TABLE IF NOT EXISTS buses(id SERIAL PRIMARY KEY, name TEXT, route TEXT, driver TEXT, capacity INTEGER, seats INTEGER, lat DOUBLE PRECISION, lng DOUBLE PRECISION, seen BIGINT);
CREATE TABLE IF NOT EXISTS routes(id SERIAL PRIMARY KEY, name TEXT, stops TEXT, times TEXT);
CREATE TABLE IF NOT EXISTS profiles(uid TEXT PRIMARY KEY, department TEXT, corridor TEXT);
CREATE TABLE IF NOT EXISTS posts(id SERIAL PRIMARY KEY, kind TEXT, text TEXT, author TEXT, created BIGINT);
ALTER TABLE buses ADD COLUMN IF NOT EXISTS speed INTEGER DEFAULT 0;
ALTER TABLE buses ADD COLUMN IF NOT EXISTS tracker TEXT DEFAULT replace(gen_random_uuid()::text,'-','');
ALTER TABLE routes ADD COLUMN IF NOT EXISTS points TEXT DEFAULT '[]';
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS passes(uid TEXT PRIMARY KEY, code TEXT UNIQUE DEFAULT replace(gen_random_uuid()::text,'-',''));
CREATE TABLE IF NOT EXISTS trips(id SERIAL PRIMARY KEY, bus_id INTEGER, bus TEXT, driver TEXT, started BIGINT, ended BIGINT);
CREATE TABLE IF NOT EXISTS boardings(trip INTEGER, uid TEXT, at BIGINT, PRIMARY KEY(trip, uid));
ALTER TABLE routes ADD COLUMN IF NOT EXISTS path TEXT DEFAULT '[]';
`;

// "?" placeholders become $1, $2 ... for PostgreSQL
const all = async (sql, ...a) => { let n = 0; return (await db.query(sql.replace(/\?/g, () => "$" + ++n), a)).rows; };
const one = async (sql, ...a) => (await all(sql, ...a))[0];
const run = all;
const text = v => String(v ?? "").trim().slice(0, 300);
const fail = (res, code, message) => res.status(code).json({ message });
const changed = () => io.emit("changed");

function hash(password, salt = crypto.randomBytes(16).toString("hex")) {
  return salt + ":" + crypto.scryptSync(password, salt, 32).toString("hex");
}
async function addUser(uid, name, role, password) {
  if (!uid || !name || String(password || "").length < 8) return "ID, name and a password of 8+ characters are required";
  if (await one("SELECT 1 FROM users WHERE uid=?", uid)) return "This ID already exists";
  await run("INSERT INTO users(uid,name,role,pass,approved) VALUES(?,?,?,?,?)", uid, name, role, hash(String(password)), role !== "student");
}

app.set("trust proxy", 1);
app.use("/api/points", express.json({ limit: "900kb" })); // road lines are long
app.use(express.json({ limit: "10kb" }));
app.use(express.static(__dirname + "/public"));

async function startSession(req, res, user) {
  const token = crypto.randomBytes(32).toString("hex");
  await run("INSERT INTO sessions VALUES(?,?,?)", token, user.id, Date.now() + 7 * 864e5);
  res.cookie("sid", token, { httpOnly: true, sameSite: "strict", secure: req.secure, maxAge: 7 * 864e5 });
  res.json({ uid: user.uid, name: user.name, role: user.role });
}
const sid = req => /(?:^|; )sid=([a-f0-9]+)/.exec(req.headers.cookie || "")?.[1] || "";

// Slow down password guessing: 20 tries per 15 minutes per IP
const tries = new Map();
setInterval(() => tries.clear(), 15 * 60e3).unref();
app.use(["/api/login", "/api/register"], (req, res, next) => {
  const n = (tries.get(req.ip) || 0) + 1;
  tries.set(req.ip, n);
  n > 20 ? fail(res, 429, "Too many attempts, try later") : next();
});

app.post("/api/register", async (req, res) => {
  const uid = text(req.body?.uid);
  const error = await addUser(uid, text(req.body?.name), "student", req.body?.password);
  if (error) return fail(res, 400, error);
  changed();
  res.json({ pending: true });
});

app.post("/api/login", async (req, res) => {
  const user = await one("SELECT * FROM users WHERE uid=?", text(req.body?.uid));
  const given = String(req.body?.password || "");
  if (!user || hash(given, user.pass.split(":")[0]) !== user.pass) return fail(res, 401, "Wrong ID or password");
  if (!user.approved) return fail(res, 403, "Waiting for admin approval");
  await startSession(req, res, user);
});

// Background GPS from the Traccar Client phone app. The secret tracker ID names the bus.
app.all(["/api/track", "/api/track/"], express.urlencoded({ extended: false }), async (req, res) => {
  const q = { ...req.query, ...req.body }, c = q.location?.coords;
  const tracker = text(q.device_id || q.id || q.deviceid);
  const lat = Number(c ? c.latitude : q.lat), lng = Number(c ? c.longitude : q.lon);
  const speed = c ? c.speed * 3.6 : Number(q.speed || 0) * 1.852; // m/s or knots to km/h
  const bus = tracker && await one("SELECT id FROM buses WHERE tracker=?", tracker);
  if (!bus) return fail(res, 400, "Unknown tracker ID");
  const raw = q.location?.timestamp || q.timestamp;
  const time = Number(raw) ? Number(raw) * (Number(raw) < 1e12 ? 1000 : 1) : Date.parse(raw) || Date.now();
  // old points saved while the phone had no internet are ignored
  if (Number.isFinite(lat) && Number.isFinite(lng) && Date.now() - time < 5 * 60e3) {
    await run("UPDATE buses SET lat=?,lng=?,speed=?,seen=? WHERE id=?", lat, lng, Math.round(Math.max(0, Math.min(150, speed || 0))), Date.now(), bus.id);
    changed();
  }
  res.json({});
});

// Everything below needs login
app.use("/api", async (req, res, next) => {
  req.user = await one("SELECT u.uid,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?", sid(req), Date.now());
  req.user ? next() : fail(res, 401, "Please log in");
});
const only = role => (req, res, next) => req.user.role === role ? next() : fail(res, 403, "Not allowed");

app.post("/api/logout", async (req, res) => {
  await run("DELETE FROM sessions WHERE token=?", sid(req));
  res.clearCookie("sid").json({});
});

app.post("/api/password", async (req, res) => {
  const old = String(req.body?.old || ""), next = String(req.body?.password || "");
  const user = await one("SELECT * FROM users WHERE uid=?", req.user.uid);
  if (hash(old, user.pass.split(":")[0]) !== user.pass) return fail(res, 400, "Current password is wrong");
  if (next.length < 8) return fail(res, 400, "New password needs 8+ characters");
  await run("UPDATE users SET pass=? WHERE id=?", hash(next), user.id);
  await run("DELETE FROM sessions WHERE user_id=? AND token<>?", user.id, sid(req));
  res.json({});
});

const tripSql = "SELECT t.*, (SELECT COUNT(*) FROM boardings b WHERE b.trip=t.id) AS boarded FROM trips t ";

app.post("/api/trip", only("driver"), async (req, res) => {
  const bus = await one("SELECT * FROM buses WHERE driver=?", req.user.uid);
  if (!bus) return fail(res, 404, "No bus assigned to you");
  const open = await one("SELECT id FROM trips WHERE driver=? AND ended IS NULL", req.user.uid);
  if (open) await run("UPDATE trips SET ended=? WHERE id=?", Date.now(), open.id);
  else await run("INSERT INTO trips(bus_id,bus,driver,started) VALUES(?,?,?,?)", bus.id, bus.name, req.user.uid, Date.now());
  await run("UPDATE buses SET seats=capacity WHERE id=?", bus.id);
  changed(); res.json({});
});

// Driver scans a student's QR pass
app.post("/api/board", only("driver"), async (req, res) => {
  const trip = await one("SELECT * FROM trips WHERE driver=? AND ended IS NULL", req.user.uid);
  if (!trip) return fail(res, 400, "Start a trip first");
  const student = await one("SELECT u.uid,u.name FROM passes p JOIN users u ON u.uid=p.uid WHERE p.code=? AND u.approved AND u.role='student'", text(req.body?.code));
  if (!student) return fail(res, 400, "Invalid pass");
  const added = await one("INSERT INTO boardings VALUES(?,?,?) ON CONFLICT DO NOTHING RETURNING uid", trip.id, student.uid, Date.now());
  if (!added) return fail(res, 400, student.name + " is already on this trip");
  await run("UPDATE buses SET seats=GREATEST(seats-1,0) WHERE id=?", trip.bus_id);
  changed(); res.json({ name: student.name, uid: student.uid });
});

app.put("/api/helpline", only("admin"), async (req, res) => {
  const phone = text(req.body?.phone);
  if (!/^[0-9+ -]{5,20}$/.test(phone)) return fail(res, 400, "Enter a valid phone number");
  await run("INSERT INTO settings VALUES('helpline',?) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", phone);
  changed(); res.json({});
});

app.get("/api/data", async (req, res) => {
  const { uid, role } = req.user;
  if (role === "student") await run("INSERT INTO passes(uid) VALUES(?) ON CONFLICT DO NOTHING", uid);
  res.json({
    user: req.user,
    helpline: (await one("SELECT value FROM settings WHERE key='helpline'"))?.value || "+880 9612-444888",
    code: role === "student" ? (await one("SELECT code FROM passes WHERE uid=?", uid)).code : null,
    trips: role === "admin" ? await all(tripSql + "ORDER BY id DESC LIMIT 100")
      : role === "driver" ? await all(tripSql + "WHERE driver=? ORDER BY id DESC LIMIT 5", uid) : [],
    pending: req.user.role === "admin" ? await all("SELECT id,uid,name FROM users WHERE NOT approved ORDER BY id") : [],
    users: req.user.role === "admin" ? await all("SELECT id,uid,name,role FROM users WHERE approved AND role<>'admin' ORDER BY role,name") : [],
    profile: await one("SELECT * FROM profiles WHERE uid=?", req.user.uid) || {},
    buses: (await all("SELECT * FROM buses ORDER BY id")).map(b => req.user.role === "admin" ? b : { ...b, tracker: undefined }),
    routes: await all("SELECT * FROM routes"),
    // feedback and alerts are private to admin
    posts: await all("SELECT * FROM posts WHERE kind IN ('lost','notice','urgent') OR ?='admin' ORDER BY id DESC LIMIT 50", req.user.role)
      .then(rows => rows.map(p => req.user.role === "admin" ? p : { ...p, author: p.author.replace(/ \([^()]*\)$/, "") }))
  });
});

app.post("/api/profile", async (req, res) => {
  const b = req.body || {};
  await run("INSERT INTO profiles VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET department=EXCLUDED.department, corridor=EXCLUDED.corridor", req.user.uid, text(b.department), text(b.corridor));
  res.json({});
});

app.post("/api/posts", async (req, res) => {
  const kind = text(req.body?.kind);
  let body = text(req.body?.text);
  if (!["lost", "feedback", "alert", "notice", "urgent"].includes(kind) || !body) return fail(res, 400, "Write something first");
  if (kind === "alert" && req.user.role !== "driver") return fail(res, 403, "Not allowed");
  if (["notice", "urgent"].includes(kind) && req.user.role !== "admin") return fail(res, 403, "Not allowed");
  const stars = Number(req.body?.rating);
  const safety = Number(req.body?.safety);
  const star = n => n >= 1 && n <= 5 ? "★".repeat(Math.floor(n)) : "-";
  if (kind === "feedback" && (stars || safety)) body = `Time ${star(stars)} | Safety ${star(safety)} | ${body}`;
  await run("INSERT INTO posts(kind,text,author,created) VALUES(?,?,?,?)", kind, body, req.user.name + " (" + req.user.uid + ")", Date.now());
  changed(); res.json({});
});

app.post("/api/driver", only("driver"), async (req, res) => {
  const bus = await one("SELECT * FROM buses WHERE driver=?", req.user.uid);
  if (!bus) return fail(res, 404, "No bus assigned to you");
  const { lat, lng, seats, stop, speed } = req.body || {};
  if (Number.isFinite(lat) && Number.isFinite(lng)) await run("UPDATE buses SET lat=?,lng=?,seen=? WHERE id=?", lat, lng, Date.now(), bus.id);
  if (Number.isFinite(speed)) await run("UPDATE buses SET speed=? WHERE id=?", Math.round(Math.max(0, Math.min(150, speed))), bus.id);
  if (Number.isInteger(seats)) await run("UPDATE buses SET seats=? WHERE id=?", Math.max(0, Math.min(bus.capacity, seats)), bus.id);
  if (stop) await run("UPDATE buses SET seen=NULL WHERE id=?", bus.id);
  changed(); res.json({});
});

app.post("/api/admin/:type", only("admin"), async (req, res) => {
  const b = req.body || {}, type = req.params.type;
  if (type === "driver") {
    const error = await addUser(text(b.uid), text(b.name), "driver", b.password);
    if (error) return fail(res, 400, error);
  } else if (type === "bus") {
    const cap = Number(b.capacity);
    if (!text(b.name) || !Number.isInteger(cap) || cap < 1) return fail(res, 400, "Bus name and capacity are required");
    await run("INSERT INTO buses(name,route,driver,capacity,seats) VALUES(?,?,?,?,?)", text(b.name), text(b.route), text(b.driver), cap, cap);
  } else if (type === "route") {
    if (!text(b.name)) return fail(res, 400, "Route name is required");
    await run("INSERT INTO routes(name,stops,times) VALUES(?,?,?)", text(b.name), text(b.stops), text(b.times));
  } else return fail(res, 404, "Unknown type");
  changed(); res.json({});
});

app.post("/api/approve/:id", only("admin"), async (req, res) => {
  await run("UPDATE users SET approved=TRUE WHERE id=?", Number(req.params.id));
  changed(); res.json({});
});

// Edit a bus, route, driver or student
app.put("/api/admin/:type/:id", only("admin"), async (req, res) => {
  const b = req.body || {}, type = req.params.type, id = Number(req.params.id);
  if (type === "bus") {
    const cap = Number(b.capacity);
    if (!text(b.name) || !Number.isInteger(cap) || cap < 1) return fail(res, 400, "Bus name and capacity are required");
    await run("UPDATE buses SET name=?,route=?,driver=?,capacity=?,seats=LEAST(seats,?) WHERE id=?", text(b.name), text(b.route), text(b.driver), cap, cap, id);
  } else if (type === "route") {
    if (!text(b.name)) return fail(res, 400, "Route name is required");
    const old = await one("SELECT name FROM routes WHERE id=?", id);
    if (old) await run("UPDATE buses SET route=? WHERE route=?", text(b.name), old.name);
    await run("UPDATE routes SET name=?,stops=?,times=? WHERE id=?", text(b.name), text(b.stops), text(b.times), id);
  } else if (type === "user") {
    const password = String(b.password || "");
    if (!text(b.name) || (password && password.length < 8)) return fail(res, 400, "Name is required, new password needs 8+ characters");
    await run("UPDATE users SET name=? WHERE id=? AND role<>'admin'", text(b.name), id);
    if (password) {
      await run("UPDATE users SET pass=? WHERE id=? AND role<>'admin'", hash(password), id);
      await run("DELETE FROM sessions WHERE user_id=?", id);
    }
  } else return fail(res, 404, "Unknown type");
  changed(); res.json({});
});

// Road line through the stops, from an OSRM routing server ([] if it fails)
async function roadPath(points) {
  if (points.length < 2) return [];
  const base = process.env.ROUTER_URL || "https://router.project-osrm.org";
  const coords = points.map(p => `${p.lng},${p.lat}`).join(";");
  try {
    const res = await fetch(`${base}/route/v1/driving/${coords}?overview=full&geometries=geojson`, { headers: { "User-Agent": "DaffoRide" }, signal: AbortSignal.timeout(8000) });
    const data = await res.json();
    return data.routes[0].geometry.coordinates.map(([lng, lat]) => [lat, lng]);
  } catch { return []; }
}

// Stops placed on the map, in order: [{ name, lat, lng }]
app.put("/api/points/:id", only("admin"), async (req, res) => {
  const list = req.body?.points;
  const ok = Array.isArray(list) && list.length <= 500 && list.every(p => p && Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (!ok) return fail(res, 400, "Invalid stops");
  const points = list.map(p => ({ name: text(p.name).slice(0, 60), lat: p.lat, lng: p.lng }));
  // use the road line the browser found, otherwise try from the server
  const sent = req.body.path;
  const valid = Array.isArray(sent) && sent.length > 1 && sent.length <= 30000 && sent.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite));
  const path = valid ? sent : await roadPath(points);
  await run("UPDATE routes SET points=?,stops=?,path=? WHERE id=?", JSON.stringify(points), points.map(p => p.name).filter(Boolean).join(", "), JSON.stringify(path), Number(req.params.id));
  changed(); res.json({ road: path.length > 0 });
});

app.delete("/api/admin/:type/:id", only("admin"), async (req, res) => {
  const table = { bus: "buses", route: "routes", post: "posts", student: "users", user: "users" }[req.params.type];
  if (!table) return fail(res, 404, "Unknown type");
  if (req.params.type === "user") {
    const user = await one("SELECT uid FROM users WHERE id=? AND role<>'admin'", Number(req.params.id));
    if (user) {
      await run("UPDATE buses SET driver='', seen=NULL WHERE driver=?", user.uid);
      await run("DELETE FROM profiles WHERE uid=?", user.uid);
      await run("DELETE FROM users WHERE id=?", Number(req.params.id));
    }
    changed(); return res.json({});
  }
  await run(`DELETE FROM ${table} WHERE id=?${table === "users" ? " AND NOT approved" : ""}`, Number(req.params.id));
  changed(); res.json({});
});

async function start() {
  await db.query(schema);
  // First admin comes from environment variables
  if (!(await one("SELECT 1 FROM users WHERE role='admin'"))) {
    const error = await addUser("admin", "Admin", "admin", process.env.ADMIN_PASSWORD);
    if (error) throw new Error("Set ADMIN_PASSWORD (8+ characters)");
  }
  server.listen(process.env.PORT || 3000, () => console.log("DaffoRide running"));
}
start().catch(error => { console.error(error.message); process.exit(1); });

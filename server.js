const express = require("express");
const crypto = require("crypto");
const http = require("http");
const { Server } = require("socket.io");
const { DatabaseSync } = require("node:sqlite");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const db = new DatabaseSync(process.env.DB_FILE || "dafforide.db");

db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, uid TEXT UNIQUE, name TEXT, role TEXT, pass TEXT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user INTEGER, expires INTEGER);
CREATE TABLE IF NOT EXISTS buses(id INTEGER PRIMARY KEY, name TEXT, route TEXT, driver TEXT, capacity INTEGER, seats INTEGER, lat REAL, lng REAL, seen INTEGER);
CREATE TABLE IF NOT EXISTS routes(id INTEGER PRIMARY KEY, name TEXT, stops TEXT, times TEXT);
CREATE TABLE IF NOT EXISTS profiles(uid TEXT PRIMARY KEY, department TEXT, blood TEXT, corridor TEXT);
CREATE TABLE IF NOT EXISTS posts(id INTEGER PRIMARY KEY, kind TEXT, text TEXT, author TEXT, created INTEGER);
`);

const one = (sql, ...a) => db.prepare(sql).get(...a);
const all = (sql, ...a) => db.prepare(sql).all(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const text = v => String(v ?? "").trim().slice(0, 300);
const fail = (res, code, message) => res.status(code).json({ message });
const changed = () => io.emit("changed");

function hash(password, salt = crypto.randomBytes(16).toString("hex")) {
  return salt + ":" + crypto.scryptSync(password, salt, 32).toString("hex");
}
function addUser(uid, name, role, password) {
  if (!uid || !name || String(password || "").length < 8) return "ID, name and a password of 8+ characters are required";
  if (one("SELECT 1 FROM users WHERE uid=?", uid)) return "This ID already exists";
  run("INSERT INTO users(uid,name,role,pass) VALUES(?,?,?,?)", uid, name, role, hash(String(password)));
}

// First admin comes from environment variables
if (!one("SELECT 1 FROM users WHERE role='admin'")) {
  const error = addUser("admin", "Admin", "admin", process.env.ADMIN_PASSWORD);
  if (error) { console.error("Set ADMIN_PASSWORD (8+ characters)"); process.exit(1); }
}

app.set("trust proxy", 1);
app.use(express.json({ limit: "10kb" }));
app.use(express.static(__dirname + "/public"));

function startSession(req, res, user) {
  const token = crypto.randomBytes(32).toString("hex");
  run("INSERT INTO sessions VALUES(?,?,?)", token, user.id, Date.now() + 7 * 864e5);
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

app.post("/api/register", (req, res) => {
  const uid = text(req.body?.uid);
  const error = addUser(uid, text(req.body?.name), "student", req.body?.password);
  if (error) return fail(res, 400, error);
  startSession(req, res, one("SELECT * FROM users WHERE uid=?", uid));
});

app.post("/api/login", (req, res) => {
  const user = one("SELECT * FROM users WHERE uid=?", text(req.body?.uid));
  const given = String(req.body?.password || "");
  if (!user || hash(given, user.pass.split(":")[0]) !== user.pass) return fail(res, 401, "Wrong ID or password");
  startSession(req, res, user);
});

// Everything below needs login
app.use("/api", (req, res, next) => {
  req.user = one("SELECT u.uid,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user WHERE s.token=? AND s.expires>?", sid(req), Date.now());
  req.user ? next() : fail(res, 401, "Please log in");
});
const only = role => (req, res, next) => req.user.role === role ? next() : fail(res, 403, "Not allowed");

app.post("/api/logout", (req, res) => {
  run("DELETE FROM sessions WHERE token=?", sid(req));
  res.clearCookie("sid").json({});
});

app.get("/api/data", (req, res) => {
  res.json({
    user: req.user,
    profile: one("SELECT * FROM profiles WHERE uid=?", req.user.uid) || {},
    buses: all("SELECT * FROM buses"),
    routes: all("SELECT * FROM routes"),
    // feedback and alerts are private to admin
    posts: all("SELECT * FROM posts WHERE kind IN ('lost','notice') OR ?='admin' ORDER BY id DESC LIMIT 50", req.user.role)
  });
});

app.post("/api/profile", (req, res) => {
  const b = req.body || {};
  run("INSERT OR REPLACE INTO profiles VALUES(?,?,?,?)", req.user.uid, text(b.department), text(b.blood), text(b.corridor));
  res.json({});
});

app.post("/api/posts", (req, res) => {
  const kind = text(req.body?.kind);
  let body = text(req.body?.text);
  if (!["lost", "feedback", "alert", "notice"].includes(kind) || !body) return fail(res, 400, "Write something first");
  if (kind === "alert" && req.user.role !== "driver") return fail(res, 403, "Not allowed");
  if (kind === "notice" && req.user.role !== "admin") return fail(res, 403, "Not allowed");
  const stars = Number(req.body?.rating);
  if (kind === "feedback" && stars >= 1 && stars <= 5) body = "★".repeat(Math.floor(stars)) + " " + body;
  run("INSERT INTO posts(kind,text,author,created) VALUES(?,?,?,?)", kind, body, req.user.name + " (" + req.user.uid + ")", Date.now());
  changed(); res.json({});
});

app.post("/api/driver", only("driver"), (req, res) => {
  const bus = one("SELECT * FROM buses WHERE driver=?", req.user.uid);
  if (!bus) return fail(res, 404, "No bus assigned to you");
  const { lat, lng, seats, stop } = req.body || {};
  if (Number.isFinite(lat) && Number.isFinite(lng)) run("UPDATE buses SET lat=?,lng=?,seen=? WHERE id=?", lat, lng, Date.now(), bus.id);
  if (Number.isInteger(seats)) run("UPDATE buses SET seats=? WHERE id=?", Math.max(0, Math.min(bus.capacity, seats)), bus.id);
  if (stop) run("UPDATE buses SET seen=NULL WHERE id=?", bus.id);
  changed(); res.json({});
});

app.post("/api/admin/:type", only("admin"), (req, res) => {
  const b = req.body || {}, type = req.params.type;
  if (type === "driver") {
    const error = addUser(text(b.uid), text(b.name), "driver", b.password);
    if (error) return fail(res, 400, error);
  } else if (type === "bus") {
    const cap = Number(b.capacity);
    if (!text(b.name) || !Number.isInteger(cap) || cap < 1) return fail(res, 400, "Bus name and capacity are required");
    run("INSERT INTO buses(name,route,driver,capacity,seats) VALUES(?,?,?,?,?)", text(b.name), text(b.route), text(b.driver), cap, cap);
  } else if (type === "route") {
    if (!text(b.name)) return fail(res, 400, "Route name is required");
    run("INSERT INTO routes(name,stops,times) VALUES(?,?,?)", text(b.name), text(b.stops), text(b.times));
  } else return fail(res, 404, "Unknown type");
  changed(); res.json({});
});

app.delete("/api/admin/:type/:id", only("admin"), (req, res) => {
  const table = { bus: "buses", route: "routes", post: "posts" }[req.params.type];
  if (!table) return fail(res, 404, "Unknown type");
  run(`DELETE FROM ${table} WHERE id=?`, Number(req.params.id));
  changed(); res.json({});
});

server.listen(process.env.PORT || 3000, () => console.log("DaffoRide running"));

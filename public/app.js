const $ = id => document.getElementById(id);
const pins = {};
let map, markers, user, data, watch;

async function api(path, body, method = body ? "POST" : "GET") {
  const res = await fetch("/api/" + path, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => { throw new Error("Server is waking up. Try again in a minute."); });
  if (!res.ok) {
    if (res.status === 401 && path !== "login") show(false);
    throw new Error(data.message);
  }
  return data;
}
const say = m => { $("msg").textContent = m; };
function show(loggedIn) {
  $("auth").hidden = loggedIn;
  $("app").hidden = $("logout").hidden = !loggedIn;
  if (!loggedIn) $("manage").hidden = $("bell").hidden = $("alertBox").hidden = true;
}

const fields = {
  bus: { name: "Bus name", route: "Route name", driver: "Driver ID", capacity: "Capacity" },
  route: { name: "Route name", stops: "Stops", times: "Times" },
  user: { name: "Name", password: "New password (leave empty to keep)" }
};
async function editItem(type, item) {
  const body = await ask("Edit " + (type === "user" ? "account" : type), Object.entries(fields[type]).map(([key, label]) => ({ key, label, value: item[key] ?? "" })), "Save");
  if (!body) return;
  api(`admin/${type}/${item.id}`, body, "PUT").then(() => say("Saved")).catch(e => say(e.message));
}

// textContent only, so user input can never run as code
function list(id, items, label, type) {
  $(id).replaceChildren(...items.map(item => {
    const li = document.createElement("li");
    li.textContent = label(item);
    if (id === "records" || id === "pending") {
      const del = document.createElement("button");
      del.textContent = "Delete";
      del.className = "alt";
      del.onclick = async () => await ask("Delete this item?", [], "Delete") && api(`admin/${type}/${item.id}`, null, "DELETE").catch(e => say(e.message));
      li.append(del);
      if (fields[type]) {
        const change = document.createElement("button");
        change.textContent = "Edit";
        change.className = "alt";
        change.onclick = () => editItem(type, item);
        li.append(change);
      }
    }
    return li;
  }));
  if (!items.length) $(id).textContent = "Nothing yet";
}

const live = b => b.seen && Date.now() - b.seen < 3 * 60000;

async function load() {
  const d = await api("data");
  user = d.user;
  show(true);
  $("who").textContent = `${user.name} · ${user.role}`;
  $("driver").hidden = user.role !== "driver";
  data = d;
  showBuses();
  showNotices();
  showPass();
  showExtras();
  showAlerts();
  showRecords();
  showView();
  list("pending", d.pending, s => `${s.name} (${s.uid})`, "student");
  d.pending.forEach((s, i) => {
    const ok = document.createElement("button");
    ok.textContent = "Approve";
    ok.onclick = () => api("approve/" + s.id, {}).catch(e => say(e.message));
    $("pending").children[i].append(ok);
  });
  list("routes", d.routes, r => `${r.name}: ${r.stops} | ${r.times}`, "route");
  list("posts", d.posts.filter(p => p.kind === "lost" || p.kind === "feedback"), p => `[${p.kind}] ${p.text} — ${p.author}`, "post");

  if (!window.L) return;
  if (!map) {
    map = L.map("map").setView([23.8759, 90.3202], 11);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { attribution: "© OpenStreetMap contributors" }).addTo(map);
    markers = L.layerGroup().addTo(map);
  }
  map.invalidateSize();
  for (const id in pins) {
    if (!d.buses.some(b => b.id == id && live(b))) { pins[id].remove(); delete pins[id]; }
  }
  lines.clearLayers().addTo(map);
  d.routes.forEach(r => {
    const points = stopsOf(r);
    const road = JSON.parse(r.path || "[]");
    L.polyline(road.length ? road : points, { weight: 5, opacity: 0.7 }).addTo(lines);
    points.filter(p => p.name).forEach(p => {
      const label = document.createElement("span");
      label.textContent = `${p.name} (${r.name})`;
      L.circleMarker(p, { radius: 6, fillOpacity: 1, fillColor: myStop() === `${r.id}:${p.name}` ? "#ffc107" : "#fff" })
        .bindTooltip(label).addTo(lines)
        .on("click", () => { localStorage.setItem("myStop", `${r.id}:${p.name}`); say(`Your stop: ${p.name}`); refresh(); });
    });
  });
  d.buses.filter(live).forEach(b => {
    const label = document.createElement("span");
    label.textContent = `${b.name} · ${b.speed || 0} km/h · ${b.seats} seats`;
    if (pins[b.id]) {
      pins[b.id].setLatLng([b.lat, b.lng]).setTooltipContent(label);
    } else {
      const icon = L.divIcon({ html: "🚌", className: "bus-icon", iconSize: [36, 36] });
      pins[b.id] = L.marker([b.lat, b.lng], { icon }).bindTooltip(label, { permanent: true, direction: "top", offset: [0, -16] }).addTo(markers);
    }
  });
}

function showRecords() {
  const type = $("what").value;
  const items = { bus: data.buses, route: data.routes, driver: data.users.filter(u => u.role === "driver"), student: data.users.filter(u => u.role === "student"), post: data.posts }[type];
  const label = {
    bus: b => `${b.name} · ${b.route || "no route"} · driver: ${b.driver || "none"} · tracker ID: ${b.tracker}`,
    route: r => `${r.name}: ${r.stops}`,
    driver: u => `${u.name} (${u.uid})`,
    student: u => `${u.name} (${u.uid})`,
    post: p => `[${p.kind}] ${p.text}`
  }[type];
  list("records", items, label, type === "driver" || type === "student" ? "user" : type);
}
$("what").onchange = () => data && showRecords();

// Admin sees either the portal or the manage page
let page = ""; // "" is the portal, "admin" is the Manage page
function showRequests() {
  const count = user.role === "admin" ? data.pending.length : 0;
  $("manage").textContent = page === "admin" ? "Back" : count ? `Manage (${count})` : "Manage";
}

// Route stops: students pick one on the map, admin places them
const lines = window.L && L.layerGroup();
const myStop = () => localStorage.getItem("myStop");
const stopsOf = r => JSON.parse(r.points || "[]");
let editor, draftLayer, draft = [];

function drawDraft() {
  draftLayer.clearLayers();
  L.polyline(draft).addTo(draftLayer);
  let number = 0;
  draft.forEach(p => {
    if (!p.name) return L.circleMarker(p, { radius: 3, interactive: false }).addTo(draftLayer);
    const label = document.createElement("span");
    label.textContent = `${++number}. ${p.name}`;
    L.circleMarker(p, { radius: 6 }).bindTooltip(label, { permanent: true }).addTo(draftLayer);
  });
}
function pickRoute() {
  const route = data.routes.find(r => String(r.id) === $("editRoute").value);
  draft = route ? stopsOf(route) : [];
  $("byHand").checked = draft.some(p => !p.name);
  drawDraft();
  if (draft.length) editor.fitBounds(draft.map(p => [p.lat, p.lng]), { maxZoom: 15 });
}
async function roadLine(points) {
  const coords = points.map(p => `${p.lng},${p.lat}`).join(";");
  for (const base of ["https://router.project-osrm.org/route/v1/driving/", "https://routing.openstreetmap.de/routed-car/route/v1/driving/"]) {
    try {
      const res = await fetch(`${base}${coords}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(10000) });
      const found = await res.json();
      return found.routes[0].geometry.coordinates.map(([lng, lat]) => [+lat.toFixed(5), +lng.toFixed(5)]);
    } catch {} // try the next server
  }
  return [];
}
function showEditor() {
  if (!window.L) return;
  if (!editor) {
    editor = L.map("editor", { boxZoom: false }).setView([23.8759, 90.3202], 12);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { attribution: "© OpenStreetMap contributors" }).addTo(editor);
    draftLayer = L.layerGroup().addTo(editor);
    editor.on("click", async e => {
      if (!$("editRoute").value) return say("Add a route first");
      // by hand: a click adds a road bend, Shift+click adds a named stop
      const bend = $("byHand").checked && !e.originalEvent.shiftKey;
      const name = bend ? "" : (await ask("Add a bus stop", [{ key: "name", label: "Stop name", value: "" }], "Add"))?.name ?? null;
      if (name === null || (!bend && !name.trim())) return;
      draft.push({ name: name.trim(), lat: e.latlng.lat, lng: e.latlng.lng });
      drawDraft();
    });
  }
  editor.invalidateSize();
  // keep unsaved stops when the page refreshes its data
  const chosen = $("editRoute").value;
  $("editRoute").replaceChildren(...data.routes.map(r => new Option(r.name, r.id)));
  if (data.routes.some(r => String(r.id) === chosen)) $("editRoute").value = chosen;
  else pickRoute();
}
$("editRoute").onchange = pickRoute;
$("undoStop").onclick = () => { draft.pop(); drawDraft(); };
$("clearStops").onclick = async () => { if (await ask("Remove all points of this route?", [], "Remove")) { draft = []; drawDraft(); } };
$("saveStops").onclick = () => {
  if (!$("editRoute").value) return say("Add a route first");
  if (draft.filter(p => p.name).length < 2) return say("Add at least 2 named stops");
  const hand = $("byHand").checked || draft.some(p => !p.name);
  say(hand ? "Saving..." : "Finding the road...");
  const id = $("editRoute").value;
  (hand ? Promise.resolve(draft.map(p => [p.lat, p.lng])) : roadLine(draft)).then(path => api("points/" + id, { points: draft, path }, "PUT")).then(r => say(r.road ? "✅ Saved with road line" : "⚠️ Stops saved, but the road line could not load")).catch(e => say(e.message));
};

// Map search: our buses and stops first, then places from OpenStreetMap
let found = null;
async function searchMap(target, q, own) {
  if (!target || !q) return;
  const match = own.find(x => x.name.toLowerCase().includes(q.toLowerCase()));
  const pin = (point, label) => {
    say("");
    found?.remove();
    const text = document.createElement("span");
    text.textContent = label.slice(0, 60);
    found = L.circleMarker(point, { radius: 11, color: "#c1121f", interactive: false }).bindTooltip(text, { permanent: true }).addTo(target);
    target.setView(point, 16);
  };
  const results = $(target === map ? "mapResults" : "editorResults");
  results.replaceChildren();
  if (match) return pin([match.lat, match.lng], match.name);
  say("Searching...");
  let places;
  try {
    // Photon tolerates small spelling mistakes; results near Dhaka come first
    const res = await fetch("https://photon.komoot.io/api/?limit=5&lat=23.8759&lon=90.3202&q=" + encodeURIComponent(q));
    places = (await res.json()).features.map(f => ({
      lat: f.geometry.coordinates[1],
      lon: f.geometry.coordinates[0],
      display_name: [...new Set(["name", "street", "district", "city", "country"].map(k => f.properties[k]).filter(Boolean))].join(", ")
    }));
  } catch { return say("Search is not working now. Try again."); }
  if (!places.length) return say("Nothing found. Try another spelling.");
  say("");
  const choose = place => { results.replaceChildren(); pin([Number(place.lat), Number(place.lon)], place.display_name); };
  results.replaceChildren(...places.map(place => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "alt";
    button.textContent = place.display_name;
    button.onclick = () => choose(place);
    return button;
  }));
}
$("mapSearch").onsubmit = e => {
  e.preventDefault();
  searchMap(map, e.target.q.value.trim(), [...data.buses.filter(live), ...data.routes.flatMap(stopsOf).filter(p => p.name)]);
};
// Suggestions while typing, after a short pause
for (const [form, target] of [["mapSearch", () => map], ["editorSearch", () => editor]]) {
  let timer;
  $(form).q.oninput = e => {
    clearTimeout(timer);
    const q = e.target.value.trim();
    if (q.length >= 3) timer = setTimeout(() => searchMap(target(), q, []), 600);
  };
  $(form).addEventListener("submit", () => clearTimeout(timer));
}
$("editorSearch").onsubmit = e => {
  e.preventDefault();
  searchMap(editor, e.target.q.value.trim(), []);
};

function showView() {
  if (user.role !== "admin") page = "";
  $("manage").hidden = user.role !== "admin";
  showRequests();
  document.querySelectorAll("#app > :not(#admin):not(#driver):not(#pass)").forEach(el => { el.hidden = !!page; });
  $("admin").hidden = page !== "admin";
  if (page === "admin") showEditor();
  $("headline").hidden = !!page || !!$("headline").dataset.empty;
  if (!page) map?.invalidateSize();
}
const openPage = name => { page = page === name ? "" : name; say(""); showView(); };
$("manage").onclick = () => openPage("admin");

let me = null;
const favourite = () => localStorage.getItem("myBus");
$("near").onclick = () => {
  if (!navigator.geolocation) return say("This browser has no location support");
  navigator.geolocation.getCurrentPosition(p => {
    me = [p.coords.latitude, p.coords.longitude];
    say("");
    showBuses();
  }, err => say(err.code === 1 ? locationHelp() : "Location not found. Turn on GPS and try again."), { timeout: 20000 });
};
// Rough guess: road is about 1.3 times the straight line, traffic speed at least 15 km/h
function distanceText(b) {
  if (!me || !window.L) return "";
  const km = L.latLng(me).distanceTo([b.lat, b.lng]) * 1.3 / 1000;
  return `📍 about ${km.toFixed(1)} km · ~${Math.ceil(km / Math.max(15, b.speed || 0) * 60)} min`;
}

function locationHelp() {
  if (/FBAN|FBAV|Instagram|Messenger|; wv\)/.test(navigator.userAgent)) return "Open this link in Chrome or Safari, not inside another app.";
  return /iPhone|iPad/.test(navigator.userAgent)
    ? "Location blocked. Settings > Privacy & Security > Location Services > Safari Websites > While Using, then reload."
    : "Location blocked. Tap the icon beside the address > Permissions > Location > Allow, turn on phone Location, then reload.";
}

function showBuses() {
  const q = $("search").value.toLowerCase();
  const found = data.buses.filter(b => {
    const stops = data.routes.find(r => r.name === b.route)?.stops || "";
    return `${b.name} ${b.route} ${stops}`.toLowerCase().includes(q) && (!$("free").checked || b.seats > 0);
  }).sort((a, b) => (String(b.id) === favourite()) - (String(a.id) === favourite()));
  list("buses", found, b => `${b.name} · ${b.route || "no route"} · ${b.seats}/${b.capacity} seats free · ${b.seats === 0 ? "Full" : b.seats <= b.capacity / 4 ? "Crowded" : "Available"} · ${live(b) ? `🟢 ${b.speed || 0} km/h` : "offline"}`, "bus");
  found.forEach((b, i) => {
    if (!live(b)) return;
    const track = document.createElement("button");
    track.textContent = "Track";
    track.onclick = () => { map?.setView([b.lat, b.lng], 16); $("map").scrollIntoView({ behavior: "smooth" }); };
    $("buses").children[i].append(track);
  });
  found.forEach((b, i) => {
    const row = $("buses").children[i];
    const star = document.createElement("button");
    const mine = String(b.id) === favourite();
    star.textContent = mine ? "⭐ My bus" : "☆";
    star.className = "alt";
    star.onclick = () => { localStorage.setItem("myBus", mine ? "" : b.id); showBuses(); };
    row.append(star);
    if (live(b) && me) {
      const info = document.createElement("small");
      info.textContent = distanceText(b);
      row.append(info);
    }
  });
  found.forEach((b, i) => {
    const route = data.routes.find(r => r.name === b.route);
    if (!route || !live(b) || !window.L) return;
    const points = stopsOf(route);
    const mine = points.findIndex(p => `${route.id}:${p.name}` === myStop());
    if (mine < 0) return;
    const gap = (a, c) => L.latLng(a).distanceTo(c);
    let near = 0;
    points.forEach((p, n) => { if (gap(b, p) < gap(b, points[near])) near = n; });
    // along the stops from the bus to your stop
    let metres = gap(b, points[near]);
    for (let n = Math.min(near, mine); n < Math.max(near, mine); n++) metres += gap(points[n], points[n + 1]);
    const km = metres * 1.2 / 1000;
    const info = document.createElement("small");
    info.textContent = `🚏 ${points[mine].name}: bus is near ${points.filter(p => p.name).sort((a, c) => gap(b, a) - gap(b, c))[0].name}, about ${km.toFixed(1)} km · ~${Math.ceil(km / Math.max(15, b.speed || 0) * 60)} min`;
    $("buses").children[i].append(info);
  });
  // Admin sees each bus driver's latest alert on that bus, for 12 hours
  if (user.role === "admin") found.forEach((b, i) => {
    const alert = b.driver && data.posts.find(p => p.kind === "alert" && p.author.endsWith(`(${b.driver})`) && Date.now() - p.created < 12 * 3600e3);
    if (!alert) return;
    const line = document.createElement("strong");
    line.className = "alert";
    line.textContent = `⚠️ ${alert.text} · ${new Date(alert.created).toLocaleTimeString()}`;
    $("buses").children[i].append(line);
  });
}
$("search").oninput = $("free").onchange = () => data && showBuses();

function showNotices() {
  showHeadline();
  const news = data.posts.filter(p => p.kind === "notice");
  list("news", news, p => `${p.kind === "urgent" ? "🚨 " : ""}${p.text} (${new Date(p.created).toLocaleString()})`, "post");
  $("noticeForm").hidden = user.role !== "admin";
}

// Driver alerts for admin: a count on the bell, and a box on the right
// Admin's bell counts driver alerts; everyone else's bell counts admin notices
let newestAlert = null, bellUser = "";
function showAlerts() {
  const admin = user.role === "admin";
  const key = "seen:" + user.uid;
  if (bellUser !== user.uid) { bellUser = user.uid; newestAlert = null; }
  $("bell").hidden = false;
  $("alertTitle").textContent = admin ? "Alerts" : "Notices";
  const alerts = data.posts.filter(p => (admin ? p.kind === "alert" : p.kind === "notice"));
  list("alerts", alerts.slice(0, 5), p => `${admin ? `⚠️ ${p.text} · ${p.author}` : `${p.kind === "urgent" ? "🚨" : "📢"} ${p.text}`} · ${new Date(p.created).toLocaleString()}`, "post");
  const top = alerts[0]?.id || 0;
  if (!$("alertBox").hidden) localStorage.setItem(key, top);
  const unread = alerts.filter(p => p.id > Number(localStorage.getItem(key) || 0)).length;
  $("bell").textContent = unread ? `🔔 ${unread}` : "🔔";
  if (newestAlert !== null && top > newestAlert) notify(alerts[0]);
  newestAlert = Math.max(top, newestAlert || 0);
}
async function notify(alert) {
  const title = user.role === "admin" ? "DaffoRide driver alert" : alert.kind === "urgent" ? "DaffoRide ALERT" : "DaffoRide notice";
  if (window.Notification?.permission !== "granted") return;
  const worker = await navigator.serviceWorker?.getRegistration();
  worker?.showNotification(title, { body: alert.text });
}
$("bell").onclick = async () => {
  $("alertBox").hidden = !$("alertBox").hidden;
  showAlerts();
  if (window.Notification?.permission === "default") {
    await navigator.serviceWorker?.register("sw.js");
    await Notification.requestPermission();
  }
};
if (window.Notification?.permission === "granted") navigator.serviceWorker?.register("sw.js");

// Admin's alerts run as a headline for 12 hours
function showHeadline() {
  const urgent = data.posts.filter(p => p.kind === "urgent" && Date.now() - p.created < 12 * 3600e3);
  const line = urgent.map(p => p.text).join("   •   ");
  $("headline").dataset.empty = line ? "" : "1";
  $("headline").hidden = !line || page !== "";
  // only restart the scrolling when the words change
  if ($("headlineText").textContent !== line) $("headlineText").textContent = line;
}

const when = t => t ? new Date(t).toLocaleString() : "running";
let shownCode, scanner;
function showExtras() {
  $("helpline").textContent = data.helpline;
  $("helpline").href = "tel:" + data.helpline.replace(/[^0-9+]/g, "");
  if (data.code && data.code !== shownCode && window.QRCode) {
    $("qr").replaceChildren();
    new QRCode($("qr"), { text: data.code, width: 180, height: 180 });
    const code = document.createElement("small");
    code.textContent = "Code: " + data.code;
    $("qr").append(code);
    shownCode = data.code;
  }
  if (user.role === "driver") {
    const open = data.trips.find(t => !t.ended);
    $("trip").textContent = open ? "End trip" : "Start trip";
    $("tripInfo").textContent = open ? `${open.bus}: ${open.boarded} students on board` : "No trip running";
  }
  if (user.role !== "admin") return;
  const today = new Date().toDateString();
  const trips = data.trips.filter(t => new Date(Number(t.started)).toDateString() === today);
  const posts = kind => data.posts.filter(p => p.kind === kind && new Date(p.created).toDateString() === today).length;
  $("summary").textContent = `Today: ${trips.length} trips · ${trips.reduce((n, t) => n + Number(t.boarded), 0)} boardings · ${posts("alert")} alerts · ${posts("feedback")} feedback`;
  $("trips").replaceChildren(...data.trips.slice(0, 10).map(t => {
    const li = document.createElement("li");
    li.textContent = `${t.bus} · ${t.driver} · ${when(t.started)} → ${when(t.ended)} · ${t.boarded} students`;
    return li;
  }));
}
$("trip").onclick = () => api("trip", {}).catch(e => say(e.message));
async function board(code) {
  try {
    const s = await api("board", { code });
    showResult("ok", `✅\nPASS\n${s.name}\nID: ${s.uid}`);
  } catch (e) {
    const already = e.message.includes("already");
    showResult(already ? "warn" : "bad", already ? `⚠️\nALREADY BOARDED\n${e.message}` : `❌\nFAILED\n${e.message}`);
  }
}
let resultTimer, audio;
// Phones only allow sound after a tap, so this is prepared when a button is pressed
function readySound() {
  const Audio = window.AudioContext || window.webkitAudioContext;
  if (Audio) (audio ||= new Audio()).resume();
}
function beep(tones) {
  if (!audio) return;
  tones.forEach((frequency, i) => {
    const osc = audio.createOscillator(), gain = audio.createGain();
    const start = audio.currentTime + i * 0.16;
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0.25, start);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.14);
    osc.connect(gain).connect(audio.destination);
    osc.start(start);
    osc.stop(start + 0.15);
  });
}
function showResult(kind, text) {
  $("result").className = kind;
  $("result").firstElementChild.textContent = text;
  $("result").hidden = false;
  navigator.vibrate?.(kind === "ok" ? 120 : [200, 100, 200]);
  beep({ ok: [880, 1320], warn: [520, 520], bad: [220, 180] }[kind]);
  clearTimeout(resultTimer);
  resultTimer = setTimeout(() => { $("result").hidden = true; }, 3500);
}
$("result").onclick = () => { $("result").hidden = true; };
$("manual").onsubmit = e => { e.preventDefault(); readySound(); board(e.target.code.value.trim()); e.target.reset(); };
async function stopScan() {
  const running = scanner;
  scanner = null;
  $("scan").textContent = "📷 Scan QR pass";
  if (running) await running.stop().catch(() => {});
}
$("scan").onclick = async () => {
  readySound();
  if (scanner) return stopScan();
  if (!window.Html5Qrcode) return say("Scanner could not load. Type the code instead.");
  let last = "", lastAt = 0;
  scanner = new Html5Qrcode("reader");
  $("scan").textContent = "Close camera";
  try {
    await scanner.start({ facingMode: "environment" }, { fps: 5, qrbox: 200 }, code => {
      if (code !== last || Date.now() - lastAt > 6000) { last = code; lastAt = Date.now(); board(code); }
    });
  } catch { scanner = null; $("scan").textContent = "📷 Scan QR pass"; say("Camera permission is needed"); }
};
$("helpForm").onsubmit = e => {
  e.preventDefault();
  api("helpline", { phone: e.target.phone.value }, "PUT").then(() => { e.target.reset(); say("Number saved"); }).catch(err => say(err.message));
};
$("csv").onclick = () => {
  const cell = v => `"${String(v).replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  const rows = [["Bus", "Driver", "Started", "Ended", "Students"], ...data.trips.map(t => [t.bus, t.driver, when(t.started), when(t.ended), t.boarded])];
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([rows.map(r => r.map(cell).join(",")).join("\n")], { type: "text/csv" }));
  a.download = "trip-report.csv";
  a.click();
};

// Our own popup: resolves to the typed values, or null on cancel
function ask(title, inputs, okText) {
  const box = $("box");
  box.querySelector("h3").textContent = title;
  box.querySelector("[value=ok]").textContent = okText;
  box.querySelector("[value=ok]").classList.toggle("danger", !inputs.length);
  const rows = inputs.map(({ key, label, value }) => {
    const row = document.createElement("label");
    const input = Object.assign(document.createElement("input"), { name: key, value, type: key === "password" ? "password" : "text" });
    row.append(label, input);
    return row;
  });
  box.querySelector("div").replaceChildren(...rows);
  box.returnValue = "";
  box.showModal();
  return new Promise(done => box.addEventListener("close", () => {
    done(box.returnValue === "ok" ? Object.fromEntries(new FormData(box.querySelector("form"))) : null);
  }, { once: true }));
}

const el = (tag, className, text) => Object.assign(document.createElement(tag), { className: className || "", textContent: text ?? "" });
function printSheet(kind) {
  const sheet = $("sheet");
  if (kind === "pass") {
    const card = el("div", "idcard"), info = el("div", "info"), side = el("div", "side"), p = data.profile;
    info.append(el("h2", "", user.name), el("p", "", `ID: ${user.uid}`), el("p", "", `Department: ${p.department || "-"}`), el("p", "", `Pickup: ${p.corridor || "-"}`));
    const canvas = $("qr").querySelector("canvas");
    if (canvas) side.append(Object.assign(new Image(), { src: canvas.toDataURL() }));
    side.append(el("small", "", "Scan to board"));
    const body = el("div", "body");
    body.append(info, side);
    card.append(el("header", "", "daffoRide · STUDENT BUS PASS"), body, el("footer", "", `Helpline ${data.helpline}`));
    sheet.replaceChildren(card);
  } else {
    const table = el("table"), head = table.insertRow();
    ["Route", "Stops", "Times"].forEach(t => head.append(el("th", "", t)));
    data.routes.forEach(r => {
      const row = table.insertRow();
      [r.name, r.stops, r.times].forEach(t => row.insertCell().textContent = t || "-");
    });
    sheet.replaceChildren(el("h1", "", "daffoRide · Bus Schedule"), el("p", "", `Printed ${new Date().toLocaleDateString()} · Helpline ${data.helpline}`), table);
  }
  setTimeout(() => window.print(), 200); // let the QR image load
}

function showPass() {
  $("pass").hidden = user.role !== "student";
  const p = data.profile;
  $("passCard").textContent = `${user.name}\nID: ${user.uid}\nDepartment: ${p.department || "-"}\nPickup: ${p.corridor || "-"}`;
}
document.querySelectorAll("[data-print]").forEach(button => {
  button.onclick = () => printSheet(button.dataset.print);
});

$("auth").onsubmit = async e => {
  e.preventDefault();
  try {
    const result = await api(e.submitter?.value || "login", Object.fromEntries(new FormData(e.target)));
    e.target.reset();
    if (result.pending) return say("Registered. Wait for admin approval, then log in.");
    say(""); await load();
  } catch (err) { say(err.message); }
};

document.querySelectorAll("form[data-post]").forEach(form => {
  form.onsubmit = async e => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(form, e.submitter));
    if (e.submitter?.name) body[e.submitter.name] = e.submitter.value;
    if (body.seats) body.seats = Number(body.seats);
    try { await api(form.dataset.post, body); form.reset(); say("Saved"); }
    catch (err) { say(err.message); }
  };
});

let movedAt = 0, sentAt = 0, heartbeat, position, wakeLock;

// Keeps the screen on while the driver is sharing
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock.request("screen"); }
  catch { say("Keep the screen on while sharing"); }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && watch !== undefined) keepAwake();
});

function stopGps() {
  if (watch === undefined) return;
  navigator.geolocation.clearWatch(watch);
  clearInterval(heartbeat);
  wakeLock?.release().catch(() => {});
  watch = position = undefined;
  $("gps").textContent = "Start sharing location";
}

// Sends the last known position again, so a standing bus stays live
async function sendPosition() {
  if (!position) return;
  if (Date.now() - movedAt > 10000) position.speed = 0;
  sentAt = Date.now();
  try {
    await api("driver", position);
    say("Location shared at " + new Date().toLocaleTimeString());
  } catch (e) { say(e.message); }
}

$("gps").onclick = () => {
  if (watch !== undefined) { stopGps(); say("Sharing stopped"); return api("driver", { stop: true }).catch(e => say(e.message)); }
  if (!navigator.geolocation) return say("This browser has no location support");
  $("gps").textContent = "Stop sharing";
  say("Getting location...");
  keepAwake();
  watch = navigator.geolocation.watchPosition(p => {
    const first = !position;
    if (p.coords.accuracy > 100 && position) return; // ignore very rough fixes
    const next = { lat: p.coords.latitude, lng: p.coords.longitude };
    let speed = p.coords.speed;
    if (speed === null && position) speed = L.latLng(position).distanceTo(next) / Math.max(1, (p.timestamp - movedAt) / 1000);
    movedAt = p.timestamp;
    position = { ...next, speed: speed * 3.6 > 3 ? speed * 3.6 : 0 };
    if (first || Date.now() - sentAt > 4000) sendPosition();
  }, err => {
    if (err.code === 1) stopGps();
    say(err.code === 1 ? locationHelp() : "Location not found yet: " + err.message);
  }, { enableHighAccuracy: true });
  heartbeat = setInterval(sendPosition, 10000);
};

$("logout").onclick = async () => { stopGps(); await api("logout", {}); location.reload(); };

const refresh = () => load().catch(e => say(e.message));
io().on("changed", () => user && refresh());
setInterval(() => user && !$("app").hidden && refresh(), 30000);
refresh();

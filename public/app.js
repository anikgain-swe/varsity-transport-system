const $ = id => document.getElementById(id);
let map, markers, user, data, watch;

async function api(path, body, method = body ? "POST" : "GET") {
  const res = await fetch("/api/" + path, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) {
    if (res.status === 401 && path !== "login") show(false);
    throw new Error(data.message);
  }
  return data;
}
const say = m => { $("msg").textContent = m; };
function show(loggedIn) {
  $("auth").hidden = loggedIn;
  $("app").hidden = $("logout").hidden = $("bell").hidden = !loggedIn;
  if (!loggedIn) $("manage").hidden = true;
}

const fields = {
  bus: { name: "Bus name", route: "Route name", driver: "Driver ID", capacity: "Capacity" },
  route: { name: "Route name", stops: "Stops", times: "Times" },
  user: { name: "Name", password: "New password (leave empty to keep)" }
};
function editItem(type, item) {
  const body = {};
  for (const [key, label] of Object.entries(fields[type])) {
    const value = prompt(label, item[key] ?? "");
    if (value === null) return;
    body[key] = value;
  }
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
      del.onclick = () => confirm("Delete?") && api(`admin/${type}/${item.id}`, null, "DELETE").catch(e => say(e.message));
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

const live = b => b.seen && Date.now() - b.seen < 60000;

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
  list("posts", d.posts.filter(p => p.kind !== "notice"), p => `[${p.kind}] ${p.text} — ${p.author}`, "post");

  if (!window.L) return;
  if (!map) {
    map = L.map("map").setView([23.8759, 90.3202], 11);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { attribution: "© OpenStreetMap contributors" }).addTo(map);
    markers = L.layerGroup().addTo(map);
  }
  map.invalidateSize();
  markers.clearLayers();
  d.buses.filter(live).forEach(b => {
    const label = document.createElement("span");
    label.textContent = b.name;
    L.circleMarker([b.lat, b.lng], { radius: 9 }).bindTooltip(label, { permanent: true }).addTo(markers);
  });
}

function showRecords() {
  const type = $("what").value;
  const items = { bus: data.buses, route: data.routes, user: data.users, post: data.posts }[type];
  const label = {
    bus: b => `${b.name} · ${b.route || "no route"} · driver: ${b.driver || "none"}`,
    route: r => `${r.name}: ${r.stops}`,
    user: u => `${u.role}: ${u.name} (${u.uid})`,
    post: p => `[${p.kind}] ${p.text}`
  }[type];
  list("records", items, label, type);
}
$("what").onchange = () => data && showRecords();

// Admin sees either the portal or the manage page
let managing = false;
function showRequests() {
  const count = user.role === "admin" ? data.pending.length : 0;
  $("manage").textContent = managing ? "Back" : count ? `Manage (${count})` : "Manage";
}

function showView() {
  const admin = user.role === "admin";
  if (!admin) managing = false;
  $("manage").hidden = !admin;
  showRequests();
  document.querySelectorAll("#app > :not(#admin):not(#driver):not(#pass):not(#notices)").forEach(el => { el.hidden = managing; });
  if (managing) $("notices").hidden = true;
  $("admin").hidden = !managing;
  if (!managing) map?.invalidateSize();
}
$("manage").onclick = () => {
  managing = !managing;
  showView();
};

function showBuses() {
  const q = $("search").value.toLowerCase();
  const found = data.buses.filter(b => {
    const stops = data.routes.find(r => r.name === b.route)?.stops || "";
    return `${b.name} ${b.route} ${stops}`.toLowerCase().includes(q) && (!$("free").checked || b.seats > 0);
  });
  list("buses", found, b => `${b.name} · ${b.route || "no route"} · ${b.seats}/${b.capacity} seats free · ${live(b) ? "🟢 live" : "offline"}`, "bus");
  found.forEach((b, i) => {
    if (!live(b)) return;
    const track = document.createElement("button");
    track.textContent = "Track";
    track.onclick = () => { map?.setView([b.lat, b.lng], 16); $("map").scrollIntoView({ behavior: "smooth" }); };
    $("buses").children[i].append(track);
  });
}
$("search").oninput = $("free").onchange = () => data && showBuses();

function showNotices() {
  const news = data.posts.filter(p => p.kind === "notice");
  list("news", news, p => `${p.text} (${new Date(p.created).toLocaleString()})`, "post");
  const unread = news.filter(p => p.id > Number(localStorage.getItem("seen") || 0)).length;
  $("bell").textContent = unread ? `🔔 ${unread}` : "🔔";
}
$("bell").onclick = () => {
  $("notices").hidden = !$("notices").hidden;
  const newest = data.posts.find(p => p.kind === "notice");
  if (newest) localStorage.setItem("seen", newest.id);
  showNotices();
};

function showPass() {
  $("pass").hidden = user.role !== "student";
  const p = data.profile;
  $("passCard").textContent = `${user.name}\nID: ${user.uid}\nDepartment: ${p.department || "-"}\nPickup: ${p.corridor || "-"}`;
}
document.querySelectorAll("[data-print]").forEach(button => {
  button.onclick = () => { document.body.dataset.print = button.dataset.print; window.print(); };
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
    const body = Object.fromEntries(new FormData(form));
    if (body.seats) body.seats = Number(body.seats);
    try { await api(form.dataset.post, body); form.reset(); say("Saved"); }
    catch (err) { say(err.message); }
  };
});

let heartbeat, position, wakeLock;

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
    position = { lat: p.coords.latitude, lng: p.coords.longitude };
    if (first) sendPosition();
  }, err => {
    if (err.code === 1) stopGps();
    say(err.code === 1 ? "Location permission is blocked. Allow it in browser settings." : "Location not found yet: " + err.message);
  }, { enableHighAccuracy: true });
  heartbeat = setInterval(sendPosition, 10000);
};

$("logout").onclick = async () => { stopGps(); await api("logout", {}); location.reload(); };

const refresh = () => load().catch(e => say(e.message));
io().on("changed", () => user && refresh());
setInterval(() => user && !$("app").hidden && refresh(), 30000);
refresh();

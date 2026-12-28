const $ = id => document.getElementById(id);
let map, markers, user, data, watch, lastSent = 0;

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
}

// textContent only, so user input can never run as code
function list(id, items, label, type) {
  $(id).replaceChildren(...items.map(item => {
    const li = document.createElement("li");
    li.textContent = label(item);
    if (user.role === "admin") {
      const del = document.createElement("button");
      del.textContent = "Delete";
      del.className = "alt";
      del.onclick = () => confirm("Delete?") && api(`admin/${type}/${item.id}`, null, "DELETE").catch(e => say(e.message));
      li.append(del);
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
  $("admin").hidden = user.role !== "admin";
  data = d;
  showBuses();
  showNotices();
  showPass();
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

function stopGps() {
  if (watch === undefined) return;
  navigator.geolocation.clearWatch(watch);
  watch = undefined;
  $("gps").textContent = "Start sharing location";
}

$("gps").onclick = () => {
  if (watch !== undefined) { stopGps(); return api("driver", { stop: true }).catch(e => say(e.message)); }
  $("gps").textContent = "Stop sharing";
  watch = navigator.geolocation.watchPosition(p => {
    if (Date.now() - lastSent < 5000) return;
    lastSent = Date.now();
    api("driver", { lat: p.coords.latitude, lng: p.coords.longitude }).catch(e => say(e.message));
  }, err => { stopGps(); say(err.message); }, { enableHighAccuracy: true });
};

$("logout").onclick = async () => { stopGps(); await api("logout", {}); location.reload(); };

const refresh = () => load().catch(e => say(e.message));
io().on("changed", () => user && refresh());
setInterval(() => user && !$("app").hidden && refresh(), 30000);
refresh();

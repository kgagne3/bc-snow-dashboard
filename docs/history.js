/* BC Snow History: archive browser (how a day's forecast changed), verification and bias.
 * Plain DOM and SVG, no chart library. Data comes from docs/data/. */
(() => {
  "use strict";

  const DATA = "data/";
  const TZ = "America/Vancouver";
  const LEVELS = ["top", "mid", "base"];
  const LEVEL_LABEL = { top: "Top", mid: "Mid", base: "Base" };
  const LEVEL_COLOR = { top: "#e8506a", mid: "#f0a04b", base: "#5a9fd4" };
  const LEADS = [1, 2, 3, 5, 7];
  // Short column names. Extra ASWS stations come from the data as "asws:<id>".
  function srcShort(name) {
    if (name === "resort") return "Resort";
    if (name === "eccc") return "ECCC";
    if (name === "asws") return "BC ASWS";
    return "ASWS " + name.slice(5);
  }
  // Measured sources in the order the verification file lists them.
  function srcNames(v) {
    return Object.keys(v.sources);
  }

  const S = {
    index: null,
    status: null,
    resort: null,
    units: { temp: "C", snow: "cm" },
    verification: null,
    archive: null, // { snapshots: [...], model: "..." }
    vLevel: "mid",
    vSource: "resort",
  };

  // ---------- helpers
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function storeGet(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch (e) {
      return fallback;
    }
  }
  function storeSet(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (e) { /* ignore */ }
  }

  async function getJSON(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url} returned HTTP ${r.status}`);
    return r.json();
  }

  function fmtSnow(cm) {
    if (cm === null || cm === undefined) return "–";
    if (S.units.snow === "in") return (cm / 2.54).toFixed(1);
    return cm.toFixed(1);
  }
  function fmtErr(cm) {
    if (cm === null || cm === undefined) return "";
    const v = S.units.snow === "in" ? cm / 2.54 : cm;
    const sign = v > 0 ? "+" : "";
    return `${sign}${v.toFixed(1)}`;
  }
  function unitWord() { return S.units.snow; }
  function thresholds() {
    // Threshold 2 and 5 cm, expressed in the current unit.
    return S.units.snow === "in" ? [0.8, 2] : [2, 5];
  }
  function fmtStamp(iso) {
    if (!iso) return "unknown";
    return new Date(iso).toLocaleString("en-CA", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" }) + " Pacific";
  }
  function fmtDay(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("en-CA", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  }
  function todayIso() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  }
  function addDays(iso, n) {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + n, 12));
    return dt.toISOString().slice(0, 10);
  }
  function showMessage(text) {
    const m = $("message");
    m.hidden = !text;
    m.textContent = text || "";
  }

  // ---------- archive browser
  async function loadArchive() {
    const entry = S.resort;
    const urls = entry.archive || [];
    const chart = $("chart");
    if (!urls.length) {
      chart.innerHTML = `<p class="muted">No archived runs yet. The archive fills up as the pipeline runs.</p>`;
      $("snapshots").innerHTML = "";
      return;
    }
    chart.innerHTML = `<p class="muted">Loading ${urls.length} archived runs…</p>`;
    const docs = await Promise.all(urls.map((u) => getJSON(DATA + u).catch(() => null)));
    S.archive = { snapshots: docs.filter(Boolean), model: $("archive-model").value };
    renderArchive();
  }

  function archiveSeries(target) {
    const model = S.archive.model;
    const rows = [];
    for (const snap of S.archive.snapshots) {
      const mo = snap.models && snap.models[model];
      if (!mo) continue;
      const issuedDay = snap.issued_utc.slice(0, 10);
      if (issuedDay > target) continue; // only runs issued on or before the target day
      if (target > addDays(issuedDay, 15)) continue; // outside the forecast window
      const vals = {};
      for (const lvl of LEVELS) {
        const day = mo.levels[lvl].days.find((d) => d.date === target);
        vals[lvl] = day ? day.calendar.snow : null;
      }
      rows.push({ issued: snap.issued_utc, t: Date.parse(snap.issued_utc), ...vals });
    }
    rows.sort((a, b) => a.t - b.t);
    return rows;
  }

  function renderArchive() {
    const target = $("target").value;
    const rows = archiveSeries(target);
    const chart = $("chart");
    if (!rows.length) {
      chart.innerHTML = `<p class="muted">No archived run covers ${fmtDay(target)} for this model yet.</p>`;
      $("snapshots").innerHTML = "";
      return;
    }
    chart.innerHTML = svgChart(rows);
    const head = `<thead><tr><th>Issued (Pacific)</th>` +
      LEVELS.map((l) => `<th>${LEVEL_LABEL[l]} (${unitWord()})</th>`).join("") + `</tr></thead>`;
    const body = rows.slice().reverse().map((r) =>
      `<tr><td>${esc(fmtStamp(r.issued))}</td>` +
      LEVELS.map((l) => `<td>${fmtSnow(r[l])}</td>`).join("") + `</tr>`).join("");
    $("snapshots").innerHTML = head + `<tbody>${body}</tbody>`;
  }

  function svgChart(rows) {
    const W = 640, H = 260, PAD_L = 44, PAD_R = 12, PAD_T = 14, PAD_B = 30;
    const tMin = rows[0].t, tMax = rows[rows.length - 1].t || (tMin + 1);
    let yMax = 1;
    for (const r of rows) for (const l of LEVELS) if (r[l] !== null) yMax = Math.max(yMax, r[l]);
    const conv = S.units.snow === "in" ? 1 / 2.54 : 1;
    yMax = Math.ceil(yMax * conv / 5) * 5 || 5; // round up to a nice tick
    const span = Math.max(tMax - tMin, 3600e3);
    const x = (t) => PAD_L + ((t - tMin) / span) * (W - PAD_L - PAD_R);
    const y = (v) => PAD_T + (1 - (v * conv) / yMax) * (H - PAD_T - PAD_B);

    let grid = "";
    for (let i = 0; i <= 4; i++) {
      const v = (yMax * i) / 4;
      grid += `<line x1="${PAD_L}" x2="${W - PAD_R}" y1="${y(v / conv)}" y2="${y(v / conv)}" class="gridline"/>` +
        `<text x="${PAD_L - 6}" y="${y(v / conv) + 4}" text-anchor="end" class="axis">${v.toFixed(0)}</text>`;
    }
    const days = [];
    for (let t = new Date(tMin).setHours(0, 0, 0, 0); t <= tMax + 1; t += 86400e3) days.push(t);
    let xt = "";
    for (const t of days) {
      if (t < tMin - 1 || t > tMax + 1) continue;
      const label = new Date(t).toLocaleDateString("en-CA", { month: "numeric", day: "numeric", timeZone: TZ });
      xt += `<text x="${x(t)}" y="${H - 10}" text-anchor="middle" class="axis">${label}</text>`;
    }
    const lines = LEVELS.map((l) => {
      const pts = rows.filter((r) => r[l] !== null).map((r) => [x(r.t), y(r[l])]);
      if (!pts.length) return "";
      const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
      const dots = rows.filter((r) => r[l] !== null).map((r) =>
        `<circle cx="${x(r.t).toFixed(1)}" cy="${y(r[l]).toFixed(1)}" r="3.5" fill="${LEVEL_COLOR[l]}">` +
        `<title>${LEVEL_LABEL[l]}: ${fmtSnow(r[l])} ${unitWord()} (issued ${fmtStamp(r.issued)})</title></circle>`).join("");
      return `<path d="${d}" fill="none" stroke="${LEVEL_COLOR[l]}" stroke-width="2"/>${dots}`;
    }).join("");
    const legend = LEVELS.map((l, i) =>
      `<g transform="translate(${PAD_L + i * 90},${PAD_T - 2})"><rect width="12" height="4" y="4" fill="${LEVEL_COLOR[l]}"/>` +
      `<text x="18" y="10" class="axis">${LEVEL_LABEL[l]}</text></g>`).join("");
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Forecast snow for the target day over issue time">` +
      `<style>.axis{fill:#8fa2b8;font-size:11px}.gridline{stroke:#27384f;stroke-width:1}</style>` +
      `${grid}${xt}${lines}${legend}` +
      `<text x="${W - PAD_R}" y="${PAD_T + 10}" text-anchor="end" class="axis">${unitWord()}</text></svg>`;
  }

  // ---------- verification
  function renderVerify() {
    const v = S.verification;
    const names = srcNames(v);
    if (!v) {
      $("verify").innerHTML = `<tbody><tr><td class="muted">No verification data yet.</td></tr></tbody>`;
      $("bias").innerHTML = "";
      $("sources").innerHTML = "";
      return;
    }
    const level = S.vLevel;
    const src = S.vSource;
    const [amber, red] = thresholds();
    const rows = v.rows.slice().reverse();
    const head = `<thead><tr><th rowspan="2">Date</th>` +
      `<th colspan="${LEADS.length}">Forecast, lead days (${LEVEL_LABEL[level]}, ${unitWord()})</th>` +
      `<th colspan="${names.length}">Measured (${unitWord()})</th></tr>` +
      `<tr>${LEADS.map((l) => `<th>${l}</th>`).join("")}` +
      names.map((n) => `<th>${srcShort(n)}</th>`).join("") + `</tr></thead>`;
    const body = rows.map((r) => {
      const actual = r.actual[src];
      const cells = LEADS.map((l) => {
        const f = r.forecast[String(l)];
        const val = f ? f[level] : null;
        if (val === null || val === undefined) return `<td class="na">–</td>`;
        if (actual === null || actual === undefined) return `<td>${fmtSnow(val)}</td>`;
        const err = val - actual;
        const absCm = Math.abs(S.units.snow === "in" ? err / 2.54 : err);
        const cls = absCm <= amber ? "ok" : absCm <= red ? "warn" : "bad";
        return `<td class="${cls}" title="error ${fmtErr(err)} ${unitWord()}">${fmtSnow(val)}<span class="err">${fmtErr(err)}</span></td>`;
      }).join("");
      const meas = names.map((s) => `<td>${fmtSnow(r.actual[s])}</td>`).join("");
      return `<tr><td class="side">${fmtDay(r.date)}</td>${cells}${meas}</tr>`;
    }).join("");
    $("verify").innerHTML = head + `<tbody>${body}</tbody>`;

    // bias
    const bhead = `<thead><tr><th>Lead</th>` + names.map((s) =>
      `<th colspan="2">${srcShort(s)}</th>`).join("") + `</tr><tr><th></th>` +
      names.map(() => `<th>7 day</th><th>Season</th>`).join("") + `</tr></thead>`;
    const bbody = LEADS.map((l) => {
      const cells = names.map((s) => {
        const b = (v.bias[level] && v.bias[level][s] && v.bias[level][s][String(l)]) || {};
        const r7 = b.last7 === null || b.last7 === undefined ? "–" : `${fmtErr(b.last7)} <span class="dim">(${b.last7_n})</span>`;
        const se = b.season === null || b.season === undefined ? "–" : `${fmtErr(b.season)} <span class="dim">(${b.season_n})</span>`;
        return `<td>${r7}</td><td>${se}</td>`;
      }).join("");
      return `<tr><td class="side">${l} day${l > 1 ? "s" : ""}</td>${cells}</tr>`;
    }).join("");
    $("bias").innerHTML = bhead + `<tbody>${bbody}</tbody>`;

    const notes = Object.entries(v.sources).map(([k, s]) => {
      const where = s.station_id ? ` · ${esc(s.station_name || s.station_id)} (${s.station_elev_m ?? "?"} m, ${Number(s.distance_km || 0).toFixed(1)} km away)` : "";
      return `<p><b>${esc(s.label)}</b>${where}. ${esc(s.note)}</p>`;
    });
    $("sources").innerHTML = notes.join("");
  }

  // ---------- controls
  function populateLevelAndSource() {
    $("v-level").innerHTML = LEVELS.map((l) => `<option value="${l}">${LEVEL_LABEL[l]} (${S.resort.elevations_m[l]} m)</option>`).join("");
    $("v-level").value = S.vLevel;
    const names = S.verification ? srcNames(S.verification) : ["resort", "asws", "eccc"];
    $("v-source").innerHTML = names.map((s) => `<option value="${s}">${srcShort(s)}</option>`).join("");
    if (!names.includes(S.vSource)) S.vSource = names[0];
    $("v-source").value = S.vSource;
  }

  function setTargetRange() {
    const latest = S.latestDays;
    if (!latest || !latest.length) return;
    const min = latest[0], max = latest[latest.length - 1];
    $("target").min = min;
    $("target").max = max;
    const saved = storeGet("snow.target", null);
    const def = addDays(todayIso(), 3);
    let target = saved && saved >= min && saved <= max ? saved : (def >= min && def <= max ? def : min);
    $("target").value = target;
  }

  async function loadResort(id) {
    S.resort = S.index.resorts.find((r) => r.id === id) || S.index.resorts[0];
    storeSet("snow.resort", S.resort.id);
    const latest = await getJSON(`${DATA}${S.resort.latest}`);
    const models = [latest.primary, ...(latest.compare || [])].filter((m) => latest.models[m]);
    const saved = storeGet("snow.archiveModel", null);
    $("archive-model").innerHTML = models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join("");
    $("archive-model").value = models.includes(saved) ? saved : models[0];

    S.latestDays = latest.models[models[0]].levels.top.days.slice(1).map((d) => d.date);
    setTargetRange();

    S.verification = await getJSON(`${DATA}${S.resort.verification}`).catch(() => null);
    populateLevelAndSource();
    renderAll();
    await loadArchive();
  }

  function renderAll() {
    renderVerify();
    renderUnits();
    $("updated").textContent = `Last data update: ${fmtStamp(S.status && S.status.updated_utc)}`;
    const src = (S.status && S.status.sources && S.status.sources[S.resort.id]) || {};
    const items = Object.entries(src).filter(([k, r]) => !r.ok && k !== "forecast" && !k.startsWith("forecast:"))
      .map(([k, r]) => `<li>${esc(k)}: ${esc(r.message || "no data")}</li>`);
    items.push(`<li>Measured sources are shown separately and are not blended. They are not an official "snow that fell on the mountain" measure: ECCC is a village/station record, ASWS is a high-elevation station, and resort numbers are the resort's own.</li>`);
    $("notes").innerHTML = `<h2>Notes</h2><ul class="notes-list">${items.join("")}</ul>`;
  }

  function renderUnits() {
    for (const [id, key] of [["temp-units", "temp"], ["snow-units", "snow"]]) {
      for (const b of $(id).querySelectorAll("button")) {
        b.setAttribute("aria-pressed", String(S.units[key] === b.dataset.v));
      }
    }
  }

  function wire() {
    $("resort").addEventListener("change", async (e) => {
      try { await loadResort(e.target.value); } catch (err) { showMessage(`Could not load that resort: ${err.message}`); }
    });
    $("target").addEventListener("change", (e) => { storeSet("snow.target", e.target.value); renderArchive(); });
    $("archive-model").addEventListener("change", (e) => { storeSet("snow.archiveModel", e.target.value); renderArchiveAfterModel(); });
    $("v-level").addEventListener("change", (e) => { S.vLevel = e.target.value; storeSet("snow.vLevel", S.vLevel); renderVerify(); });
    $("v-source").addEventListener("change", (e) => { S.vSource = e.target.value; storeSet("snow.vSource", S.vSource); renderVerify(); });
    for (const [id, key] of [["temp-units", "temp"], ["snow-units", "snow"]]) {
      for (const b of $(id).querySelectorAll("button")) {
        b.addEventListener("click", () => {
          S.units[key] = b.dataset.v;
          storeSet("snow.units", S.units);
          renderAll();
          renderArchive();
        });
      }
    }
  }

  async function renderArchiveAfterModel() {
    if (S.archive) {
      S.archive.model = $("archive-model").value;
      renderArchive();
    }
  }

  async function init() {
    S.units = Object.assign({ temp: "C", snow: "cm" }, storeGet("snow.units", {}));
    S.vLevel = storeGet("snow.vLevel", "mid");
    S.vSource = storeGet("snow.vSource", "resort");
    if (!LEVELS.includes(S.vLevel)) S.vLevel = "mid";
    wire();
    try {
      S.index = await getJSON(`${DATA}index.json`);
    } catch (err) {
      showMessage(`No data yet (${err.message}). The data pipeline has not run.`);
      return;
    }
    S.status = await getJSON(`${DATA}status.json`).catch(() => null);
    if (!S.index.resorts.length) { showMessage("No resorts are enabled."); return; }
    const list = S.index.resorts;
    $("resort").innerHTML = list.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join("");
    const saved = storeGet("snow.resort", null);
    const pick = list.some((r) => r.id === saved) ? saved : list[0].id;
    $("resort").value = pick;
    try {
      await loadResort(pick);
    } catch (err) {
      showMessage(`Could not load ${pick}: ${err.message}`);
    }
  }

  init();
})();

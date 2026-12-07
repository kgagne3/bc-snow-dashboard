/* BC Snow Forecast: resort picker, 16-day outlook, totals and period table.
 * Plain DOM code, no framework, no chart library. Data comes from docs/data/. */
(() => {
  "use strict";

  const DATA = "data/";
  const TZ = "America/Vancouver";
  const LEVELS = ["top", "mid", "base"];
  const LEVEL_LABEL = { top: "Top", mid: "Mid", base: "Base" };
  const PERIODS = [["am", "AM"], ["pm", "PM"], ["night", "Night"]];
  const TOTALS = [["snow_24h", "next 24 h"], ["snow_48h", "next 48 h"], ["snow_7d", "7 days"], ["snow_16d", "16 days"]];
  const ICONS = {
    0: "☀️", 1: "🌤️", 2: "⛅", 3: "☁️", 45: "🌫️", 48: "🌫️",
    51: "🌦️", 53: "🌦️", 55: "🌦️", 56: "🌧️", 57: "🌧️",
    61: "🌧️", 63: "🌧️", 65: "🌧️", 66: "🌧️", 67: "🌧️",
    71: "🌨️", 73: "🌨️", 75: "🌨️", 77: "🌨️", 80: "🌦️", 81: "🌧️", 82: "🌧️",
    85: "🌨️", 86: "🌨️", 95: "⛈️", 96: "⛈️", 99: "⛈️",
  };

  const S = {
    index: null,
    status: null,
    resort: null,
    latest: null,
    model: null,
    level: "top",
    units: { temp: "C", snow: "cm" },
  };

  // ---------- storage (per-viewer conveniences only; always in try/catch)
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
    } catch (e) { /* private window or blocked storage: ignore */ }
  }

  // ---------- helpers
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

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
  function fmtRain(mm) {
    if (mm === null || mm === undefined) return "–";
    if (S.units.snow === "in") return (mm / 25.4).toFixed(1);
    return mm.toFixed(1);
  }
  function fmtTemp(c) {
    if (c === null || c === undefined) return "–";
    const v = S.units.temp === "F" ? c * 9 / 5 + 32 : c;
    return `${Math.round(v)}°`;
  }
  function fmtElev(m) {
    if (m === null || m === undefined) return "–";
    if (S.units.snow === "in") return `${Math.round(m * 3.28084).toLocaleString("en-CA")} ft`;
    return `${Math.round(m).toLocaleString("en-CA")} m`;
  }
  function unitSnow() { return S.units.snow; }

  function dayParts(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12));
    const wd = dt.toLocaleDateString("en-CA", { weekday: "short", timeZone: "UTC" });
    return { wd, md: `${m}/${d}` };
  }
  function todayIso() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  }
  function fmtStamp(iso) {
    if (!iso) return "unknown";
    return new Date(iso).toLocaleString("en-CA", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" }) + " Pacific";
  }

  function arrowFor(deg) {
    if (deg === null || deg === undefined) return "";
    const toward = (deg + 180) % 360; // wind direction is where it comes from
    return `<span class="arrow" style="transform:rotate(${toward - 90}deg)" title="wind from ${Math.round(deg)}°">➤</span>`;
  }

  // ---------- model access
  function modelObj() {
    return S.latest.models[S.model];
  }
  function levelDays() {
    return modelObj().levels[S.level].days;
  }
  function availableModels() {
    const all = [S.latest.primary, ...(S.latest.compare || [])];
    return all.filter((m) => S.latest.models[m]);
  }

  // ---------- rendering
  function renderGrid() {
    const days = levelDays().slice(1); // today onward (16 days)
    const mo = modelObj();
    let max = 1;
    for (const l of LEVELS) {
      for (const d of mo.levels[l].days.slice(1)) {
        for (const [k] of PERIODS) {
          max = Math.max(max, d[k].snow || 0, d[k].rain || 0);
        }
      }
    }
    const today = todayIso();
    const scale = 74 / max; // bar height, px, for the 74 px track
    const head = `<div class="g-label"></div>` + days.map((d, i) => {
      const p = dayParts(d.date);
      const isToday = d.date === today;
      return `<div class="g-day${isToday ? " today" : ""}" data-idx="${i + 1}">${p.wd}<br>${p.md}</div>`;
    }).join("");

    const rows = LEVELS.map((l) => {
      const lv = mo.levels[l];
      const cells = lv.days.slice(1).map((d, i) => {
        const isToday = d.date === today;
        const bars = PERIODS.map(([k, lab]) => {
          const s = d[k].snow || 0;
          const r = d[k].rain || 0;
          return `<span class="pc" title="${lab}: snow ${fmtSnow(d[k].snow)} ${unitSnow()}, rain ${fmtRain(d[k].rain)}">` +
            `<span class="bar snow" style="height:${(s * scale).toFixed(1)}px"></span>` +
            `<span class="bar rain" style="height:${(r * scale).toFixed(1)}px"></span></span>`;
        }).join("");
        return `<button type="button" class="g-cell${isToday ? " today" : ""}" data-idx="${i + 1}" aria-label="${dayParts(d.date).wd} ${dayParts(d.date).md}">` +
          `<span class="bars">${bars}</span>` +
          `<span class="g-tot">${fmtSnow(d.calendar.snow)}</span>` +
          `<span class="g-tot rain">${fmtRain(d.calendar.rain)}</span></button>`;
      }).join("");
      return `<div class="g-label">${LEVEL_LABEL[l]}<span>${fmtElev(lv.elevation_m)}</span></div>${cells}`;
    }).join("");

    $("grid").innerHTML = head + rows;
    for (const el of $("grid").querySelectorAll("[data-idx]")) {
      el.addEventListener("click", () => scrollToDay(Number(el.dataset.idx)));
    }
  }

  function renderTotals() {
    const mo = modelObj();
    const head = `<div class="tot-row"><div class="tot-label"></div>` +
      TOTALS.map(([, lab]) => `<div class="tot-head">${lab}</div>`).join("") + `</div>`;
    const rows = LEVELS.map((l) => {
      const t = mo.levels[l].totals;
      const cells = TOTALS.map(([k]) => `<div class="tot"><b>${fmtSnow(t[k])}</b><span>${unitSnow()}</span></div>`).join("");
      return `<div class="tot-row"><div class="tot-label">${LEVEL_LABEL[l]} · ${fmtElev(mo.levels[l].elevation_m)}</div>${cells}</div>`;
    }).join("");
    $("totals").innerHTML = head + rows;
  }

  function renderLevelButtons() {
    $("level").innerHTML = LEVELS.map((l) =>
      `<button type="button" data-v="${l}" aria-pressed="${S.level === l}">${LEVEL_LABEL[l]}</button>`).join("");
    for (const b of $("level").querySelectorAll("button")) {
      b.addEventListener("click", () => { S.level = b.dataset.v; storeSet("snow.level", S.level); renderLevelButtons(); renderTable(); });
    }
  }

  function renderTable() {
    const days = levelDays();
    const today = todayIso();
    const head1 = `<tr><th class="side"></th>` + days.map((d, i) => {
      const p = dayParts(d.date);
      return `<th colspan="3" class="day${d.date === today ? " today" : ""}" id="day-${i}">${p.wd} ${p.md}</th>`;
    }).join("") + `</tr>`;
    const head2 = `<tr><th class="side">Period</th>` + days.map(() =>
      PERIODS.map(([, lab], j) => `<th class="sub${j === 0 ? " group-start" : ""}">${lab}</th>`).join("")).join("") + `</tr>`;

    const rowDefs = [
      ["Weather", (p) => `<span class="code">${ICONS[p.code] || "–"}</span>`],
      ["Wind km/h", (p) => p.wind === null ? "–" : `${arrowFor(p.dir)}${Math.round(p.wind)}<div class="dim small">gust ${p.gust === null ? "–" : Math.round(p.gust)}</div>`],
      ["Snow " + unitSnow(), (p) => `<span class="${p.snow > 0 ? "snowy" : ""}">${fmtSnow(p.snow)}</span>`],
      ["Rain " + (unitSnow() === "in" ? "in" : "mm"), (p) => `<span class="${p.rain > 0 ? "rainy" : ""}">${fmtRain(p.rain)}</span>`],
      ["Max °" + S.units.temp, (p) => fmtTemp(p.tmax)],
      ["Feels low °" + S.units.temp, (p) => fmtTemp(p.fmin)],
      ["Humidity %", (p) => p.hum === null ? "–" : Math.round(p.hum)],
      ["Freezing lvl " + (unitSnow() === "in" ? "ft" : "m"), (p) => {
        if (p.frz === null) return `<span class="na" title="not provided by this model">–</span>`;
        return unitSnow() === "in" ? Math.round(p.frz * 3.28084).toLocaleString("en-CA") : Math.round(p.frz).toLocaleString("en-CA");
      }],
    ];
    const body = rowDefs.map(([label, f]) =>
      `<tr><th class="side">${label}</th>` + days.flatMap((d) =>
        PERIODS.map(([k], j) => `<td class="${j === 0 ? "group-start" : ""}">${f(d[k])}</td>`)).join("") + `</tr>`).join("");

    $("table").innerHTML = `<thead>${head1}${head2}</thead><tbody>${body}</tbody>`;
  }

  function scrollToDay(i) {
    const target = $(`day-${i}`);
    const wrap = $("table-scroll");
    if (target && wrap) {
      wrap.scrollTo({ left: Math.max(0, target.offsetLeft - 90), behavior: "smooth" });
    }
    $("table-section").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderNotes() {
    const items = [];
    const mo = modelObj();
    if (mo.unsupported && mo.unsupported.length) {
      items.push(`${esc(S.model)} does not provide: ${mo.unsupported.map(esc).join(", ")}. Those values show as “–”.`);
    }
    const missing = [S.latest.primary, ...(S.latest.compare || [])].filter((m) => !S.latest.models[m]);
    if (missing.length) items.push(`Not in this run: ${missing.map(esc).join(", ")}.`);
    const src = (S.status && S.status.sources && S.status.sources[S.resort.id]) || {};
    for (const [name, rec] of Object.entries(src)) {
      if (!rec.ok && name !== "forecast" && !name.startsWith("forecast:")) {
        items.push(`${esc(name)}: ${esc(rec.message || "no data")}`);
      }
    }
    items.push(`Model run time: not given by the Open-Meteo forecast API, so the issue time above is when this dashboard fetched the forecast.`);
    $("notes").innerHTML = `<h2>Notes</h2><ul class="notes-list">` + items.map((i) => `<li>${i}</li>`).join("") + `</ul>`;
  }

  function renderFooter() {
    $("issued").textContent = `Forecast issued ${fmtStamp(S.latest.issued_utc)} · ${S.resort.name}`;
    $("updated").textContent = `Last data update: ${fmtStamp(S.status && S.status.updated_utc)}`;
  }

  function renderAll() {
    renderGrid();
    renderTotals();
    renderLevelButtons();
    renderTable();
    renderNotes();
    renderFooter();
    renderUnitButtons();
    showMessage("");
  }

  function renderUnitButtons() {
    for (const [id, key] of [["temp-units", "temp"], ["snow-units", "snow"]]) {
      for (const b of $(id).querySelectorAll("button")) {
        b.setAttribute("aria-pressed", String(S.units[key] === b.dataset.v));
      }
    }
  }

  function showMessage(text) {
    const m = $("message");
    m.hidden = !text;
    m.textContent = text || "";
  }

  // ---------- data loading
  async function loadResort(id) {
    S.resort = S.index.resorts.find((r) => r.id === id) || S.index.resorts[0];
    storeSet("snow.resort", S.resort.id);
    S.latest = await getJSON(`${DATA}${S.resort.id}/latest.json`);

    const models = availableModels();
    const saved = storeGet("snow.model", null);
    S.model = models.includes(saved) ? saved : S.latest.primary;
    if (!models.includes(S.model)) S.model = models[0];

    $("model").innerHTML = models.map((m) =>
      `<option value="${esc(m)}">${esc(m)}${m === S.latest.primary ? " (primary)" : ""}</option>`).join("");
    $("model").value = S.model;

    renderAll();
  }

  function populateResorts() {
    const list = S.index.resorts;
    $("resort").innerHTML = list.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join("");
  }

  function wireControls() {
    $("resort").addEventListener("change", async (e) => {
      try {
        await loadResort(e.target.value);
      } catch (err) {
        showMessage(`Could not load that resort: ${err.message}`);
      }
    });
    $("model").addEventListener("change", (e) => {
      S.model = e.target.value;
      storeSet("snow.model", S.model);
      renderAll();
    });
    for (const [id, key] of [["temp-units", "temp"], ["snow-units", "snow"]]) {
      for (const b of $(id).querySelectorAll("button")) {
        b.addEventListener("click", () => {
          S.units[key] = b.dataset.v;
          storeSet("snow.units", S.units);
          renderAll();
        });
      }
    }
  }

  async function init() {
    S.units = Object.assign({ temp: "C", snow: "cm" }, storeGet("snow.units", {}));
    S.level = storeGet("snow.level", "top");
    if (!LEVELS.includes(S.level)) S.level = "top";
    wireControls();

    try {
      S.index = await getJSON(`${DATA}index.json`);
    } catch (err) {
      showMessage(`No forecast data yet (${err.message}). The data pipeline has not run.`);
      return;
    }
    S.status = await getJSON(`${DATA}status.json`).catch(() => null);
    if (!S.index.resorts.length) {
      showMessage("No resorts are enabled in config/resorts.yaml.");
      return;
    }
    populateResorts();
    const saved = storeGet("snow.resort", null);
    const pick = S.index.resorts.some((r) => r.id === saved) ? saved : S.index.resorts[0].id;
    $("resort").value = pick;
    try {
      await loadResort(pick);
    } catch (err) {
      showMessage(`Could not load ${pick}: ${err.message}`);
    }
  }

  init();
})();

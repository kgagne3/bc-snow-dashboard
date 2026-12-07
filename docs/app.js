/* BC Snow Forecast: resort picker, all-model overview, totals and period table.
 * Plain DOM code, no framework, no chart library. Data comes from docs/data/. */
(() => {
  "use strict";

  const DATA = "data/";
  const TZ = "America/Vancouver";
  const LEVELS = ["top", "mid", "base"];
  const LEVEL_LABEL = { top: "Top", mid: "Mid", base: "Base" };
  const PERIODS = [["am", "AM"], ["pm", "PM"], ["night", "Night"]];
  const TOTALS = [["snow_24h", "Next 24 h"], ["snow_48h", "Next 48 h"], ["snow_7d", "7 days"], ["snow_16d", "16 days"]];
  const MODEL_NAME = {
    gem_seamless: "GEM", ecmwf_ifs025: "ECMWF", gfs_seamless: "GFS", icon_seamless: "ICON",
    ukmo_seamless: "UKMO", meteofrance_seamless: "Météo-France", gem_hrdps_continental: "HRDPS",
    gfs_hrrr: "HRRR", ncep_nbm_conus: "NBM",
    "ens:gfs_seamless": "GFS ens", "ens:ecmwf_ifs025": "ECMWF ens", "ens:gem_global": "GEM ens",
  };
  const MODEL_COLOR = {
    gem_seamless: "#ffd166", ecmwf_ifs025: "#58c28a", gfs_seamless: "#c792ea", icon_seamless: "#f4a261",
    ukmo_seamless: "#4cc9f0", meteofrance_seamless: "#b5e48c", gem_hrdps_continental: "#7ae7c7",
    gfs_hrrr: "#a0c4ff", ncep_nbm_conus: "#ff9ff3",
    "ens:gfs_seamless": "#e6ccff", "ens:ecmwf_ifs025": "#a8f0c6", "ens:gem_global": "#fff3c4",
  };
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
    expand: false, // show each model's dot and the "By model" column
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
  // Compact value for the 16 daily columns: whole cm, "·" for trace amounts.
  function fmtDaily(cm) {
    if (cm === null || cm === undefined) return "–";
    const v = S.units.snow === "in" ? cm / 2.54 : cm;
    if (v < 0.5) return "·";
    return S.units.snow === "in" ? v.toFixed(1) : String(Math.round(v));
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

  // ---------- combining models
  // Median, low and high of the values that are present. Null when none are.
  function quantile(sorted, q) {
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (pos - lo);
  }
  function summarize(vals) {
    const v = vals.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
    if (!v.length) return null;
    return {
      med: quantile(v, 0.5), min: v[0], max: v[v.length - 1],
      p25: quantile(v, 0.25), p75: quantile(v, 0.75), n: v.length,
    };
  }
  // Agreement uses the middle half of the models (p25 to p75), so one outlier, or a
  // short-range model that stops early, cannot make the whole window look uncertain.
  // A floor of 2 cm stops tiny totals from reading as big disagreements.
  function agreement(s) {
    if (!s) return { label: "–", cls: "" };
    if (s.n < 2) return { label: "1 model", cls: "low" };
    const spread = (s.p75 - s.p25) / Math.max(s.med, 2);
    if (spread <= 0.3) return { label: "high", cls: "high" };
    if (spread <= 0.7) return { label: "medium", cls: "med" };
    return { label: "low", cls: "low" };
  }
  // Daily snow for the 16 forecast days at one elevation, one value per model.
  function dailyAll(level) {
    const models = availableModels();
    const byDate = {};
    for (const m of models) {
      byDate[m] = Object.fromEntries(S.latest.models[m].levels[level].days.map((d) => [d.date, d]));
    }
    const first = S.latest.models[models[0]].levels[level].days;
    return first.slice(1).map((d) => {
      const per = {};
      for (const m of models) {
        const row = byDate[m][d.date];
        per[m] = row ? row.calendar.snow : null;
      }
      return { date: d.date, per, s: summarize(Object.values(per)) };
    });
  }
  // Totals for the four windows at one elevation, one value per model.
  function totalsAll(level) {
    const models = availableModels();
    const out = {};
    for (const [k] of TOTALS) {
      const per = {};
      for (const m of models) per[m] = S.latest.models[m].levels[level].totals[k];
      out[k] = { per, s: summarize(Object.values(per)) };
    }
    return out;
  }

  // ---------- rendering
  function renderOverview() {
    const days = dailyAll(S.level);
    const models = availableModels();
    let max = 3;
    for (const d of days) {
      for (const m of models) if (d.per[m] !== null) max = Math.max(max, d.per[m]);
    }
    const H = 88; // track height, px
    const scale = H / max;
    const today = todayIso();
    $("overview-days").innerHTML = days.map((d, i) => {
      const s = d.s;
      const bar = s ? s.med * scale : 0;
      const range = s && s.n > 1
        ? `<span class="ov-range" style="bottom:${(s.min * scale).toFixed(1)}px;height:${((s.max - s.min) * scale).toFixed(1)}px"></span>`
        : "";
      const dots = !S.expand ? "" : models.map((m) => d.per[m] === null ? "" :
        `<span class="ov-dot" style="bottom:${(d.per[m] * scale - 3).toFixed(1)}px;background:${MODEL_COLOR[m] || "#aaa"}" ` +
        `title="${MODEL_NAME[m] || m}: ${fmtSnow(d.per[m])} ${unitSnow()}"></span>`).join("");
      const p = dayParts(d.date);
      const title = s ? `${p.wd} ${p.md}: estimate ${fmtSnow(s.med)} ${unitSnow()}, range ${fmtSnow(s.min)} to ${fmtSnow(s.max)}` : `${p.wd} ${p.md}`;
      return `<div class="ov-col${d.date === today ? " today" : ""}" data-idx="${i + 1}" role="button" tabindex="0" title="${esc(title)}">` +
        `<div class="ov-val">${s ? fmtDaily(s.med) : "–"}</div>` +
        `<div class="ov-track" style="height:${H}px"><span class="ov-bar" style="height:${bar.toFixed(1)}px"></span>${range}${dots}</div>` +
        `<div class="ov-day">${p.wd}<br>${p.md}</div></div>`;
    }).join("");
    for (const el of $("overview-days").querySelectorAll(".ov-col")) {
      el.addEventListener("click", () => scrollToDay(Number(el.dataset.idx)));
    }
  }

  function renderOverviewTotals() {
    const t = totalsAll(S.level);
    const models = availableModels();
    const head = `<thead><tr><th>Window</th><th>Estimate</th>${S.expand ? "<th>By model</th>" : ""}</tr></thead>`;
    const rows = TOTALS.map(([k, lab]) => {
      const r = t[k];
      const s = r.s;
      const ag = agreement(s);
      const range = s && s.n > 1 ? `${fmtSnow(s.min)} – ${fmtSnow(s.max)} ${unitSnow()}` : "";
      const per = models.map((m) =>
        `<span class="ov-per"><i style="background:${MODEL_COLOR[m] || "#aaa"}"></i>${MODEL_NAME[m] || m} ${fmtSnow(r.per[m])}</span>`).join("");
      return `<tr><th class="ov-win">${lab}<div><span class="chip ${ag.cls}">${ag.label} agreement</span></div></th>` +
        `<td><span class="ov-est">${s ? fmtSnow(s.med) : "–"}<span>${unitSnow()}</span></span>` +
        `<div class="dim">range ${range || "–"}</div></td>` +
        (S.expand ? `<td class="ov-models">${per}</td>` : "") + `</tr>`;
    }).join("");
    $("overview-totals").innerHTML = head + `<tbody>${rows}</tbody>`;
  }

  function renderLevelButtons() {
    $("level").innerHTML = LEVELS.map((l) =>
      `<button type="button" data-v="${l}" aria-pressed="${S.level === l}">${LEVEL_LABEL[l]} · ${fmtElev(modelObj().levels[l].elevation_m)}</button>`).join("");
    for (const b of $("level").querySelectorAll("button")) {
      b.addEventListener("click", () => {
        S.level = b.dataset.v;
        storeSet("snow.elev", S.level);
        renderOverview();
        renderOverviewTotals();
        renderLevelButtons();
        renderTable();
      });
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
      ["Wind km/h", (p) => p.wind === null ? "–" : `${arrowFor(p.dir)}${Math.round(p.wind)}<div class="dim">gust ${p.gust === null ? "–" : Math.round(p.gust)}</div>`],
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
      wrap.scrollTo({ left: Math.max(0, target.offsetLeft - 80), behavior: "smooth" });
    }
    $("table-section").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderNotes() {
    const items = [];
    const mo = modelObj();
    if (mo.unsupported && mo.unsupported.length) {
      items.push(`${esc(MODEL_NAME[S.model] || S.model)} does not provide: ${mo.unsupported.map(esc).join(", ")}. Those values show as “–”.`);
    }
    const missing = [S.latest.primary, ...(S.latest.compare || [])].filter((m) => !S.latest.models[m]);
    if (missing.length) items.push(`Not in this run: ${missing.map((m) => esc(MODEL_NAME[m] || m)).join(", ")}.`);
    // Longer windows disagree more; say so when the 16-day estimate is weak.
    const t16 = summarize(availableModels().map((m) => S.latest.models[m].levels[S.level].totals.snow_16d));
    if (agreement(t16).cls === "low") {
      items.push("The models disagree strongly over 16 days. Treat the 16-day figure as a rough range, not a forecast.");
    }
    // Models whose forecast stops before the 16-day window: their longer totals are left out.
    const lastDay = S.latest.models[S.latest.primary].levels.mid.days.at(-1).date + "T23:59";
    const ends = availableModels()
      .map((m) => [m, S.latest.models[m].horizon_local])
      .filter(([, h]) => h && h < lastDay)
      .map(([m, h]) => `${MODEL_NAME[m] || m} ${h.replace("T", " ")}`);
    if (ends.length) {
      items.push(`Some models stop before the 16-day window. Their last forecast hour: ${ends.map(esc).join(", ")}. Windows past that are left out for them.`);
    }
    if (availableModels().every((m) => S.latest.models[m].levels[S.level].totals.snow_16d === null)) {
      items.push("No model covers all 16 days, so the 16-day row is blank.");
    }
    const src = (S.status && S.status.sources && S.status.sources[S.resort.id]) || {};
    for (const [name, rec] of Object.entries(src)) {
      if (!rec.ok && name !== "forecast" && !name.startsWith("forecast:")) {
        items.push(`${esc(name)}: ${esc(rec.message || "no data")}`);
      }
    }
    items.push(`Model run time is not given by the Open-Meteo forecast API, so the issue time above is when this dashboard fetched the forecast.`);
    $("notes").innerHTML = `<details><summary><b>Notes</b> (${items.length})</summary>` +
      `<ul class="notes-list">` + items.map((i) => `<li>${i}</li>`).join("") + `</ul></details>`;
  }

  function renderFooter() {
    $("issued").textContent = `Forecast issued ${fmtStamp(S.latest.issued_utc)} · ${S.resort.name}`;
    $("updated").textContent = `Last data update: ${fmtStamp(S.status && S.status.updated_utc)}`;
  }

  function renderModelSelect(models) {
    $("model").innerHTML = models.map((m) =>
      `<option value="${esc(m)}">${esc(MODEL_NAME[m] || m)}${m === S.latest.primary ? " (primary)" : ""}</option>`).join("");
    $("model").value = S.model;
  }

  // Per-model detail is hidden until asked for, so the overview stays readable.
  function renderExpand() {
    $("ov-toggle").textContent = S.expand ? "Hide models" : "Show each model";
    $("ov-toggle").setAttribute("aria-expanded", String(S.expand));
    $("ov-legend").hidden = !S.expand;
    $("ov-legend").innerHTML = availableModels().map((m) =>
      `<span><i class="dot" style="background:${MODEL_COLOR[m] || "#aaa"}"></i>${esc(MODEL_NAME[m] || m)}</span>`).join("") +
      `<span><i class="dot" style="background:var(--muted)"></i>range</span>`;
  }
  function wireExpand() {
    $("ov-toggle").addEventListener("click", () => {
      S.expand = !S.expand;
      storeSet("snow.ovExpand", S.expand);
      renderExpand();
      renderOverview();
      renderOverviewTotals();
    });
  }

  function renderAll() {
    renderExpand();
    renderOverview();
    renderOverviewTotals();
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
    renderModelSelect(models);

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
      renderTable();
      renderNotes();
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
    // Key is new so that a level saved from an earlier visit does not override the mid default.
    S.expand = storeGet("snow.ovExpand", false) === true;
    S.level = storeGet("snow.elev", "mid");
    if (!LEVELS.includes(S.level)) S.level = "mid";
    wireControls();
    wireExpand();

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

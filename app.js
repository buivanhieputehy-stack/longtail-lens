/* LongTail Lens — Solana token risk & momentum screener with a decision log.
   Data: CoinGecko public API (keyless by default) + public Solana JSON-RPC (read-only).
   No wallet, no signing, no keys in code. Optional CoinGecko key lives only in localStorage. */
"use strict";

/* Deployment option: ?cg=<base> and ?rpc=<url> route API traffic through your own
   proxy (useful for self-hosting, CORS workarounds, or shared rate-limit management).
   Defaults are the public CoinGecko API and public Solana RPCs. */
const _params = new URLSearchParams(location.search);
const CG_BASE = _params.get("cg") || "https://api.coingecko.com/api/v3";
const RPC_FALLBACKS = ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"];
const CACHE_KEY = "ltl.markets.v1";
const CACHE_TTL_MS = 5 * 60 * 1000;
const WATCH_KEY = "ltl.watchlist.v1";
const LOG_KEY = "ltl.decisions.v1";
const KEY_KEY = "ltl.cgKey.v1";
const RPC_KEY = "ltl.rpc.v1";

const $ = (id) => document.getElementById(id);
const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));
const fmtUsd = (v) => {
  if (v == null || !isFinite(v)) return "—";
  if (Math.abs(v) >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
  if (Math.abs(v) >= 1e6) return "$" + (v / 1e6).toFixed(2) + "M";
  if (Math.abs(v) >= 1e3) return "$" + (v / 1e3).toFixed(1) + "K";
  if (Math.abs(v) >= 1) return "$" + v.toFixed(2);
  if (Math.abs(v) >= 0.01) return "$" + v.toFixed(4);
  return "$" + v.toPrecision(3);
};
const fmtPct = (v) => (v == null || !isFinite(v) ? "—" : (v > 0 ? "+" : "") + v.toFixed(2) + "%");
const fmtNum = (v) => (v == null || !isFinite(v) ? "—" : Number(v).toLocaleString("en-US"));

/* ---------- Scoring (formulas mirrored in Methodology) ---------- */
function scoreToken(c) {
  const volMcap = c.market_cap > 0 ? (c.total_volume || 0) / c.market_cap : 0;
  const liquidity = volMcap > 0 ? clamp(50 + 35 * Math.log10(volMcap / 0.05)) : 0;

  const p24 = c.price_change_percentage_24h ?? 0;
  const p7 = c.price_change_percentage_7d_in_currency ?? 0;
  const m24 = 50 + 50 * Math.tanh(p24 / 10);
  const m7 = 50 + 50 * Math.tanh(p7 / 25);
  const momentum = clamp(0.4 * m24 + 0.6 * m7);

  const spark = (c.sparkline_in_7d && c.sparkline_in_7d.price) || [];
  let dailyVolPct = 0;
  if (spark.length > 10) {
    const rets = [];
    for (let i = 1; i < spark.length; i++) {
      if (spark[i] > 0 && spark[i - 1] > 0) rets.push(Math.log(spark[i] / spark[i - 1]));
    }
    if (rets.length > 5) {
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
      // sparkline spacing: 168 hourly points over 7d; scale to daily
      const pointsPerDay = spark.length / 7;
      dailyVolPct = sd * 100 * Math.sqrt(Math.max(1, pointsPerDay));
    }
  }
  const volatilityRisk = clamp((dailyVolPct / 15) * 100);
  const sizeRisk = c.market_cap > 0 ? clamp(((9 - Math.log10(c.market_cap)) / 4) * 100) : 100;
  const drawdownRisk = clamp(-(c.ath_change_percentage ?? 0));
  let dilutionRatio = null;
  if (c.fully_diluted_valuation && c.market_cap) dilutionRatio = c.fully_diluted_valuation / c.market_cap;
  else if (c.total_supply && c.circulating_supply) dilutionRatio = c.total_supply / c.circulating_supply;
  const dilutionRisk = dilutionRatio ? clamp(((dilutionRatio - 1) / 2) * 100) : 25; // unknown supply = mild penalty, disclosed

  const risk = clamp(
    0.3 * volatilityRisk + 0.25 * (100 - liquidity) + 0.2 * sizeRisk + 0.15 * drawdownRisk + 0.1 * dilutionRisk
  );

  let signal = "Neutral", sigClass = "";
  if (momentum >= 60 && risk < 50) { signal = "Momentum ↑"; sigClass = "sig-hot"; }
  else if (momentum >= 60 && risk >= 70) { signal = "Hot but risky"; sigClass = "sig-risky"; }
  else if (momentum < 40 && risk >= 70) { signal = "Weak & risky"; sigClass = "sig-weak"; }

  return { volMcap, liquidity, momentum, risk, signal, sigClass, dailyVolPct,
           parts: { volatilityRisk, liquidityRisk: 100 - liquidity, sizeRisk, drawdownRisk, dilutionRisk, dilutionRatio } };
}

/* ---------- State ---------- */
let tokens = [];
let selectedId = null;
let sortKey = "mcap", sortDir = -1;
let usingSample = false;
const watchlist = new Set(JSON.parse(localStorage.getItem(WATCH_KEY) || "[]"));
let decisions = JSON.parse(localStorage.getItem(LOG_KEY) || "[]");
let pendingDecision = "research";

/* ---------- CoinGecko ---------- */
function cgHeaders() {
  const key = localStorage.getItem(KEY_KEY);
  return key ? { "x-cg-demo-api-key": key } : {};
}
async function fetchMarkets() {
  const url = `${CG_BASE}/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=100&page=1&sparkline=true&price_change_percentage=24h,7d`;
  const res = await fetch(url, { headers: cgHeaders() });
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}${res.status === 429 ? " (rate limited — wait a minute or add a free API key in Settings)" : ""}`);
  const data = await res.json();
  if (!Array.isArray(data) || !data.length) throw new Error("CoinGecko returned no market data");
  return data;
}
async function fetchMint(coinId) {
  const res = await fetch(`${CG_BASE}/coins/${encodeURIComponent(coinId)}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`, { headers: cgHeaders() });
  if (!res.ok) throw new Error(`CoinGecko /coins/${coinId} HTTP ${res.status}`);
  const d = await res.json();
  return (d.platforms && d.platforms.solana) || null;
}

async function loadMarkets(force = false) {
  setStatus("Loading live data…", "");
  try {
    let data = null, cachedAt = null;
    if (!force) {
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) {
        const c = JSON.parse(raw);
        if (Date.now() - c.at < CACHE_TTL_MS) { data = c.data; cachedAt = c.at; }
      }
    }
    if (!data) {
      data = await fetchMarkets();
      localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), data }));
      cachedAt = Date.now();
    }
    usingSample = false;
    tokens = data.map((c) => ({ ...c, s: scoreToken(c) }));
    const ageMin = Math.max(0, Math.round((Date.now() - cachedAt) / 60000));
    setStatus(`● Live CoinGecko data${ageMin ? ` (cached ${ageMin}m)` : ""} · ${tokens.length} tokens`, "pill-live");
    $("updatedAt").textContent = "Updated " + new Date(cachedAt).toLocaleTimeString();
    hideBanner();
  } catch (err) {
    // Honest fallback: real captured data, clearly labeled SAMPLE — never presented as live.
    const sample = window.LTL_SAMPLE;
    if (sample && sample.coins && sample.coins.length) {
      usingSample = true;
      tokens = sample.coins.map((c) => ({ ...c, s: scoreToken(c) }));
      setStatus("◐ SAMPLE data (API unreachable)", "pill-sample");
      showBanner(`Live CoinGecko data could not be loaded (${err.message}). Showing a real API snapshot captured ${new Date(sample.captured_at).toUTCString()}, clearly labeled SAMPLE. Press “Refresh data” to retry live.`);
    } else {
      setStatus("✕ Data unavailable", "pill-error");
      showBanner(`Could not load CoinGecko data: ${err.message}. Check your connection and press “Refresh data”.`);
      tokens = [];
    }
  }
  renderTable();
}

/* ---------- Solana RPC (read-only) ---------- */
async function rpc(method, params = []) {
  const custom = _params.get("rpc") || localStorage.getItem(RPC_KEY);
  const endpoints = custom ? [custom, ...RPC_FALLBACKS] : RPC_FALLBACKS;
  let lastErr = null;
  for (const url of endpoints) {
    for (let attempt = 0; attempt < 2; attempt++) { // one retry per endpoint — public RPCs are flaky
      try {
        const res = await fetch(url, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        const j = await res.json();
        if (j.error) throw new Error(j.error.message || "RPC error");
        $("solRpc").textContent = new URL(url).hostname;
        return j.result;
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 600));
      }
    }
  }
  throw lastErr || new Error("All RPC endpoints failed");
}
async function loadSolana() {
  // Each stat settles independently — one failing method must not blank the strip.
  const [slotR, epochR, samplesR] = await Promise.allSettled([
    rpc("getSlot"), rpc("getEpochInfo"), rpc("getRecentPerformanceSamples", [4]),
  ]);
  if (slotR.status === "fulfilled") $("solSlot").textContent = fmtNum(slotR.value);
  else if (epochR.status === "fulfilled") $("solSlot").textContent = fmtNum(epochR.value.absoluteSlot);
  if (epochR.status === "fulfilled") {
    $("solEpoch").textContent = fmtNum(epochR.value.epoch);
    $("solEpochProgress").textContent = ((epochR.value.slotIndex / epochR.value.slotsInEpoch) * 100).toFixed(1) + "%";
  }
  if (samplesR.status === "fulfilled" && samplesR.value && samplesR.value.length) {
    const tps = samplesR.value.reduce((a, s) => a + s.numTransactions / s.samplePeriodSecs, 0) / samplesR.value.length;
    $("solTps").textContent = fmtNum(Math.round(tps));
  }
  if (slotR.status !== "fulfilled" && epochR.status !== "fulfilled" && samplesR.status !== "fulfilled") {
    $("solSlot").textContent = "unavailable";
    $("solRpc").textContent = "RPC unreachable";
  }
}

/* ---------- Rendering ---------- */
function setStatus(text, cls) { const el = $("dataStatus"); el.textContent = text; el.className = "pill " + cls; }
function showBanner(msg) { const b = $("banner"); b.textContent = msg; b.classList.remove("hidden"); }
function hideBanner() { $("banner").classList.add("hidden"); }
function scoreClass(v, invert = false) {
  const good = invert ? v < 40 : v >= 65;
  const bad = invert ? v >= 70 : v < 35;
  return good ? "score-good" : bad ? "score-bad" : "score-mid";
}
function filtered() {
  const q = $("searchInput").value.trim().toLowerCase();
  const uni = $("universeSelect").value;
  const rMax = +$("riskMax").value, mMin = +$("momMin").value, lMin = +$("liqMin").value;
  const hideStables = $("hideStables").checked;
  return tokens.filter((t) => {
    // Stablecoin heuristic (disclosed): price within 2% of $1 and 7d move under 2%.
    if (hideStables && Math.abs((t.current_price || 0) - 1) < 0.02 && Math.abs(t.price_change_percentage_7d_in_currency ?? 99) < 2) return false;
    if (q && !(t.name.toLowerCase().includes(q) || t.symbol.toLowerCase().includes(q))) return false;
    if (uni === "longtail" && !(t.market_cap < 5e8)) return false;
    if (uni === "micro" && !(t.market_cap < 5e7)) return false;
    if (uni === "watchlist" && !watchlist.has(t.id)) return false;
    if (t.s.risk > rMax || t.s.momentum < mMin || t.s.liquidity < lMin) return false;
    return true;
  });
}
const SORT_GET = {
  watch: (t) => (watchlist.has(t.id) ? 1 : 0), rank: (t) => t.market_cap_rank || 9999,
  name: (t) => t.name.toLowerCase(), price: (t) => t.current_price || 0, mcap: (t) => t.market_cap || 0,
  p24: (t) => t.price_change_percentage_24h ?? -1e9, p7: (t) => t.price_change_percentage_7d_in_currency ?? -1e9,
  volmcap: (t) => t.s.volMcap, liquidity: (t) => t.s.liquidity, momentum: (t) => t.s.momentum,
  risk: (t) => t.s.risk, signal: (t) => t.s.signal,
};
function renderTable() {
  const rows = filtered().sort((a, b) => {
    const va = SORT_GET[sortKey](a), vb = SORT_GET[sortKey](b);
    return (va < vb ? -1 : va > vb ? 1 : 0) * sortDir;
  });
  document.querySelectorAll("th[data-sort]").forEach((th) => {
    th.classList.toggle("sorted", th.dataset.sort === sortKey);
    th.textContent = th.textContent.replace(/ [▲▼]$/, "") + (th.dataset.sort === sortKey ? (sortDir === 1 ? " ▲" : " ▼") : "");
  });
  $("tokenRows").innerHTML = rows.map((t) => `
    <tr data-id="${t.id}" class="${t.id === selectedId ? "selected" : ""}">
      <td><button class="star ${watchlist.has(t.id) ? "on" : ""}" data-star="${t.id}" title="Toggle watchlist">★</button></td>
      <td>${t.market_cap_rank ?? "—"}</td>
      <td><span class="token-cell">${t.image ? `<img src="${t.image}" alt="" loading="lazy" onerror="this.style.display='none'">` : ""}<span>${t.name} <span class="sym">${t.symbol}</span></span></span></td>
      <td class="num">${fmtUsd(t.current_price)}</td>
      <td class="num">${fmtUsd(t.market_cap)}</td>
      <td class="num ${t.price_change_percentage_24h >= 0 ? "pos" : "neg"}">${fmtPct(t.price_change_percentage_24h)}</td>
      <td class="num ${t.price_change_percentage_7d_in_currency >= 0 ? "pos" : "neg"}">${fmtPct(t.price_change_percentage_7d_in_currency)}</td>
      <td class="num">${t.s.volMcap.toFixed(3)}</td>
      <td class="num"><span class="score ${scoreClass(t.s.liquidity)}">${Math.round(t.s.liquidity)}</span></td>
      <td class="num"><span class="score ${scoreClass(t.s.momentum)}">${Math.round(t.s.momentum)}</span></td>
      <td class="num"><span class="score ${scoreClass(t.s.risk, true)}">${Math.round(t.s.risk)}</span></td>
      <td><span class="sig ${t.s.sigClass}">${t.s.signal}</span></td>
    </tr>`).join("");
  $("emptyState").classList.toggle("hidden", rows.length > 0);
  document.querySelectorAll("#tokenRows tr").forEach((tr) => tr.addEventListener("click", (e) => {
    if (e.target.dataset.star) return;
    selectToken(tr.dataset.id);
  }));
  document.querySelectorAll("[data-star]").forEach((b) => b.addEventListener("click", () => {
    const id = b.dataset.star;
    watchlist.has(id) ? watchlist.delete(id) : watchlist.add(id);
    localStorage.setItem(WATCH_KEY, JSON.stringify([...watchlist]));
    renderTable();
  }));
}

function drawSpark(canvas, prices) {
  const ctx = canvas.getContext("2d");
  const w = canvas.width = canvas.clientWidth * 2, h = canvas.height = 260;
  if (!prices || prices.length < 2) { ctx.fillStyle = "#9fb0d0"; ctx.font = "24px system-ui"; ctx.fillText("No sparkline data", 20, 40); return; }
  const min = Math.min(...prices), max = Math.max(...prices), range = max - min || 1;
  const up = prices[prices.length - 1] >= prices[0];
  ctx.strokeStyle = up ? "#3ddc97" : "#ff6b6b"; ctx.lineWidth = 3; ctx.beginPath();
  prices.forEach((p, i) => {
    const x = (i / (prices.length - 1)) * (w - 16) + 8;
    const y = h - 14 - ((p - min) / range) * (h - 28);
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  });
  ctx.stroke();
  ctx.fillStyle = "#9fb0d0"; ctx.font = "20px system-ui";
  ctx.fillText("7d high " + fmtUsd(max), 10, 24);
  ctx.fillText("7d low " + fmtUsd(min), 10, h - 10);
}

function bar(label, value, risk = false) {
  return `<div class="bar-row"><span>${label}</span><span class="bar ${risk ? "risk" : ""}"><i style="width:${clamp(value)}%"></i></span><span>${Math.round(value)}</span></div>`;
}

function selectToken(id) {
  selectedId = id;
  renderTable();
  const t = tokens.find((x) => x.id === id);
  if (!t) return;
  $("dName").textContent = `${t.name} (${t.symbol.toUpperCase()})`;
  $("drawerBody").innerHTML = `
    <canvas class="spark" id="sparkCanvas"></canvas>
    <dl class="kv">
      <dt>Price</dt><dd>${fmtUsd(t.current_price)}</dd>
      <dt>Market cap (rank ${t.market_cap_rank ?? "—"})</dt><dd>${fmtUsd(t.market_cap)}</dd>
      <dt>24h volume</dt><dd>${fmtUsd(t.total_volume)}</dd>
      <dt>Vol / Mcap</dt><dd>${t.s.volMcap.toFixed(3)}</dd>
      <dt>24h / 7d change</dt><dd>${fmtPct(t.price_change_percentage_24h)} / ${fmtPct(t.price_change_percentage_7d_in_currency)}</dd>
      <dt>From ATH</dt><dd>${fmtPct(t.ath_change_percentage)} (ATH ${fmtUsd(t.ath)})</dd>
      <dt>Daily volatility (7d)</dt><dd>${t.s.dailyVolPct.toFixed(2)}%</dd>
      <dt>Circulating supply</dt><dd>${fmtNum(Math.round(t.circulating_supply || 0))}</dd>
    </dl>
    <h3>Scores</h3>
    ${bar("Momentum", t.s.momentum)}${bar("Liquidity", t.s.liquidity)}${bar("Risk (total)", t.s.risk, true)}
    <h3 style="margin-top:12px">Risk components</h3>
    ${bar("Volatility", t.s.parts.volatilityRisk, true)}${bar("Illiquidity", t.s.parts.liquidityRisk, true)}
    ${bar("Small size", t.s.parts.sizeRisk, true)}${bar("ATH drawdown", t.s.parts.drawdownRisk, true)}
    ${bar("Dilution", t.s.parts.dilutionRisk, true)}
    <p class="muted small">Signal: <span class="sig ${t.s.sigClass}">${t.s.signal}</span> · Formulas in <a href="#methodology">Methodology</a>.</p>
    <div class="chain-box" id="chainBox">
      <strong>Check on Solana</strong>
      <p class="muted" id="chainStatus">Resolving Solana mint via CoinGecko…</p>
      <div class="decision-btns">
        <input id="mintInput" type="text" placeholder="…or paste a mint address" style="flex:1;min-width:180px">
        <button class="btn small" id="mintCheckBtn" type="button">Check mint</button>
      </div>
      <div id="chainResult"></div>
    </div>
    <form class="decision-form" id="decisionForm">
      <h3>Record your decision</h3>
      <div class="decision-btns">
        ${["watch", "research", "avoid"].map((d) => `<button type="button" class="dbtn ${d === pendingDecision ? "active" : ""}" data-decision="${d}">${d === "watch" ? "👀 Watch" : d === "research" ? "🔍 Research" : "⛔ Avoid"}</button>`).join("")}
      </div>
      <textarea id="decisionNote" rows="3" placeholder="Why? e.g. momentum strong but FDV 4× mcap — recheck after unlock…"></textarea>
      <button class="btn" type="submit">Save to decision log</button>
    </form>`;
  drawSpark($("sparkCanvas"), (t.sparkline_in_7d || {}).price);
  document.querySelectorAll("[data-decision]").forEach((b) => b.addEventListener("click", () => {
    pendingDecision = b.dataset.decision;
    document.querySelectorAll("[data-decision]").forEach((x) => x.classList.toggle("active", x === b));
  }));
  $("decisionForm").addEventListener("submit", (e) => {
    e.preventDefault();
    decisions.unshift({
      tokenId: t.id, symbol: t.symbol.toUpperCase(), name: t.name, decision: pendingDecision,
      note: $("decisionNote").value.trim(), ts: new Date().toISOString(),
      price: t.current_price, risk: Math.round(t.s.risk), momentum: Math.round(t.s.momentum),
      liquidity: Math.round(t.s.liquidity), dataMode: usingSample ? "sample" : "live",
    });
    localStorage.setItem(LOG_KEY, JSON.stringify(decisions));
    watchlist.add(t.id); localStorage.setItem(WATCH_KEY, JSON.stringify([...watchlist]));
    renderLog(); renderTable();
    $("decisionLog").scrollIntoView({ behavior: "smooth" });
  });
  $("mintCheckBtn").addEventListener("click", () => {
    const m = $("mintInput").value.trim();
    if (m) checkMint(m, t);
  });
  // Auto-resolve mint from CoinGecko platforms, then verify supply on-chain.
  (async () => {
    try {
      const mint = await fetchMint(t.id);
      if (!mint) { $("chainStatus").textContent = "CoinGecko lists no Solana mint for this token (native or bridged asset). Paste a mint to check manually."; return; }
      $("mintInput").value = mint;
      await checkMint(mint, t);
    } catch (e) {
      $("chainStatus").textContent = "Mint lookup failed: " + e.message + " — paste a mint manually.";
    }
  })();
}

async function checkMint(mint, t) {
  const status = $("chainStatus"), out = $("chainResult");
  status.textContent = "Querying Solana RPC (getAccountInfo + getTokenSupply)…";
  try {
    // getAccountInfo (jsonParsed) on the mint returns supply, decimals and the
    // mint/freeze authorities. getTokenSupply is tried too, but some public RPCs
    // gate it — the parsed mint account is the reliable source.
    const acct = await rpc("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
    if (!acct || !acct.value) throw new Error("mint account not found on Solana mainnet");
    const parsed = acct.value.data && acct.value.data.parsed;
    const info = parsed && parsed.info;
    let onchain = null, decimals = null, slot = acct.context.slot;
    if (info && info.supply != null) {
      decimals = info.decimals;
      onchain = Number(info.supply) / 10 ** decimals;
    } else {
      const supply = await rpc("getTokenSupply", [mint]);
      onchain = supply.value.uiAmount; decimals = supply.value.decimals; slot = supply.context.slot;
    }
    const cgTotal = t ? (t.total_supply || t.circulating_supply) : null;
    let verdict = "";
    if (cgTotal && onchain) {
      const diffPct = Math.abs(onchain - cgTotal) / cgTotal * 100;
      verdict = diffPct < 2
        ? `<span class="ok">✓ On-chain supply matches CoinGecko within ${diffPct.toFixed(2)}%</span>`
        : `<span class="warn">⚠ On-chain supply differs from CoinGecko by ${diffPct.toFixed(1)}% — investigate (bridged supply, stale listing, or wrong mint).</span>`;
    }
    const mintAuth = info ? info.mintAuthority : null;
    const freezeAuth = info ? info.freezeAuthority : null;
    const authLine = info
      ? `<dt>Mint authority</dt><dd>${mintAuth ? `<span class="warn">active — supply can be inflated</span>` : `<span class="ok">renounced (null)</span>`}</dd>
         <dt>Freeze authority</dt><dd>${freezeAuth ? `<span class="warn">active — accounts can be frozen</span>` : `<span class="ok">renounced (null)</span>`}</dd>`
      : "";
    out.innerHTML = `
      <dl class="kv">
        <dt>Mint</dt><dd class="mono small">${mint}</dd>
        <dt>On-chain supply</dt><dd>${fmtNum(Math.round(onchain))}</dd>
        <dt>Decimals</dt><dd>${decimals}</dd>
        <dt>CoinGecko supply</dt><dd>${cgTotal ? fmtNum(Math.round(cgTotal)) : "—"}</dd>
        ${authLine}
        <dt>Owner program</dt><dd class="mono small">${acct.value.owner}</dd>
        <dt>At slot</dt><dd>${fmtNum(slot)}</dd>
      </dl>${verdict}
      <p class="small"><a href="https://solscan.io/token/${mint}" target="_blank" rel="noopener">View on Solscan ↗</a></p>`;
    status.textContent = "On-chain check complete (read-only).";
  } catch (e) {
    status.textContent = "RPC check failed: " + e.message;
    out.innerHTML = "";
  }
}

/* ---------- Decision log ---------- */
function renderLog() {
  const box = $("logEntries");
  if (!decisions.length) { box.innerHTML = `<p class="muted">No decisions yet. Open a token and record your first call — future-you will grade it.</p>`; return; }
  box.innerHTML = decisions.map((d, i) => `
    <div class="log-entry">
      <span class="tag tag-${d.decision}">${d.decision}</span>
      <strong>${d.name} (${d.symbol})</strong>
      <span class="meta">· ${new Date(d.ts).toLocaleString()} · price ${fmtUsd(d.price)} · risk ${d.risk} · momentum ${d.momentum} · liquidity ${d.liquidity}${d.dataMode === "sample" ? " · (sample data)" : ""}</span>
      ${d.note ? `<p style="margin:6px 0 0">${d.note.replace(/</g, "&lt;")}</p>` : ""}
      <p style="margin:6px 0 0"><button class="btn btn-ghost small" data-del="${i}" type="button">Delete</button></p>
    </div>`).join("");
  box.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => {
    decisions.splice(+b.dataset.del, 1);
    localStorage.setItem(LOG_KEY, JSON.stringify(decisions));
    renderLog();
  }));
}
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------- Wire up ---------- */
document.querySelectorAll("th[data-sort]").forEach((th) => th.addEventListener("click", () => {
  const k = th.dataset.sort;
  if (sortKey === k) sortDir *= -1; else { sortKey = k; sortDir = k === "name" || k === "rank" ? 1 : -1; }
  renderTable();
}));
["searchInput", "universeSelect", "riskMax", "momMin", "liqMin", "hideStables"].forEach((id) =>
  $(id).addEventListener("input", () => {
    $("riskMaxVal").textContent = $("riskMax").value;
    $("momMinVal").textContent = $("momMin").value;
    $("liqMinVal").textContent = $("liqMin").value;
    renderTable();
  }));
$("refreshBtn").addEventListener("click", () => { loadMarkets(true); loadSolana(); });
$("drawerClose").addEventListener("click", () => {
  selectedId = null; renderTable();
  $("dName").textContent = "Select a token";
  $("drawerBody").innerHTML = `<p class="muted">Pick any row to see its 7-day chart, every score component, a live on-chain supply check on Solana, and to record your decision.</p>`;
});
$("exportJson").addEventListener("click", () => download("longtail-lens-decisions.json", JSON.stringify(decisions, null, 2), "application/json"));
$("exportMd").addEventListener("click", () => {
  const md = "# LongTail Lens — decision log\n\nExported " + new Date().toISOString() + "\n\n" +
    decisions.map((d) => `## ${d.symbol} — ${d.decision}\n- When: ${d.ts}\n- Price: ${fmtUsd(d.price)} · Risk ${d.risk} · Momentum ${d.momentum} · Liquidity ${d.liquidity}\n- Note: ${d.note || "(none)"}\n`).join("\n");
  download("longtail-lens-decisions.md", md, "text/markdown");
});
$("clearLog").addEventListener("click", () => {
  if (confirm("Delete all decision-log entries? Export first if you want to keep them.")) {
    decisions = []; localStorage.setItem(LOG_KEY, "[]"); renderLog();
  }
});
$("settingsBtn").addEventListener("click", () => {
  $("apiKeyInput").value = localStorage.getItem(KEY_KEY) || "";
  $("rpcInput").value = localStorage.getItem(RPC_KEY) || "";
  $("settingsModal").classList.remove("hidden");
});
$("settingsClose").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
$("settingsSave").addEventListener("click", () => {
  const k = $("apiKeyInput").value.trim(), r = $("rpcInput").value.trim();
  k ? localStorage.setItem(KEY_KEY, k) : localStorage.removeItem(KEY_KEY);
  r ? localStorage.setItem(RPC_KEY, r) : localStorage.removeItem(RPC_KEY);
  $("settingsModal").classList.add("hidden");
  loadMarkets(true); loadSolana();
});

loadMarkets();
loadSolana();
renderLog();
setInterval(loadSolana, 30000);

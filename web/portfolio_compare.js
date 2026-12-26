(() => {
  "use strict";

  const publicKeys = ["tab", "region", "sigungu", "sigungus", "year", "round", "month", "budae", "field", "mode", "maxMin", "compare", "limit", "only2027", "startDate", "seonBokMu"];
  const storageKey = "gongikmap.bookmarks.v1";
  const FORBIDDEN_PROTO_KEYS = ["__proto__", "constructor", "prototype"];
  const MAX_BOOKMARK_STORAGE_BYTES = 64 * 1024;
  const MAX_BOOKMARK_SCAN = 200;
  const MAX_BOOKMARK_NAME_CHARS = 256;
  const MAX_BOOKMARK_TYPE_CHARS = 128;
  const positive = n => Number.isSafeInteger(n) && n > 0;
  const isSafeLabel = (v, maxLen) => typeof v === "string" && v.length <= maxLen && !/[\u0000-\u001f\u007f]/.test(v);
  const hasForbiddenOwnKey = obj => FORBIDDEN_PROTO_KEYS.some(key => Object.hasOwn(obj, key));
  const isQuotaError = err => Boolean(err && (err.name === "QuotaExceededError" || err.name === "NS_ERROR_DOM_QUOTA_REACHED" || err.code === 22 || err.code === 1014));

  function sanitizeBookmarks(list) {
    const byCode = new Map();
    if (!Array.isArray(list)) return [];
    let scanned = 0;
    for (const item of list) {
      if (scanned++ >= MAX_BOOKMARK_SCAN) break;
      if (!item || typeof item !== "object" || Array.isArray(item) || hasForbiddenOwnKey(item)) continue;
      if (!Object.hasOwn(item, "institutionCode") || !Object.hasOwn(item, "sigunguCode") || !Object.hasOwn(item, "name") || !Object.hasOwn(item, "type")) continue;
      const {institutionCode, sigunguCode, name, type} = item;
      if (!positive(institutionCode) || !positive(sigunguCode) || sigunguCode > 4294967295) continue;
      if (!isSafeLabel(name, MAX_BOOKMARK_NAME_CHARS) || !isSafeLabel(type, MAX_BOOKMARK_TYPE_CHARS)) continue;
      byCode.set(institutionCode, {institutionCode, sigunguCode, name, type});
      if (byCode.size === 20) break;
    }
    return [...byCode.values()];
  }

  function readBookmarksFrom(storage) {
    if (!storage || typeof storage.getItem !== "function") return [];
    let raw;
    try {
      raw = storage.getItem(storageKey);
    } catch {
      return [];
    }
    if (typeof raw !== "string" || !raw) return [];
    if (raw.length > MAX_BOOKMARK_STORAGE_BYTES) {
      try { storage.removeItem?.(storageKey); } catch {}
      return [];
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      try { storage.removeItem?.(storageKey); } catch {}
      return [];
    }
    if (!Array.isArray(parsed)) {
      try { storage.removeItem?.(storageKey); } catch {}
      return [];
    }
    const safe = sanitizeBookmarks(parsed);
    const normalized = JSON.stringify(safe);
    if (raw !== normalized) {
      try { storage.setItem?.(storageKey, normalized); } catch {}
    }
    return safe;
  }

  function saveBookmarksTo(storage, items) {
    const safe = sanitizeBookmarks(items);
    if (!storage || typeof storage.setItem !== "function") {
      return {bookmarks: safe, ok: false, quotaExceeded: false};
    }
    try {
      storage.setItem(storageKey, JSON.stringify(safe));
      return {bookmarks: safe, ok: true, quotaExceeded: false};
    } catch (err) {
      return {bookmarks: safe, ok: false, quotaExceeded: isQuotaError(err)};
    }
  }

  function buildShareUrl(publicState = {}) {
    const url = new URL(window.location.origin);
    url.pathname = window.location.pathname;
    if (!publicState || typeof publicState !== "object") return url.href;
    for (const key of publicKeys) {
      if (!Object.hasOwn(publicState, key)) continue;
      const v = publicState[key];
      if (v != null && v !== "") url.searchParams.set(key, String(v));
    }
    return url.href;
  }

  function csvCell(value) {
    let str = String(value ?? "");
    if (typeof value === "string" && (/^[\u0000-\u0020\s\uFEFF]*[=+\-@]/.test(str) || /^[\t\r]/.test(str))) str = "'" + str;
    str = str.replace(/\r\n|\r|\n/g, "\n");
    return /[",\n]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
  }

  function formatCsv(headers, rows) {
    return "\uFEFF" + [headers, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n");
  }

  function exportCsv(filename, headers, rows) {
    const url = URL.createObjectURL(new Blob([formatCsv(headers, rows)], {type: "text/csv;charset=utf-8"}));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function sharedTargets(raw) {
    if (!raw) return { targets: [], reason: null };
    const values = raw.split(",");
    if (values.length > 20) return { targets: [], reason: "too_many" };
    const list = [];
    for (const v of values) {
      if (!/^\d+:\d+$/.test(v)) return { targets: [], reason: "format" };
      const [sigunguCode, institutionCode] = v.split(":").map(Number);
      if (!positive(sigunguCode) || sigunguCode > 4294967295 || !positive(institutionCode)) {
        return { targets: [], reason: "format" };
      }
      list.push({sigunguCode, institutionCode, name: String(institutionCode), type: ""});
    }
    return { targets: sanitizeBookmarks(list), reason: null };
  }

  function safeHttpUrl(rawUrl, allowedHosts = null) {
    if (typeof rawUrl !== "string") return null;
    const trimmed = rawUrl.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
      if (parsed.username || parsed.password) return null;
      if (Array.isArray(allowedHosts) && !allowedHosts.includes(parsed.hostname)) return null;
      return parsed.href;
    } catch {
      return null;
    }
  }

  function truncateWellFormed(raw, maxCodeUnits) {
    let out = "";
    for (let i = 0; i < raw.length && out.length < maxCodeUnits; i++) {
      const code = raw.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (out.length + 2 > maxCodeUnits) break;
          out += raw[i] + raw[i + 1];
          i++;
        } else {
          out += "\uFFFD";
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        out += "\uFFFD";
      } else {
        out += raw[i];
      }
    }
    return out;
  }

  function kakaoMapSearchUrl(address, name) {
    const cleanAddr = String(address ?? "").split("*")[0].trim();
    const query = truncateWellFormed(cleanAddr || String(name ?? "").trim(), 256);
    if (!query) return null;
    return safeHttpUrl("https://map.kakao.com/link/search/" + encodeURIComponent(query), ["map.kakao.com"]);
  }

  window.gongikPortfolio = {onSelect: renderDistricts, bookmarkButton, sanitizeBookmarks, readBookmarksFrom, saveBookmarksTo, sharedTargets, buildShareUrl, copyShareUrl, restoreFromUrl, exportCsv, formatCsv, csvCell, safeHttpUrl, kakaoMapSearchUrl};
  if (typeof document === "undefined") return;

  const id = key => document.getElementById(key);
  const dialog = id("compare-dialog");
  const district = id("sigungu-select");
  const origin = id("address-input");
  const panel = id("portfolio-panel");
  const monthInputs = () => [...id("portfolio-months").querySelectorAll("input")];
  const districts = new Map();
  let bookmarks = readBookmarks();
  let viewTargets = null;
  let comparisonRequest;
  let portfolioRequest;
  let lastPortfolio;
  let restored = false;
  let compareRestored = false;
  let lastCompareTrigger = null;

  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(label, run, className = "secondary-action") {
    const b = el("button", label, className);
    b.type = "button";
    b.addEventListener("click", run);
    return b;
  }

  function readBookmarks() {
    return readBookmarksFrom(typeof localStorage === "undefined" ? null : localStorage);
  }

  function saveBookmarks(items) {
    const result = saveBookmarksTo(typeof localStorage === "undefined" ? null : localStorage, items);
    bookmarks = result.bookmarks;
    if (!result.ok) {
      id("bookmark-status").textContent = result.quotaExceeded
        ? "브라우저 저장소 용량이 가득 차 이번 방문 동안만 보관합니다."
        : "브라우저 저장소를 사용할 수 없어 이번 방문 동안만 보관합니다.";
    }
    syncBookmarks();
  }

  function paintBookmark(b) {
    const on = bookmarks.some(i => i.institutionCode === Number(b.dataset.code));
    b.setAttribute("aria-pressed", String(on));
    b.setAttribute("aria-label", b.dataset.name + (on ? " 찜 해제" : " 찜"));
    b.textContent = on ? "★ 찜 해제" : "☆ 찜";
    b.disabled = !on && bookmarks.length >= 20;
    b.title = b.disabled ? "관심 기관은 최대 20곳까지 보관할 수 있습니다." : "";
  }

  function syncBookmarks() {
    id("compare-open").textContent = "★ 관심 기관 비교함 (" + bookmarks.length + ")";
    document.querySelectorAll(".bookmark-btn[data-code]").forEach(paintBookmark);
  }

  function bookmarkButton(item) {
    const [entry] = sanitizeBookmarks([item]);
    const b = button("☆ 찜", () => {
      const saved = bookmarks.some(i => i.institutionCode === entry.institutionCode);
      saveBookmarks(saved ? bookmarks.filter(i => i.institutionCode !== entry.institutionCode) : [...bookmarks, entry]);
      if (dialog.open && viewTargets == null) loadComparison();
    }, "bookmark-btn secondary-action");
    if (!entry) {
      b.disabled = true;
      b.setAttribute("aria-pressed", "false");
      return b;
    }
    b.dataset.code = entry.institutionCode;
    b.dataset.name = entry.name;
    paintBookmark(b);
    return b;
  }

  const {requestJson} = window.gongikApi;

  function publicState() {
    const tab = document.querySelector('.view-tabs [aria-selected="true"]')?.id.replace(/-tab$/, "") || "commute";
    const base = {tab, region: id("region-select").value, sigungu: district.value};
    if (tab === "portfolio") return {...base,
      sigungus: [...districts.keys()].join(","), round: id("portfolio-round").value,
      month: monthInputs().filter(m => m.checked).map(m => m.value).join(","), maxMin: id("portfolio-limit").value};
    if (tab === "zone") return {...base, ...window.gongikZoneMap.getState()};
    if (tab === "competition") return {...base, ...window.competition.getState()};
    const commute = window.gongikCommute?.getState?.() || {};
    return {...base, ...commute, field: commute.serviceField ?? commute.field};
  }

  async function copyShareUrl(state = dialog.open ? {...publicState(), compare: targetCsv(currentTargets())} : publicState()) {
    const url = buildShareUrl(state);
    const host = dialog.open ? dialog : id("compare-open").parentNode;
    host.querySelector(".share-feedback")?.remove();
    const msg = el("div", null, "share-feedback");
    msg.setAttribute("role", "status");
    host.append(msg);
    try {
      await navigator.clipboard.writeText(url);
      msg.textContent = "공개 조건 링크를 복사했습니다.";
    } catch {
      const input = el("input");
      input.readOnly = true;
      input.value = url;
      input.setAttribute("aria-label", "복사할 공개 링크");
      msg.append(el("span", "링크를 선택해 복사하세요. "), input);
      input.focus();
      input.select();
    }
    return url;
  }

  function selectValue(control, value) {
    if (!control || value == null) return;
    if (control.options && ![...control.options].some(o => o.value === value)) return;
    control.value = value;
  }

  function restoreFromUrl(directory = []) {
    const params = new URLSearchParams(window.location.search);
    const state = Object.fromEntries(publicKeys.filter(k => params.has(k)).map(k => [k, params.get(k)]));
    if (!["commute", "competition", "zone", "portfolio"].includes(state.tab)) delete state.tab;
    if (directory.length > 0 && !restored) {
      restored = true;
      const region = id("region-select");
      const targetRegion = directory.find(d => String(d.code) === state.sigungu)?.region || state.region;
      const prevRegion = region.value;
      selectValue(region, targetRegion);
      if (region.value !== prevRegion) {
        region.dispatchEvent(new Event("change", {bubbles: true}));
      }
      const prevDistrict = district.value;
      selectValue(district, state.sigungu);
      if (district.value !== prevDistrict) renderDistricts();
      let portfolioCapNotice = "";
      if (state.tab === "portfolio") {
        const rawList = state.sigungus ? state.sigungus.split(",").filter(Boolean) : [];
        if (rawList.length > 0 && rawList.every(s => /^\d+$/.test(s) && positive(Number(s)) && Number(s) <= 4294967295)) {
          const list = [...new Set(rawList)];
          districts.clear();
          for (const s of list.slice(0, 5)) {
            districts.set(s, directory.find(d => String(d.code) === s)?.name || [...district.options].find(o => o.value === s)?.textContent || s);
          }
          renderDistricts();
          if (list.length > 5) {
            portfolioCapNotice = "공유 링크의 분석 지역은 최대 5곳까지 지원되어 앞의 5곳만 반영했습니다.";
          }
        }
        selectValue(id("portfolio-round"), state.round);
        selectValue(id("portfolio-limit"), state.maxMin);
        const months = (state.month || "").split(",");
        monthInputs().forEach(m => { m.checked = months.includes(m.value); });
      } else if (state.tab === "competition") {
        window.competition.applyPublicState(state);
      } else if (state.tab === "zone") {
        window.gongikZoneMap.applyPublicState(state, directory);
      } else if (Object.keys(state).length) {
        window.gongikCommute?.applyPublicState?.(state.field ? {...state, serviceField: state.field} : state);
      }
      if (state.tab) window.gongikTabs.selectTabById(state.tab + "-tab");
      if (portfolioCapNotice) {
        const pStatus = id("portfolio-status");
        pStatus.setAttribute("role", "status");
        pStatus.className = "status";
        pStatus.textContent = portfolioCapNotice;
      }
    }
    if (state.compare && !compareRestored) {
      compareRestored = true;
      const { targets: shared, reason } = sharedTargets(state.compare);
      openCompare(shared);
      if (!shared.length) {
        id("compare-status").textContent = reason === "too_many"
          ? "비교 링크는 최대 20개 기관까지 지원합니다."
          : "비교 링크의 기관 코드 형식을 확인해 주세요.";
      }
    }
  }

  function historyButton(item) {
    const b = window.competition.institutionButton(item.institutionCode, item.name + " · 이력 보기", item.name);
    b.setAttribute("aria-label", item.name + " 모집 이력 보기");
    return b;
  }

  function routeButton(item) {
    if (origin.value.trim() && window.gongikZoneMap?.openRouteDetail) {
      const b = button("경로·지도", () =>
        window.gongikZoneMap.openRouteDetail({address: origin.value.trim(), sigungu: item.sigunguCode, code: item.institutionCode,
          name: item.name, instAddress: item.address, workplaceNote: item.workplaceNote}));
      b.setAttribute("aria-haspopup", "dialog");
      return b;
    }
    const href = kakaoMapSearchUrl(item.address, item.name);
    if (!href) {
      const disabled = button("경로·지도", () => {});
      disabled.disabled = true;
      return disabled;
    }
    const link = el("a", "경로·지도", "secondary-action");
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("aria-label", (item.name || "기관") + " 카카오맵에서 보기 (새 창)");
    return link;
  }

  const lookupReason = reason => {
    const map = window.gongikZoneMap?.reasons;
    return map && typeof reason === "string" && Object.hasOwn(map, reason) ? map[reason] : "미확인";
  };
  const minutes = (r, reason) => r != null
    ? r.minutes.toFixed(0) + "분"
    : lookupReason(reason);
  const rate = r => r == null ? "산출 불가" : r.toFixed(2) + ":1";
  const slots = arr => arr.map(s => s.startDate + " · " + s.vacancy + "명" + (s.budae ? " · " + s.budae : "")).join("\n") || "공석 없음";
  const latest = r => r ? r.year + " 접수 · " + r.startDate + " 소집\n1지망 " + rate(r.firstChoiceRate) + " / 2지망 " + rate(r.secondChoiceRate) : "관측 이력 없음";
  const currentTargets = () => viewTargets ?? bookmarks;
  const targetCsv = list => list.map(i => i.sigunguCode + ":" + i.institutionCode).join(",");

  function compareRows(hasOrigin) {
    const route = f => i => hasOrigin ? f(i) : "내 주소 입력 시 계산";
    return [
      ["기관명", i => i.name], ["기관 코드", i => i.institutionCode], ["시·군·구", i => i.sigunguName],
      ["유형", i => i.type], ["복무분야 (기관 연간 계획 기준)", i => i.serviceFields.join(" · ") || "미확인"],
      ["2027 티오", i => i.quota2027 + "명"], ["소집일·부대", i => slots(i.slots2027)],
      ["기관 주소", i => i.address || "미확인"], ["실제 근무지", i => i.workplaceNote || "별도 배치 안내 없음"],
      ["전화", i => i.phone || "미확인"], ["직선거리", route(i => i.distanceM == null ? "미확인" : (i.isHqAddress ? "본청 약 " : "") + (i.distanceM / 1000).toFixed(2) + " km")],
      ["자동차", route(i => (i.isHqAddress && i.car ? "본청 기준 · " : "") + minutes(i.car, i.carReason))], ["대중교통", route(i => i.transitReason === "transit_key_missing" ? "키 필요" : (i.isHqAddress && i.transit ? "본청 기준 · " : "") + minutes(i.transit, i.transitReason))],
      ["최근 1차 경쟁률", i => latest(i.latestRound1)], ["최근 2차 경쟁률", i => latest(i.latestRound2)],
      ["1지망 미달 이력", i => i.observedYears.length ? i.unfilledHistoryCount + "건 · 관측 " + i.observedYears.join(", ") : "관측 이력 없음"],
      ["선발제한", i => i.restrictions.join(" · ") || "표시된 제한 없음"],
    ];
  }

  function removeTarget(code) {
    if (viewTargets !== null) viewTargets = viewTargets.filter(i => i.institutionCode !== code);
    else saveBookmarks(bookmarks.filter(i => i.institutionCode !== code));
    loadComparison();
  }

  function renderComparison(items, hasOrigin) {
    const table = el("table", null, "compare-table");
    table.setAttribute("aria-label", "관심 기관 항목별 비교");
    const head = table.createTHead().insertRow();
    const cornerTh = el("th", "비교 항목");
    cornerTh.scope = "col";
    head.append(cornerTh);
    for (const i of items) {
      const th = el("th");
      th.scope = "col";
      th.append(historyButton(i));
      head.append(th);
    }
    const body = table.createTBody();
    for (const [label, value] of compareRows(hasOrigin).slice(1)) {
      const row = body.insertRow();
      const th = el("th", label);
      th.scope = "row";
      row.append(th, ...items.map(i => el("td", value(i))));
    }
    const actions = body.insertRow();
    const label = el("th", "기관별 작업");
    label.scope = "row";
    actions.append(label);
    for (const i of items) {
      const cell = el("td");
      cell.append(routeButton(i), bookmarkButton(i));
      if (viewTargets !== null) cell.append(button("비교에서 제외", () => removeTarget(i.institutionCode)));
      actions.append(cell);
    }
    const scroll = el("div", null, "compare-scroll");
    scroll.tabIndex = 0;
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", "가로로 스크롤하여 기관 비교");
    scroll.append(table);
    id("compare-content").replaceChildren(scroll);
    id("compare-csv").onclick = () => {
      const rows = compareRows(hasOrigin);
      exportCsv("관심기관-비교.csv", rows.map(r => r[0]), items.map(i => rows.map(r => r[1](i))));
    };
  }

  async function loadComparison() {
    comparisonRequest?.abort();
    const request = new AbortController();
    comparisonRequest = request;
    const list = currentTargets();
    const status = id("compare-status");
    id("compare-content").replaceChildren();
    dialog.querySelector(".share-feedback")?.remove();
    id("compare-csv").disabled = true;
    id("compare-clear").disabled = id("compare-share").disabled = !list.length;
    status.setAttribute("role", "status");
    status.className = "";
    status.textContent = list.length ? "비교할 기관의 최신 자료를 조회하고 있습니다…" : "비교할 기관이 없습니다. 후보의 ☆ 찜 버튼으로 추가하세요.";
    if (!list.length) {
      dialog.setAttribute("aria-busy", "false");
      return;
    }
    const params = {targets: targetCsv(list)};
    if (origin.value.trim()) params.address = origin.value.trim();
    dialog.setAttribute("aria-busy", "true");
    try {
      const data = await requestJson("/api/compare", {signal: request.signal, body: params});
      if (request.signal.aborted) return;
      renderComparison(data.items, Boolean(params.address));
      id("compare-csv").disabled = !data.items.length;
      status.setAttribute("role", "status");
      status.textContent = data.items.length + "개 기관";
    } catch (err) {
      if (request.signal.aborted) return;
      status.setAttribute("role", "alert");
      status.className = "banner banner-error";
      status.textContent = err.message;
      id("compare-content").append(button("다시 조회", loadComparison), ...list.map(i =>
        button(i.name + " (" + i.institutionCode + ") 제외", () => removeTarget(i.institutionCode))));
    } finally {
      if (comparisonRequest === request) {
        comparisonRequest = null;
        dialog.setAttribute("aria-busy", "false");
      }
    }
  }

  function openCompare(targets = null, trigger = null) {
    viewTargets = Array.isArray(targets)
      ? targets.filter(Boolean).map((item) => ({
          institutionCode: item.institutionCode,
          sigunguCode: item.sigunguCode,
          name: item.name || String(item.institutionCode),
          type: typeof item.type === "string" ? item.type : (item.instType || ""),
        }))
      : null;
    const compareOpenBtn = id("compare-open");
    if (!dialog.open) {
      const resolvedTrigger = trigger || (document.activeElement && typeof document.activeElement.focus === "function" ? document.activeElement : null);
      lastCompareTrigger = resolvedTrigger;
      if (compareOpenBtn) {
        compareOpenBtn.setAttribute("aria-expanded", String(resolvedTrigger === compareOpenBtn));
      }
      dialog.showModal();
    }
    loadComparison();
  }


  function renderDistricts(focusIndex) {
    const host = id("portfolio-districts");
    const entries = [...districts];
    host.replaceChildren(...entries.map(([code, name], idx) => {
      const b = button(name + " ×", () => { districts.delete(code); renderDistricts(idx); }, "filter-chip");
      b.setAttribute("aria-label", name + " 분석 지역에서 제외");
      return b;
    }));
    if (!districts.size) host.append(el("span", "현재 선택한 시·군·구로 분석합니다.", "hint"));
    id("portfolio-add").disabled = districts.has(district.value) || districts.size >= 5 || !district.value;
    const neighborsBtn = id("portfolio-neighbors");
    if (neighborsBtn) neighborsBtn.disabled = districts.size >= 5 || !district.value;
    if (typeof focusIndex === "number") {
      const buttons = host.querySelectorAll("button");
      if (buttons.length) {
        buttons[Math.min(focusIndex, buttons.length - 1)].focus();
      } else {
        const addBtn = id("portfolio-add");
        if (!addBtn.disabled) addBtn.focus();
        else district.focus();
      }
    }
  }

  function chips(reasons) {
    const wrap = el("div", null, "portfolio-warnings");
    wrap.append(...reasons.map(s => el("span", "근거 부족 · " + s, "portfolio-warning")));
    return wrap;
  }

  function card(item, second) {
    const root = el("article", null, "card portfolio-candidate");
    root.append(el("h3", item.name), el("p", item.sigunguName + " · " + item.instType + " · " + item.institutionCode, "hint"));
    root.append(el("span", second ? "1지망 미달 이력 " + item.totalUnfilledHistorySlots + "건" : item.suitability, "type-pill"));
    if (second) item.warnings.forEach(w => root.append(el("span", w, "portfolio-warning")));
    const summary = el("dl", null, "candidate-facts");
    function fact(k,v) { summary.append(el("dt", k), el("dd", v)); }
    const sum = key => item.yearEvidence.reduce((n,y) => n + y[key], 0);
    fact("관측 기준", item.observedRound + "차 · " + (item.observedYears.join(", ") || "과거 이력 없음"));
    fact("1지망 내 스택 / 상위 스택", item.observedYears.length ? sum("sameStackApplicants") + "명 / " + sum("higherStackApplicants") + "명" : "미관측");
    fact("공석 1명당 내 스택 지원", sum("totalVacancy") ? item.sameStackContestRatio.toFixed(2) + "명" : "산출 불가");
    fact("1지망 미달", item.observedYears.length ? item.totalUnfilledHistorySlots + "건" + (item.firstChoiceUnfilledYears.length ? " · " + item.firstChoiceUnfilledYears.join(", ") + "년" : "") : "미관측");
    fact("2지망 지원", item.observedYears.length ? sum("totalSecondChoice") + "명" : "미관측");
    fact("2027 희망 월", (item.monthMatched ? "일치" : "불일치") + " · " + item.matchingQuota2027 + "명 / 전체 " + item.totalQuota2027 + "명");
    fact("복무분야 (기관 연간 계획)", item.serviceFields.join(" · ") || "미확인");
    const commutePrefix = item.isHqAddress && (item.transit || item.car) ? "본청 기준 · " : "";
    fact("통근", commutePrefix + "대중교통 " + minutes(item.transit, item.transitReason) + " · 자동차 " + minutes(item.car, item.carReason) + (item.withinCommuteLimit === false ? " · 대중교통 제한 초과" : ""));
    root.append(summary, chips(item.insufficientEvidenceReasons));
    if (item.yearEvidence.length) {
      const detail = el("details");
      detail.append(el("summary", "연도별 모집 근거"));
      for (const e of item.yearEvidence) {
        detail.append(el("p", e.year + "년 · " + e.slotCount + "건 / 공석 " + e.totalVacancy + "명 · 1지망 " + e.totalFirstChoice +
          "명 (" + rate(e.firstChoiceRate) + ") · 상위 스택이 공석보다 적은 소집일 " + e.clearedHigherStackSlots + "건"));
      }
      root.append(detail);
    }
    const actions = el("div", null, "portfolio-actions");
    actions.append(bookmarkButton({...item, type: item.instType}), historyButton(item), routeButton(item));
    root.append(actions);
    return root;
  }

  function customPair(first, second) {
    const section = el("section", null, "card custom-pair");
    section.append(el("h3", "맞춤 조합 선택 비교"));
    const output = el("p");
    output.setAttribute("aria-live", "polite");
    const picks = [first, second].map((list, index) => {
      const label = el("label", (index + 1) + "지망");
      const select = el("select");
      for (const i of list) {
        const option = el("option", i.name + " (" + i.institutionCode + ")");
        option.value = i.institutionCode;
        select.append(option);
      }
      label.append(select);
      section.append(label);
      return select;
    });
    const selected = () => picks.map((s,k) => [first,second][k].find(i => String(i.institutionCode) === s.value));
    const compare = button("두 기관 비교표 보기", (e) => openCompare(selected(), e.currentTarget), "primary-action");
    compare.setAttribute("aria-haspopup", "dialog");
    const update = () => {
      const [a,b] = selected();
      compare.disabled = !a || !b || a.institutionCode === b.institutionCode;
      output.textContent = compare.disabled ? "서로 다른 두 기관을 선택해 주세요." :
        "1지망 " + a.name + " · " + a.suitability + " / 2지망 " + b.name + " · 1지망 미달 " + b.totalUnfilledHistorySlots + "건";
    };
    const alternate = second.find(i => i.institutionCode !== first[0]?.institutionCode);
    if (alternate) picks[1].value = alternate.institutionCode;
    picks.forEach(s => s.addEventListener("change", update));
    update();
    section.append(output, compare);
    return section;
  }

  function renderPortfolio(data) {
    lastPortfolio = data;
    const first = data.firstChoiceCandidates, second = data.secondChoiceCandidates;
    const byCode = new Map([...first,...second].map(i => [i.institutionCode, i]));
    const root = id("portfolio-results");
    root.replaceChildren();
    if (!byCode.size) {
      root.append(el("p", "선택 조건에 해당하는 2027년 공석 기관이 없습니다.", "empty-state"));
      return;
    }
    root.append(el("h2", "추천 1·2지망 조합"));
    const basis = el("details");
    basis.append(el("summary", "후보 분류 기준"),
      el("p", "같은 회차에서 2개 연도 이상을 관측하고 공석이 있을 때 분류합니다. 상위 스택 지원자가 공석보다 적었던 소집일이 4분의 3 이상이고 전체 1지망 지원자가 전체 공석 이하이면 ‘안정권 참고’, 해당 소집일이 절반 이상이면 ‘적정 경합’, 나머지는 ‘소신 지원’입니다."),
      el("p", "2지망은 1지망 지원자가 공석보다 적었던 이력을 먼저 보고, 다음으로 전체 1지망 지원자 수를 전체 공석으로 나눈 경쟁률이 낮은 순서로 봅니다."));
    root.append(basis);
    const pairs = el("div", null, "portfolio-grid");
    for (const pair of data.recommendedPairs) {
      const a = byCode.get(pair.firstChoiceCode), b = byCode.get(pair.secondChoiceCode);
      if (!a || !b) continue;
      const box = el("article", null, "card portfolio-pair");
      box.append(el("h3", "1지망 " + a.name + " · 2지망 " + b.name));
      for (const r of pair.rationale) box.append(el("p", r));
      box.append(el("p", "소집월 · " + (pair.combinedMonths.map(m => m + "월").join(", ") || "희망 월 없음")));
      for (const warning of pair.warnings) box.append(el("span", warning, "portfolio-warning"));
      const pairBtn = button("조합 비교", (e) => openCompare([a,b], e.currentTarget));
      pairBtn.setAttribute("aria-haspopup", "dialog");
      box.append(pairBtn);
      pairs.append(box);
    }
    if (!data.recommendedPairs.length) pairs.append(el("p", "조합에는 서로 다른 두 기관이 필요합니다."));
    root.append(pairs, customPair(first, second));
    for (const [title, items, isSecond] of [["1지망 후보", first, false], ["2지망 안전망 후보", second, true]]) {
      root.append(el("h2", title));
      const group = el("div", null, "portfolio-grid");
      group.append(...items.map(i => card(i, isSecond)));
      root.append(group);
    }
  }

  async function analyze() {
    portfolioRequest?.abort();
    const request = new AbortController();
    portfolioRequest = request;
    const status = id("portfolio-status");
    status.setAttribute("role", "status");
    status.className = "status";
    const params = {sigungus: [...districts.keys()].join(",") || district.value,
      round: id("portfolio-round").value, myStack: id("portfolio-stack").value};
    lastPortfolio = null;
    id("portfolio-results").replaceChildren();
    if (!params.sigungus) {
      panel.setAttribute("aria-busy", "false");
      status.setAttribute("role", "alert");
      status.textContent = "분석할 시·군·구를 선택해 주세요.";
      return;
    }
    const months = monthInputs().filter(m => m.checked).map(m => m.value);
    if (months.length) params.months = months.join(",");
    const limit = id("portfolio-limit").value;
    if (limit) params.maxTransitMin = limit;
    if (origin.value.trim()) params.address = origin.value.trim();
    const filters = new FormData(id("search-form")).getAll("filter");
    if (filters.length) params.filters = filters.join(",");
    panel.setAttribute("aria-busy", "true");
    status.textContent = "같은 회차의 과거 자료와 2027년 공석을 비교하고 있습니다…";
    try {
      const data = await requestJson("/api/portfolio", {signal: request.signal, body: params});
      if (request.signal.aborted) return;
      renderPortfolio(data);
      const dir = window.gongikCommute?.getDirectory?.() || [];
      const districtLabel = (d) => districts.get(String(d)) || dir.find((item) => item.code === d)?.name || (d + "구역");
      const stackLabel = id("portfolio-stack").selectedOptions[0]?.textContent || (params.myStack === "3" ? "원천 분류 3" : params.myStack + "스택");
      status.setAttribute("role", "status");
      status.className = "status";
      status.textContent = params.round + "차 · " + stackLabel + " · 접수년도 2026~2024 관측 자료" +
        (data.failedHistoryQueries.length ? " · 조회 실패 " + data.failedHistoryQueries.map(([d,y]) => districtLabel(d) + " " + y + "년").join(", ") : "");
    } catch (err) {
      if (!request.signal.aborted) {
        status.setAttribute("role", "alert");
        status.className = "status banner banner-error";
        status.replaceChildren(el("span", err.message), button("다시 조회", analyze));
      }
    } finally {
      if (portfolioRequest === request) {
        portfolioRequest = null;
        panel.setAttribute("aria-busy", "false");
      }
    }
  }

  function exportPortfolioCsv() {
    const rows = [];
    for (const [key, label] of [["firstChoiceCandidates", "1지망"], ["secondChoiceCandidates", "2지망"]]) {
      for (const i of lastPortfolio?.[key] || []) rows.push([label,i.institutionCode,i.name,i.sigunguName,i.observedRound,
        i.observedYears.join(", "),i.totalQuota2027,i.matchingQuota2027,i.totalUnfilledHistorySlots,i.transit?.minutes,i.car?.minutes]);
    }
    return {filename: "지망별-포트폴리오.csv", headers: ["지망","기관 코드","기관명","시·군·구","회차","관측 연도","2027 티오","희망 월 티오","1지망 미달 건수","대중교통(분)","자동차(분)"], rows};
  }
  id("export-csv-btn").addEventListener("click", () => {
    const tab = document.querySelector('.view-tabs [aria-selected="true"]')?.id;
    const sources = Object.assign(Object.create(null), {"commute-tab": window.gongikCommute.exportCsvData, "competition-tab": window.competition.exportCsvData,
      "zone-tab": window.gongikZoneMap.exportCsvData, "portfolio-tab": exportPortfolioCsv});
    const source = tab ? sources[tab] : null;
    if (!source) return;
    const {filename, headers, rows} = source();
    const status = id("bookmark-status");
    if (!rows.length) { status.textContent = "저장할 조회 결과가 없습니다."; return; }
    exportCsv(filename, headers, rows);
    status.textContent = rows.length + "행을 CSV로 저장했습니다.";
  });
  id("portfolio-form").addEventListener("submit", e => { e.preventDefault(); analyze(); });
  id("search-form").addEventListener("submit", e => {
    if (!panel.hidden) { e.preventDefault(); e.stopImmediatePropagation(); analyze(); }
  }, true);
  id("portfolio-add").addEventListener("click", () => {
    if (district.value && districts.size < 5) {
      const name = district.selectedOptions[0]?.textContent || "", region = id("region-select").value;
      if (name) districts.set(district.value, name.startsWith(region) ? name : region + " " + name);
    }
    renderDistricts();
  });
  id("portfolio-neighbors")?.addEventListener("click", () => {
    const list = window.gongikZoneMap?.recommendDistricts?.(district.value, 5) || [];
    for (const entry of list) {
      if (districts.size >= 5) break;
      if (!districts.has(entry.code)) districts.set(entry.code, entry.name);
    }
    renderDistricts();
  });
  for (let month = 1; month <= 12; month++) {
    const label = el("label", null, "filter-chip");
    const input = el("input");
    input.type = "checkbox";
    input.value = month;
    label.append(input, el("span", month + "월"));
    id("portfolio-months").append(label);
  }
  id("compare-open").addEventListener("click", (e) => openCompare(null, e.currentTarget));
  id("compare-share").addEventListener("click", () => copyShareUrl({...publicState(), compare: targetCsv(currentTargets())}));
  id("portfolio-share").addEventListener("click", () => copyShareUrl());
  id("compare-clear").addEventListener("click", () => {
    if (viewTargets !== null) viewTargets = [];
    else saveBookmarks([]);
    loadComparison();
  });
  dialog.addEventListener("close", () => {
    id("compare-open")?.setAttribute("aria-expanded", "false");
    if (!dialog.open) {
      comparisonRequest?.abort();
      comparisonRequest = null;
      dialog.setAttribute("aria-busy", "false");
      if (lastCompareTrigger && document.contains(lastCompareTrigger)) lastCompareTrigger.focus();
      lastCompareTrigger = null;
    }
  });
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog || (event.clientX === 0 && event.clientY === 0)) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  });
  window.addEventListener("storage", e => {
    if (e.key !== storageKey && e.key !== null) return;
    bookmarks = readBookmarks();
    syncBookmarks();
    if (dialog.open && viewTargets === null) loadComparison();
  });
  district.addEventListener("change", renderDistricts);
  renderDistricts();
  syncBookmarks();
})();

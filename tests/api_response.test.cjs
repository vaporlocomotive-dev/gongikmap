const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

global.window = {};
require("../web/competition.js");
const {requestJson} = window.gongikApi;

test("API requests send private inputs in the body and do not follow redirects", async (t) => {
  const controller = new AbortController();
  t.mock.method(global, "fetch", async (path, options) => {
    assert.equal(path, "/api/search");
    assert.equal(options.method, "POST");
    assert.equal(options.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(options.body), {address: "출발지"});
    assert.equal(options.redirect, "manual");
    assert.equal(options.signal, controller.signal);
    return Response.json({items: []});
  });
  assert.deepEqual(await requestJson("/api/search", {signal: controller.signal, body: {address: "출발지"}}), {items: []});
});

test("API requests explain unexpected responses without displaying the response body", async (t) => {
  const responses = [
    new Response("404 page not found", {status: 404}),
    new Response("403 Forbidden", {status: 403, headers: {"Content-Type": "application/json"}}),
    Response.json(404),
    {type: "opaqueredirect"},
    Response.json({error: "시·군·구를 선택해 주세요."}, {status: 400}),
  ];
  t.mock.method(global, "fetch", async () => responses.shift());
  for (const status of [404, 403, 200]) {
    await assert.rejects(requestJson("/api/sigungus"), {message: `서버 응답을 읽을 수 없습니다 (HTTP ${status}).`});
  }
  await assert.rejects(requestJson("/api/sigungus"), /다른 주소로 연결/);
  await assert.rejects(requestJson("/api/sigungus"), {message: "시·군·구를 선택해 주세요."});
});

test("API requests preserve cancellation and explain connection failures", async (t) => {
  const abort = new DOMException("cancelled", "AbortError");
  const errors = [abort, new TypeError("Failed to fetch")];
  t.mock.method(global, "fetch", async () => { throw errors.shift(); });
  await assert.rejects(requestJson("/api/sigungus"), error => error === abort);
  await assert.rejects(requestJson("/api/sigungus"), /서버에 연결할 수 없습니다/);
});

test("GET requests omit body and Content-Type and accept charset parameters", async (t) => {
  t.mock.method(global, "fetch", async (path, options) => {
    assert.equal(path, "/api/sigungus");
    assert.equal(options.method, undefined);
    assert.equal(options.headers, undefined);
    assert.equal(options.body, undefined);
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "manual");
    return new Response(JSON.stringify({items: [{code: 11680}]}), {
      status: 200,
      headers: {"Content-Type": "application/json; charset=utf-8"},
    });
  });
  assert.deepEqual(await requestJson("/api/sigungus"), {items: [{code: 11680}]});
});

test("API requests reject non-object JSON, handle missing error fields, and preserve json() AbortError", async (t) => {
  const abort = new DOMException("aborted during body read", "AbortError");
  const responses = [
    Response.json([]),
    Response.json(null),
    Response.json({}, {status: 500}),
    Response.json({error: 123}, {status: 502}),
    {
      ok: true,
      status: 200,
      type: "basic",
      headers: new Headers({"Content-Type": "application/json"}),
      async json() { throw abort; },
    },
  ];
  t.mock.method(global, "fetch", async () => responses.shift());
  await assert.rejects(requestJson("/api/sigungus"), {message: "서버 응답을 읽을 수 없습니다 (HTTP 200)."});
  await assert.rejects(requestJson("/api/sigungus"), {message: "서버 응답을 읽을 수 없습니다 (HTTP 200)."});
  await assert.rejects(requestJson("/api/sigungus"), {message: "조회에 실패했습니다 (HTTP 500)."});
  await assert.rejects(requestJson("/api/sigungus"), {message: "조회에 실패했습니다 (HTTP 502)."});
  await assert.rejects(requestJson("/api/sigungus"), error => error === abort);
});

test("competition empty-state local filter reset does not crash after filter-reset-btn triggers reload", async () => {
  class FakeClassList {
    constructor() { this.set = new Set(); }
    add(...cls) { cls.forEach(c => this.set.add(c)); }
    remove(...cls) { cls.forEach(c => this.set.delete(c)); }
    toggle(c, force) { force ? this.set.add(c) : this.set.delete(c); }
    contains(c) { return this.set.has(c); }
  }
  class FakeElement {
    constructor(tag, id = "") {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.options = [];
      this.selectedOptions = [];
      this.value = "";
      this.textContent = "";
      this.className = "";
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.dataset = {};
      this.attrs = {};
      this.classList = new FakeClassList();
      this.listeners = new Map();
    }
    get lastChild() { return this.children[this.children.length - 1] || null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(ev) {
      const target = ev.target || this;
      for (const fn of this.listeners.get(ev.type) || []) fn({ ...ev, target });
      return true;
    }
    click() {
      if (typeof this.onclick === "function") this.onclick({ target: this });
      this.dispatchEvent({ type: "click", target: this });
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n && n.isFragment) this.children.push(...n.children);
        else if (n != null) this.children.push(n);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      if (this.tagName === "SELECT") this.options = [];
      for (const n of nodes) {
        if (n && n.isFragment) this.children.push(...n.children);
        else if (n != null) {
          this.children.push(n);
          if (this.tagName === "SELECT") this.options.push(n);
        }
      }
    }
    add(opt) { this.options.push(opt); this.children.push(opt); }
    focus() {}
    querySelector(sel) {
      const m = /^\[value="([^"]+)"\]$/.exec(sel);
      if (m) return this.options.find(o => o.value === m[1]) || { disabled: false };
      return null;
    }
    insertRow() { const tr = new FakeElement("tr"); this.children.push(tr); return tr; }
    createTHead() { const el = new FakeElement("thead"); this.children.push(el); return el; }
    createTBody() { const el = new FakeElement("tbody"); this.children.push(el); return el; }
  }

  const elements = new Map();
  const byId = (id, tag = "div") => {
    if (!elements.has(id)) elements.set(id, new FakeElement(tag, id));
    return elements.get(id);
  };
  const form = byId("search-form", "form");
  const panel = byId("competition-panel", "section");
  panel.hidden = false;
  const sigungu = byId("sigungu-select", "select");
  sigungu.value = "11680";
  const year = byId("comp-year", "select");
  year.value = "2026";
  const round = byId("comp-round", "select");
  round.value = "1";
  const stack = byId("comp-stack", "select");
  stack.value = "";
  const budae = byId("comp-budae", "select");
  budae.value = "all";
  const seon = byId("comp-seon", "select");
  seon.value = "Y";
  const sort = byId("comp-sort", "select");
  sort.value = "low";
  const optStack = { value: "stack", disabled: true };
  const optDist = { value: "distance", disabled: true };
  const optLow = { value: "low", disabled: false };
  sort.options = [optStack, optLow, optDist];
  sort.selectedOptions = [optLow];
  const compField = byId("comp-field", "select");
  compField.value = "";
  const compSearch = byId("comp-search", "input");
  compSearch.value = "";
  const compSecond = byId("comp-second", "input");
  const filterResetBtn = byId("filter-reset-btn", "button");
  // Mirror web/app.js:152-159: clicking #filter-reset-btn synchronously dispatches form change.
  filterResetBtn.addEventListener("click", () => {
    form.dispatchEvent({ type: "change", target: form });
  });

  const requests = [];
  const emptyFilteredResponse = {
    fetchedAtMs: 1700000000000,
    monthVacancy: Array(12).fill(1),
    availableServiceFields: [],
    total: 3,
    filteredOut: 3,
    summary: {
      totalSlots: 3, eligibleSlots: 0, filteredOut: 3,
      totalVacancy: 0, totalFirstChoice: 0, avgFirstChoiceRate: 0, lowCompetitionSlots: 0,
    },
    items: [],
  };
  const populatedResponse = {
    fetchedAtMs: 1700000001000,
    monthVacancy: Array(12).fill(1),
    availableServiceFields: [],
    total: 1,
    filteredOut: 0,
    summary: {
      totalSlots: 1, eligibleSlots: 1, filteredOut: 0,
      totalVacancy: 2, totalFirstChoice: 4, avgFirstChoiceRate: 2.0, lowCompetitionSlots: 0,
    },
    items: [{
      institutionCode: 101, insName: "강남구청", insType: "지방자치단체",
      startDate: "2027-03-01", vacancy: 2, firstChoiceApplicants: 4, secondChoiceApplicants: 1,
      firstChoiceRate: 2.0, secondChoiceRate: 0.5,
      first3: 0, first2: 1, first1: 1, first0: 2,
      second3: 0, second2: 0, second1: 1, second0: 0,
      maxStackLabel: "2스택", maxStackRate: 0.5,
      budae: "육군훈련소", seonBokMuYn: "N", jeonGongApplicants: 0,
      serviceFields: [], restrictions: [],
    }],
  };

  const sandbox = {
    window: {},
    document: {
      body: { classList: new FakeClassList() },
      getElementById: (id) => byId(id),
      querySelectorAll: () => [],
      createElement: (tag) => new FakeElement(tag),
      createDocumentFragment: () => ({ isFragment: true, children: [], append(...n) { this.children.push(...n); } }),
      contains: () => false,
    },
    Option: function Option(text, value) { return { textContent: text, value: String(value ?? text) }; },
    FormData: class FakeFormData { getAll() { return []; } },
    URLSearchParams,
    AbortController,
    Response,
    Headers,
    DOMException,
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      return Response.json(body.seonBokMu === "Y" ? emptyFilteredResponse : populatedResponse);
    },
  };
  sandbox.window = sandbox;
  sandbox.window.gongikPortfolio = { bookmarkButton: () => new FakeElement("button") };
  const source = fs.readFileSync(path.join(__dirname, "..", "web", "competition.js"), "utf8");
  vm.runInNewContext(source, sandbox);

  // Trigger initial load with seonBokMu=Y -> 0 matching slots out of total 3 -> renders reset button.
  form.dispatchEvent({ type: "change", target: seon });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].seonBokMu, "Y");

  const compEmpty = byId("comp-empty");
  const resetBtn = compEmpty.children.find(c => c.tagName === "BUTTON");
  assert.ok(resetBtn, "expected empty-state reset button");

  // Clicking the reset button must NOT throw TypeError and must trigger a single reload with seonBokMu=all.
  assert.doesNotThrow(() => resetBtn.click());
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(seon.value, "all");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].seonBokMu, "all");
  assert.equal(byId("comp-table").hidden, false);

  // Now filter out rows using ONLY the client-side search box and click reset: must re-render without refetching.
  compSearch.value = "존재하지않는기관";
  compSearch.dispatchEvent({ type: "input", target: compSearch });
  assert.equal(byId("comp-table").hidden, true);
  const resetBtn2 = compEmpty.children.find(c => c.tagName === "BUTTON");
  assert.ok(resetBtn2, "expected search-filtered reset button");
  assert.doesNotThrow(() => resetBtn2.click());
  assert.equal(compSearch.value, "");
  assert.equal(byId("comp-table").hidden, false);
  assert.equal(requests.length, 2);
});

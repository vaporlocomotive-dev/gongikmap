const assert = require("node:assert/strict");
const test = require("node:test");

global.window = {location: new URL("https://example.test/map?address=private&filters=mental#myStack")};
require("../web/portfolio_compare.js");
const {csvCell, formatCsv, sanitizeBookmarks, sharedTargets, buildShareUrl} = window.gongikPortfolio;

test("CSV neutralizes formulas and preserves Korean, quotes and multiline cells", () => {
  for (const s of ["=cmd|foo", "=1+1", "+1", "-1", "@SUM(1)", "\t=1", "  +1", "\x00@x", "\tplain"]) {
    assert.equal(csvCell(s), "'" + s);
  }
  assert.equal(csvCell("\r=1"), "\"'\n=1\"");
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(undefined), "");
  assert.equal(formatCsv(["기관","코드"], [['"복지,관"\r\n2층', "=2"]]), '\uFEFF기관,코드\r\n"""복지,관""\n2층",\'=2');
});

test("bookmarks persist only the four public fields, keyed by institution code", () => {
  const a = {institutionCode: 42, sigunguCode: 3, name: "동명 기관", type: "기관"};
  const b = {...a, institutionCode: 43, sigunguCode: 4};
  const raw = {...a, address: "private", x: 127, filters: ["mental"], myStack: 2};
  assert.deepEqual(sanitizeBookmarks([null, raw, {...a, institutionCode: "42"}, b, raw]), [a, b]);
  assert.deepEqual(sanitizeBookmarks({}), []);
});

test("share URLs start clean and serialize only allowed public state", () => {
  const state = {tab:"portfolio", region:"서울", sigungu:3, sigungus:"3,4", year:2025, round:2,
    month:"2,3", budae:"all", field:"일반행정", mode:"transit", maxMin:45, compare:"3:42,4:43"};
  const url = new URL(buildShareUrl({...state, address:"private", filters:"mental", myStack:2, x:127, target:"other"}));
  assert.deepEqual(Object.fromEntries(url.searchParams), Object.fromEntries(Object.entries(state).map(([k,v]) => [k,String(v)])));
  assert.equal(url.hash, "");
  assert.equal(url.pathname, "/map");
});

test("calendar and search settings survive public links on each tab", () => {
  for (const state of [
    {tab: "commute", limit: 30, only2027: false, startDate: "2027-03-18"},
    {tab: "competition", month: 3, budae: "none", seonBokMu: "Y"},
    {tab: "zone", sigungus: "11680,11650", mode: "car", maxMin: 60},
  ]) {
    const params = new URL(buildShareUrl({...state, myStack: 0, address: "private", filters: ["mental"]})).searchParams;
    assert.deepEqual(Object.fromEntries(params), Object.fromEntries(Object.entries(state).map(([k,v]) => [k, String(v)])));
  }
});

test("sharedTargets separates >20 limit from format errors and deduplicates", () => {
  const twentyOne = Array.from({length: 21}, (_, i) => `11680:${i + 1}`).join(",");
  assert.deepEqual(sharedTargets(twentyOne), {targets: [], reason: "too_many"});
  assert.deepEqual(sharedTargets("11680:42,BAD"), {targets: [], reason: "format"});
  const deduped = sharedTargets("11680:42,11650:43,11680:42");
  assert.equal(deduped.reason, null);
  assert.deepEqual(deduped.targets.map(t => t.institutionCode), [42, 43]);
});

test("csvCell neutralizes Unicode whitespace formulas and preserves numeric values", () => {
  assert.equal(csvCell("\u00A0=1"), "'\u00A0=1");
  assert.equal(csvCell("\uFEFF=1"), "'\uFEFF=1");
  assert.equal(csvCell("\u3000+1"), "'\u3000+1");
  assert.equal(csvCell("\n=1"), "\"'\n=1\"");
  assert.equal(csvCell(0), "0");
  assert.equal(csvCell(-1), "-1");
});

test("sanitizeBookmarks enforces bounds, types, max 20 items, and own properties", () => {
  const many = Array.from({length: 25}, (_, i) => ({
    institutionCode: i + 1,
    sigunguCode: 11680,
    name: `기관 ${i + 1}`,
    type: "국가기관",
  }));
  assert.equal(sanitizeBookmarks(many).length, 20);

  const protoItem = Object.create({
    institutionCode: 99,
    sigunguCode: 11680,
    name: "상속기관",
    type: "국가기관",
  });
  const partialInherited = Object.assign(Object.create({type: "polluted"}), {
    institutionCode: 100,
    sigunguCode: 11680,
    name: "부분상속",
  });
  const invalidEntries = [
    {institutionCode: 1, sigunguCode: 4294967296, name: "overflow", type: "t"},
    {institutionCode: 0, sigunguCode: 11680, name: "zero-inst", type: "t"},
    {institutionCode: -5, sigunguCode: 11680, name: "neg-inst", type: "t"},
    {institutionCode: 2, sigunguCode: 0, name: "zero-sigungu", type: "t"},
    {institutionCode: 3, sigunguCode: -1, name: "neg-sigungu", type: "t"},
    {institutionCode: NaN, sigunguCode: 11680, name: "nan", type: "t"},
    {institutionCode: 1.5, sigunguCode: 11680, name: "float", type: "t"},
    {institutionCode: 4, sigunguCode: 11680.5, name: "float-sg", type: "t"},
    {institutionCode: 5, sigunguCode: 11680, name: 123, type: "t"},
    {institutionCode: 6, sigunguCode: 11680, name: "ok", type: null},
    protoItem,
    partialInherited,
  ];
  assert.deepEqual(sanitizeBookmarks(invalidEntries), []);
});

test("sharedTargets handles u32 overflow, zero codes, empty string, and trailing comma", () => {
  assert.deepEqual(sharedTargets(""), {targets: [], reason: null});
  assert.deepEqual(sharedTargets("4294967296:42"), {targets: [], reason: "format"});
  assert.deepEqual(sharedTargets("0:42"), {targets: [], reason: "format"});
  assert.deepEqual(sharedTargets("11680:0"), {targets: [], reason: "format"});
  assert.deepEqual(sharedTargets("11680:42,"), {targets: [], reason: "format"});
});

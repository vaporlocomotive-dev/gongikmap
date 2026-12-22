const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

global.window = {location: new URL("http://127.0.0.1:8770/")};
require("../web/competition.js");
require("../web/portfolio_compare.js");

const {requestJson} = window.gongikApi;
const {parsePastedCompetition} = window.gongikPaste;
const {
  safeHttpUrl,
  kakaoMapSearchUrl,
  sanitizeBookmarks,
  readBookmarksFrom,
  saveBookmarksTo,
  buildShareUrl,
  csvCell,
} = window.gongikPortfolio;

test("web assets contain no unsafe HTML, script, or inline handler sinks", () => {
  const webDir = path.join(__dirname, "..", "web");
  const files = fs.readdirSync(webDir).filter((name) => /\.(?:js|html)$/.test(name));
  assert.ok(files.length >= 5);

  const forbiddenJs = [
    /\.\s*(?:innerHTML|outerHTML)\s*=/,
    /\binsertAdjacentHTML\s*\(/,
    /\bdocument\s*\.\s*write(?:ln)?\s*\(/,
    /\beval\s*\(/,
    /\bnew\s+Function\s*\(/,
    /\bDOMParser\b/,
    /javascript\s*:/i,
    /vbscript\s*:/i,
  ];
  const forbiddenHtml = [
    /<script(?![^>]*\bsrc\s*=\s*"\/[a-z_]+\.js")/i,
    /\son[a-z]+\s*=/i,
    /\sstyle\s*=/i,
    /javascript\s*:/i,
    /vbscript\s*:/i,
    /k-skill-proxy\.nomadamas\.org/i,
  ];

  for (const name of files) {
    const content = fs.readFileSync(path.join(webDir, name), "utf8");
    const rules = name.endsWith(".html") ? forbiddenHtml : forbiddenJs;
    for (const pattern of rules) {
      assert.equal(
        pattern.test(content),
        false,
        `${name} matched forbidden pattern ${pattern}`
      );
    }
  }
});

test("safeHttpUrl and kakaoMapSearchUrl enforce strict http(s) URLs and neutralize unsafe schemes", () => {
  assert.equal(safeHttpUrl("https://map.kakao.com/link/search/test"), "https://map.kakao.com/link/search/test");
  assert.equal(safeHttpUrl("http://127.0.0.1:8770/"), "http://127.0.0.1:8770/");
  assert.equal(safeHttpUrl("https://map.kakao.com/link/search/a", ["map.kakao.com"]), "https://map.kakao.com/link/search/a");
  assert.equal(safeHttpUrl("https://evil.example/link", ["map.kakao.com"]), null);

  for (const bad of [
    "",
    "   ",
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "java\tscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "//evil.example/path",
    "https://user:pass@map.kakao.com/link",
    "https://map.kakao.com/\nfoo",
    null,
    undefined,
    123,
  ]) {
    assert.equal(safeHttpUrl(bad), null, `expected rejection for ${String(bad)}`);
  }

  const xssLink = kakaoMapSearchUrl('javascript:alert(1) * " onclick="alert(1)', "<img src=x onerror=alert(1)>");
  assert.ok(xssLink.startsWith("https://map.kakao.com/link/search/"));
  assert.equal(new URL(xssLink).protocol, "https:");
  assert.equal(new URL(xssLink).hostname, "map.kakao.com");
  assert.equal(kakaoMapSearchUrl(" *근무지 별도", ""), null);

  // Well-formed truncation must not split surrogate pairs or leave lone surrogates for encodeURIComponent.
  const boundaryEmojiLink = kakaoMapSearchUrl("a".repeat(255) + "😀", "");
  assert.equal(new URL(boundaryEmojiLink).hostname, "map.kakao.com");
  assert.equal(decodeURIComponent(new URL(boundaryEmojiLink).pathname.split("/").pop()), "a".repeat(255));
  const loneSurrogateLink = kakaoMapSearchUrl("강남\uD800구청", "");
  assert.ok(loneSurrogateLink);
  assert.equal(new URL(loneSurrogateLink).hostname, "map.kakao.com");
  assert.ok(!/\uD800/.test(decodeURIComponent(new URL(loneSurrogateLink).pathname)));
});

test("requestJson rejects cross-origin, protocol-relative, and control-character API paths", async () => {
  for (const badPath of [
    "https://evil.example/api/search",
    "http://127.0.0.1:8770/api/search",
    "//evil.example/api/search",
    "/api/search\\evil",
    "/api/search\r\nX-Injected: 1",
    "api/search",
    "",
    null,
  ]) {
    await assert.rejects(requestJson(badPath), /허용되지 않은 API 경로/);
  }
});

test("XSS payloads in pasted tables, bookmarks, and share URLs remain plain data", () => {
  const payload = [
    "복무기관명\t소집일자\t공석\t1지망",
    '<img src=x onerror=alert(1)>\t2027-03-18\t2\t5',
  ].join("\n");
  const parsed = parsePastedCompetition(payload);
  assert.equal(parsed.items[0].insName, "<img src=x onerror=alert(1)>");

  const safeBm = sanitizeBookmarks([
    {
      institutionCode: 101,
      sigunguCode: 11680,
      name: '"><svg onload=alert(1)>',
      type: "지방자치단체",
      href: "javascript:alert(1)",
    },
  ]);
  assert.deepEqual(Object.keys(safeBm[0]).sort(), ["institutionCode", "name", "sigunguCode", "type"]);

  const url = buildShareUrl({
    tab: "commute",
    field: '"><script>alert(1)</script>',
    address: "서울특별시 비밀주소",
    filters: "mental",
    myStack: "2",
  });
  const parsedUrl = new URL(url);
  assert.equal(parsedUrl.searchParams.has("address"), false);
  assert.equal(parsedUrl.searchParams.has("filters"), false);
  assert.equal(parsedUrl.searchParams.has("myStack"), false);
  assert.equal(parsedUrl.searchParams.get("field"), '"><script>alert(1)</script>');
});

test("localStorage bookmark helpers block prototype keys, defend schema, and handle quota errors", () => {
  const valid = {institutionCode: 101, sigunguCode: 11680, name: "강남구청", type: "지방자치단체"};
  const inherited = Object.create(valid);
  const protoTainted = JSON.parse(
    '{"__proto__":{"polluted":true},"institutionCode":102,"sigunguCode":11680,"name":"악성","type":"기관"}'
  );
  const ctorTainted = JSON.parse(
    '{"constructor":{"prototype":{"polluted":true}},"institutionCode":103,"sigunguCode":11680,"name":"악성2","type":"기관"}'
  );
  const controlChars = {institutionCode: 104, sigunguCode: 11680, name: "강남\u0000구청", type: "기관"};
  const tooLongName = {institutionCode: 105, sigunguCode: 11680, name: "가".repeat(257), type: "기관"};

  assert.deepEqual(
    sanitizeBookmarks([valid, inherited, protoTainted, ctorTainted, controlChars, tooLongName, [101, 11680]]),
    [valid]
  );
  assert.equal(({}).polluted, undefined);

  // Corrupted JSON, non-array schema, oversized payload, and throwing getItem return []
  const makeStorage = (initial = null, opts = {}) => {
    const map = new Map(initial != null ? [["gongikmap.bookmarks.v1", initial]] : []);
    return {
      map,
      getItem(k) {
        if (opts.throwGet) throw new Error("SecurityError");
        return map.has(k) ? map.get(k) : null;
      },
      setItem(k, v) {
        if (opts.quota) {
          const err = new Error("quota exceeded");
          err.name = "QuotaExceededError";
          throw err;
        }
        if (opts.throwSet) throw new Error("blocked");
        map.set(k, v);
      },
      removeItem(k) {
        map.delete(k);
      },
    };
  };

  for (const broken of ["{not-json", '{"a":1}', "null", "123", "x".repeat(65 * 1024)]) {
    const store = makeStorage(broken);
    assert.deepEqual(readBookmarksFrom(store), []);
    assert.equal(store.map.has("gongikmap.bookmarks.v1"), false);
  }
  assert.deepEqual(readBookmarksFrom(makeStorage("[]", {throwGet: true})), []);

  // Normalization rewrite failure (QuotaExceededError) must NOT discard already-read valid bookmarks
  const mixedPayload = JSON.stringify([valid, protoTainted]);
  const quotaStore = makeStorage(mixedPayload, {quota: true});
  assert.deepEqual(readBookmarksFrom(quotaStore), [valid]);

  // saveBookmarksTo reports QuotaExceededError vs generic storage error cleanly
  const quotaSave = saveBookmarksTo(makeStorage(null, {quota: true}), [valid, protoTainted]);
  assert.deepEqual(quotaSave, {bookmarks: [valid], ok: false, quotaExceeded: true});
  const blockedSave = saveBookmarksTo(makeStorage(null, {throwSet: true}), [valid]);
  assert.deepEqual(blockedSave, {bookmarks: [valid], ok: false, quotaExceeded: false});
  const okStore = makeStorage();
  const okSave = saveBookmarksTo(okStore, [valid, protoTainted]);
  assert.deepEqual(okSave, {bookmarks: [valid], ok: true, quotaExceeded: false});
  assert.equal(okStore.map.get("gongikmap.bookmarks.v1"), JSON.stringify([valid]));

  // buildShareUrl ignores inherited prototype properties and handles null state
  const protoState = Object.create({tab: "portfolio", sigungu: "11680"});
  protoState.region = "서울특별시";
  const shareFromProto = new URL(buildShareUrl(protoState));
  assert.equal(shareFromProto.searchParams.has("tab"), false);
  assert.equal(shareFromProto.searchParams.has("sigungu"), false);
  assert.equal(shareFromProto.searchParams.get("region"), "서울특별시");
  assert.equal(buildShareUrl(null), "http://127.0.0.1:8770/");

  // CSV formula neutralization covers leading BOM and NBSP
  assert.equal(csvCell("\uFEFF=1+1"), "'\uFEFF=1+1");
  assert.equal(csvCell("\u00A0+cmd"), "'\u00A0+cmd");
});

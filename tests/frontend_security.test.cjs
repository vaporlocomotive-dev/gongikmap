const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

global.window = {location: new URL("http://127.0.0.1:8770/")};
require("../web/competition.js");
require("../web/portfolio_compare.js");

const {requestJson} = window.gongikApi;
const {parsePastedCompetition} = window.gongikPaste;
const {safeHttpUrl, kakaoMapSearchUrl, sanitizeBookmarks, buildShareUrl} = window.gongikPortfolio;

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

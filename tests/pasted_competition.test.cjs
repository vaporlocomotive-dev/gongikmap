const assert = require("node:assert/strict");
const test = require("node:test");

global.window = {};
require("../web/competition.js");
const { parsePastedCompetition, matchesBudaeFilter } = window.gongikPaste;

test("parses TSV with full stack headers, separates major applicants, and labels 원천 분류 3", () => {
  const tsv = [
    "복무기관명\t소집일자\t공석\t1지망\t2지망\t원천 분류 3\t2스택\t1스택\t0스택\t전공\t훈련부대\t선복무",
    "강남구청\t2027.1.7\t1명\t181명\t91명\t23\t34\t53\t71\t5\t육군훈련소\tN",
    "서초구청\t2027년 2월 18일\t2\t1,234명\t0\t0\t10\t20\t1,204\t3\t-\t선복무",
  ].join("\n");

  const parsed = parsePastedCompetition(tsv);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.hasAnyStackBreakdown, true);

  const [first, second] = parsed.items;
  assert.equal(first.insName, "강남구청");
  assert.equal(first.startDate, "2027-01-07");
  assert.equal(first.vacancy, 1);
  assert.equal(first.firstChoiceApplicants, 181);
  assert.equal(first.secondChoiceApplicants, 91);
  assert.equal(first.jeonGongApplicants, 5);
  assert.equal(first.first3, 23);
  assert.equal(first.maxStackLabel, "원천 분류 3");
  assert.equal(first.maxStackRate, 23);
  assert.equal(first.budae, "육군훈련소");
  assert.equal(first.seonBokMuYn, "N");

  assert.equal(second.startDate, "2027-02-18");
  assert.equal(second.firstChoiceApplicants, 1234);
  assert.equal(second.jeonGongApplicants, 3);
  assert.equal(second.budae, "");
  assert.equal(second.seonBokMuYn, "Y");
  assert.equal(parsed.monthVacancy[0], 1);
  assert.equal(parsed.monthVacancy[1], 2);
  assert.equal(parsed.summary.totalVacancy, 3);
  assert.equal(parsed.summary.totalFirstChoice, 1415);
});

test("parses headerless tbody rows and ignores rate columns", () => {
  const headerless = [
    "1\t강남구도시관리공단\t20270311\t2명\t30명\t15.0:1\t10명\t25%",
    "2\t한국철도공사\t2027/04/01\t3\t2\t0.7:1\t1",
  ].join("\n");

  const parsed = parsePastedCompetition(headerless);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.hasAnyStackBreakdown, false);
  const [a, b] = parsed.items;
  assert.equal(a.insName, "강남구도시관리공단");
  assert.equal(a.startDate, "2027-03-11");
  assert.equal(a.vacancy, 2);
  assert.equal(a.firstChoiceApplicants, 30);
  assert.equal(a.secondChoiceApplicants, 10);
  assert.equal(a.hasStackBreakdown, false);
  assert.equal(a.maxStackLabel, "스택 분포 미제공");
  assert.equal(b.startDate, "2027-04-01");
  assert.equal(b.firstChoiceApplicants, 2);
  assert.equal(b.secondChoiceApplicants, 1);
  assert.equal(parsed.summary.lowCompetitionSlots, 1);
});

test("parses quoted CSV and HTML tables with nested tags, colspan, entities, and XSS payloads safely", () => {
  const csv = [
    "기관명,소집일,배정인원,1지망지원자,경쟁률",
    '"복지관, 본관",2027-05-06,"1,000명",500,0.5:1',
  ].join("\n");
  const csvParsed = parsePastedCompetition(csv);
  assert.equal(csvParsed.items[0].insName, "복지관, 본관");
  assert.equal(csvParsed.items[0].vacancy, 1000);
  assert.equal(csvParsed.items[0].firstChoiceApplicants, 500);

  const html = `
    <table>
      <thead>
        <tr>
          <th rowspan="2">복무기관명</th>
          <th rowspan="2">소집일자</th>
          <th rowspan="2">공석</th>
          <th colspan="4">1지망</th>
          <th rowspan="2">전공</th>
        </tr>
        <tr>
          <th>3회 이상</th><th>2회</th><th>1회</th><th>0회</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><span>강남 &amp; <b>&lt;img src=x onerror=alert(1)&gt;</b></span><script>alert(1)</script></td>
          <td>2027.06.10</td>
          <td>2&nbsp;명</td>
          <td>1</td><td>2</td><td>3</td><td>4</td>
          <td>2</td>
        </tr>
      </tbody>
    </table>
  `;
  const htmlParsed = parsePastedCompetition(html);
  assert.equal(htmlParsed.items.length, 1);
  const item = htmlParsed.items[0];
  assert.equal(item.insName, "강남 & <img src=x onerror=alert(1)>");
  assert.equal(item.startDate, "2027-06-10");
  assert.equal(item.vacancy, 2);
  assert.equal(item.firstChoiceApplicants, 10);
  assert.equal(item.first3, 1);
  assert.equal(item.jeonGongApplicants, 2);
  assert.equal(item.hasStackBreakdown, true);
  assert.equal(item.maxStackLabel, "원천 분류 3");
});

test("rejects oversized or unrecognized pasted input", () => {
  assert.throws(
    () => parsePastedCompetition("a".repeat(512 * 1024 + 1)),
    /512KB/
  );
  for (const invalid of ["", "   \n ", "기관명\t소집일\n강남구청\tnot-a-date"]) {
    assert.throws(
      () => parsePastedCompetition(invalid),
      /인식할 수 있는 접수현황 행이 없습니다/
    );
  }
});

test("parses Korean weekday dates, td rowspan, 2-row plain/HTML headers, and safely ignores totals/surrogates", () => {
  // 요일 포함 날짜 + "-" 1지망 + 합계 행 제외 + 헤더 없는 표 빈 열 분리 + 2행 평문 헤더 + 반복 2지망 스택
  const plain = [
    "복무기관명\t소집일자\t공석\t1지망\t\t\t\t2지망\t\t\t\t전공",
    "\t\t\t3회 이상\t2회\t1회\t0회\t3스택\t2스택\t1스택\t0스택\t",
    "강남구청\t2027-03-18(목)\t1\t5\t3\t2\t1\t2\t1\t0\t0\t1",
    "서초구청\t2027년 4월 15일(목요일)\t2\t-\t-\t-\t-\t0\t0\t0\t0\t0",
    "합계\t2027-03-18\t3\t5\t0\t0\t0\t0\t0\t0\t0\t1",
  ].join("\n");
  const parsed = parsePastedCompetition(plain);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].startDate, "2027-03-18");
  assert.equal(parsed.items[0].first3, 5);
  assert.equal(parsed.items[0].second3, 2);
  assert.equal(parsed.items[1].startDate, "2027-04-15");
  assert.equal(parsed.items[1].firstChoiceApplicants, 0);

  // 헤더 없는 표에서 빈 2지망 셀을 건너뛰어 뒤 열 숫자를 끌어오지 않음
  const headerlessGap = "1\t강남구청\t2027.05.20 [금]\t2\t10\t\t7";
  const gapParsed = parsePastedCompetition(headerlessGap);
  assert.equal(gapParsed.items[0].startDate, "2027-05-20");
  assert.equal(gapParsed.items[0].firstChoiceApplicants, 10);
  assert.equal(gapParsed.items[0].secondChoiceApplicants, 0);

  // HTML <th colspan=12> 배너 + <td rowspan="2"> + <th scope="row"> + 1지망 계/경쟁률 + 서로게이트 엔티티 차단
  const html = `
    <table>
      <thead>
        <tr><th colspan="6">2027년 실시간 접수현황 &#xD800;&#65abc;</th></tr>
        <tr>
          <th rowspan="2">복무기관명</th>
          <th rowspan="2">소집일자</th>
          <th rowspan="2">공석</th>
          <th colspan="2">1지망</th>
          <th rowspan="2">훈련부대</th>
        </tr>
        <tr><th>계</th><th>경쟁률</th></tr>
      </thead>
      <tbody>
        <tr>
          <td rowspan="2">서울교통공사</td>
          <td>2027-03-18(목)</td>
          <td>2</td>
          <td>10</td>
          <td>5.0:1</td>
          <td>육군훈련소(논산)</td>
        </tr>
        <tr>
          <td>2027-06-11(금)</td>
          <td>3</td>
          <td>-</td>
          <td>0.0:1</td>
          <td></td>
        </tr>
      </tbody>
    </table>
  `;
  const htmlParsed = parsePastedCompetition(html);
  assert.equal(htmlParsed.items.length, 2);
  assert.equal(htmlParsed.items[1].insName, "서울교통공사");
  assert.equal(htmlParsed.items[1].startDate, "2027-06-11");
  assert.equal(htmlParsed.items[1].firstChoiceApplicants, 0);

  // <th scope="row"> 본문 행과 단일 헤더 결합 오작동 방지 + 서로게이트 미생성 검증
  const rowScopeHtml = `
    <table>
      <tr><th>기관명</th><th>소집일</th><th>공석</th><th>1지망</th><th>전공</th></tr>
      <tr><th scope="row">강남&nbsp;&#xD800;구청</th><td>2027-03-18(목)</td><td>1</td><td>4</td><td>0</td></tr>
    </table>
  `;
  const rowScopeParsed = parsePastedCompetition(rowScopeHtml);
  assert.equal(rowScopeParsed.items[0].insName, "강남 &#xD800;구청");
  assert.equal(rowScopeParsed.items[0].firstChoiceApplicants, 4);

  // matchesBudaeFilter 백엔드 일치 검증
  assert.equal(matchesBudaeFilter("육군훈련소(논산)", "nonsan"), true);
  assert.equal(matchesBudaeFilter("논산훈련소", "nonsan"), true);
  assert.equal(matchesBudaeFilter("제32사단", "other"), true);
  assert.equal(matchesBudaeFilter("   ", "none"), true);

  // 1지망 스택만 있을 때 hasSecondStackBreakdown === false, "지원" 그룹 헤더 인식
  const groupTsv = [
    "복무기관명\t소집일자\t공석\t지원\t\t\t\t",
    "\t\t\t계\t3회 이상\t2회\t1회\t0회",
    "강남구청\t2027-03-18(목)\t1\t10\t4\t3\t2\t1",
  ].join("\n");
  const groupParsed = parsePastedCompetition(groupTsv);
  assert.equal(groupParsed.items[0].firstChoiceApplicants, 10);
  assert.equal(groupParsed.items[0].first3, 4);
  assert.equal(groupParsed.items[0].hasStackBreakdown, true);
  assert.equal(groupParsed.items[0].hasSecondStackBreakdown, false);
});

test("handles adversarial 512KB malformed HTML and extreme spans in linear time", () => {
  const maxChars = 512 * 1024;
  const cases = [
    ["unclosed_td", ("<tr>" + "<td ".repeat(100000)).slice(0, maxChars)],
    ["unclosed_tr", ("<td></td>" + "<tr ".repeat(100000)).slice(0, maxChars)],
    ["unclosed_script", ("<tr><td>1</td></tr>" + "<script>".repeat(50000)).slice(0, maxChars)],
    [
      "max_colspan_rowspan",
      ("<table>" + "<tr><td colspan=32 rowspan=64>2027-03-01</td></tr>".repeat(9000) + "</table>").slice(0, maxChars),
    ],
    [
      "empty_rowspan",
      ("<table>" + "<tr><td rowspan=64></td></tr>".repeat(9000) + "</table>").slice(0, maxChars),
    ],
  ];
  for (const [name, payload] of cases) {
    const start = Date.now();
    assert.throws(() => parsePastedCompetition(payload), /인식할 수 있는 접수현황 행이 없습니다/);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 500, `${name} took ${elapsed}ms`);
  }

  const mixed = [
    "<table><tr><th>기관명</th><th>소집일자</th><th>공석</th><th>1지망</th></tr>",
    "<tr><td>강남구청<span </td><td>2027-03-18(목)</td><td>2</td><td>10</td></tr>",
    "<tr><td ",
    "<tr><td>서초구청</td><td>2027-04-01</td><td>1</td><td>5</td></tr></table>",
  ].join("");
  const parsed = parsePastedCompetition(mixed);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].insName, "강남구청<span");
  assert.equal(parsed.items[1].insName, "서초구청");
});

test("blocks paste-mode ReDoS payloads, enforces UTF-8 512KB cap, and rejects oversized rows/columns", () => {
  // ReDoS regression: normalizeDateCell & normalizeHeaderText must stay linear
  const dateRedos = "복무기관명\t소집일자\t공석\t1지망\n강남구청\t" + "a" + " ".repeat(200000) + "b\t1\t1";
  const dateRedosWeekday = "복무기관명\t소집일자\t공석\t1지망\n강남구청\t" + "a" + " ".repeat(50000) + "(월)" + " ".repeat(50000) + "x\t1\t5";
  const headerRedos = "복무기관명\t" + "(단위".repeat(50000) + "\t소집일자\t공석\t1지망\n강남구청\t비고\t2027-01-01\t1\t1";
  const headerRedosEnd = "복무기관명\t소집일자\t공석\t1지망\t" + "(단위".repeat(70000) + "\n강남구청\t2027-03-18\t1\t5\t비고";

  for (const payload of [dateRedos, dateRedosWeekday]) {
    const start = Date.now();
    assert.throws(() => parsePastedCompetition(payload), /인식할 수 있는 접수현황 행이 없습니다/);
    assert.ok(Date.now() - start < 500, "normalizeDateCell ReDoS exceeded 500ms");
  }

  for (const payload of [headerRedos, headerRedosEnd]) {
    const start = Date.now();
    const hRes = parsePastedCompetition(payload);
    assert.equal(hRes.items.length, 1);
    assert.equal(hRes.items[0].insName, "강남구청");
    assert.ok(Date.now() - start < 500, "normalizeHeaderText ReDoS exceeded 500ms");
  }

  // Multi-byte UTF-8 > 512 KiB rejected even when UTF-16 length < 512 * 1024
  assert.throws(() => parsePastedCompetition("가".repeat(180000)), /512KB/);

  // Fallback byte counter without TextEncoder must still count lone surrogates as 3-byte replacements.
  const fallbackPayload = "복무기관명\t소집일자\t공석\t1지망\n" + "\uD800가".repeat(90000);
  const savedTextEncoder = global.TextEncoder;
  try {
    global.TextEncoder = undefined;
    assert.throws(() => parsePastedCompetition(fallbackPayload), /512KB/);
  } finally {
    global.TextEncoder = savedTextEncoder;
  }
});

test("handles CSV mid-field quotes, UTF-8 BOM, zero vacancy, invalid dates, and bare 3/2/1/0 headers", () => {
  // Mid-field unescaped quote in CSV does not swallow subsequent columns/rows
  const midQuoteCsv = [
    "복무기관명,소집일자,공석,1지망",
    '강남"구청,2027-03-18,2,10',
    "서초구청,2027-04-01,1,5",
  ].join("\n");
  const midQuoteParsed = parsePastedCompetition(midQuoteCsv);
  assert.equal(midQuoteParsed.items.length, 2);
  assert.equal(midQuoteParsed.items[0].insName, '강남"구청');
  assert.equal(midQuoteParsed.items[0].firstChoiceApplicants, 10);
  assert.equal(midQuoteParsed.items[1].insName, "서초구청");

  // UTF-8 BOM prefix on both TSV and CSV
  const bomTsv = "\uFEFF복무기관명\t소집일자\t공석\t1지망\n강남구청\t2027-03-18\t2\t4";
  const bomCsv = "\uFEFF복무기관명,소집일자,공석,1지망\n서초구청,2027-04-15,3,6";
  assert.equal(parsePastedCompetition(bomTsv).items[0].insName, "강남구청");
  assert.equal(parsePastedCompetition(bomCsv).items[0].insName, "서초구청");

  // vacancy === 0 row: excluded from lowCompetitionSlots and rates remain 0
  const zeroVacancy = [
    "복무기관명\t소집일자\t공석\t1지망\t2지망\t원천분류3\t2스택\t1스택\t0스택",
    "강남구청\t2027-05-01\t0\t5\t2\t1\t1\t1\t2",
  ].join("\n");
  const zeroParsed = parsePastedCompetition(zeroVacancy);
  assert.equal(zeroParsed.items.length, 1);
  assert.equal(zeroParsed.items[0].vacancy, 0);
  assert.equal(zeroParsed.items[0].firstChoiceRate, 0);
  assert.equal(zeroParsed.items[0].secondChoiceRate, 0);
  assert.equal(zeroParsed.items[0].maxStackRate, 0);
  assert.equal(zeroParsed.summary.lowCompetitionSlots, 0);
  assert.equal(zeroParsed.summary.avgFirstChoiceRate, 0);

  // Invalid calendar date 2027-02-29 is rejected
  const invalidDate = "복무기관명\t소집일자\t공석\t1지망\n강남구청\t2027-02-29\t1\t5";
  assert.throws(() => parsePastedCompetition(invalidDate), /인식할 수 있는 접수현황 행이 없습니다/);

  // Bare 3/2/1/0 header fallback (first and second choice)
  const bareStacks = [
    "복무기관명\t소집일자\t공석\t3\t2\t1\t0\t3\t2\t1\t0",
    "강남구청\t2027-06-10\t2\t1\t2\t3\t4\t0\t1\t1\t2",
  ].join("\n");
  const bareParsed = parsePastedCompetition(bareStacks);
  assert.equal(bareParsed.items.length, 1);
  assert.equal(bareParsed.items[0].hasStackBreakdown, true);
  assert.equal(bareParsed.items[0].hasSecondStackBreakdown, true);
  assert.equal(bareParsed.items[0].firstChoiceApplicants, 10);
  assert.equal(bareParsed.items[0].first3, 1);
  assert.equal(bareParsed.items[0].secondChoiceApplicants, 4);
  assert.equal(bareParsed.items[0].second0, 2);
});

test("rejects oversized CSV and TSV row (>5000) and column (>64) counts in linear time", () => {
  // Exact boundary (5000 rows, 64 cols) is accepted for both CSV and TSV
  const exactColsHeaderCsv = ["복무기관명", "소집일자", "공석", "1지망", ...Array.from({ length: 60 }, (_, i) => `c${i}`)].join(",");
  const exactColsRowCsv = ["강남구청", "2027-03-18", "1", "5", ...Array(60).fill("")].join(",");
  assert.equal(parsePastedCompetition(`${exactColsHeaderCsv}\n${exactColsRowCsv}`).items.length, 1);

  const exactColsHeaderTsv = ["복무기관명", "소집일자", "공석", "1지망", ...Array.from({ length: 60 }, (_, i) => `c${i}`)].join("\t");
  const exactColsRowTsv = ["강남구청", "2027-03-18", "1", "5", ...Array(60).fill("")].join("\t");
  assert.equal(parsePastedCompetition(`${exactColsHeaderTsv}\n${exactColsRowTsv}`).items.length, 1);

  const exactRowsCsv = "기관명,소집일,공석,1지망\n" + "A,2027-03-18,1,5\n".repeat(4999);
  assert.equal(parsePastedCompetition(exactRowsCsv).items.length, 4999);

  const exactRowsTsv = "기관명\t소집일\t공석\t1지망\n" + "A\t2027-03-18\t1\t5\n".repeat(4999);
  assert.equal(parsePastedCompetition(exactRowsTsv).items.length, 4999);

  // Quoted multiline CSV with >5000 physical lines but <=5000 logical rows is accepted
  const multilineCsv = "기관명,소집일,공석,1지망\n" + '"강남\n구청",2027-03-18,1,5\n'.repeat(3000);
  const mlStart = Date.now();
  const mlParsed = parsePastedCompetition(multilineCsv);
  assert.equal(mlParsed.items.length, 3000);
  assert.equal(mlParsed.items[0].insName, "강남\n구청");
  assert.ok(Date.now() - mlStart < 500, "multiline CSV parsing exceeded 500ms");

  // Oversized rows (>5000) and columns (>64) are rejected in linear time
  const cases = [
    ["csv_rows_5001", "기관명,소집일,공석,1지망\n" + "A,2027-03-18,1,5\n".repeat(5000), /5000행/],
    ["csv_multiline_rows_5001", "기관명,소집일,공석,1지망\n" + '"A\nB",2027-03-18,1,5\n'.repeat(5000), /5000행/],
    ["tsv_rows_5001", "기관명\t소집일\t공석\t1지망\n" + "A\t2027-03-18\t1\t5\n".repeat(5000), /5000행/],
    ["csv_cols_65", "기관명,소집일,공석,1지망" + ",x".repeat(61) + "\nA,2027-03-18,1,5" + ",1".repeat(61), /64열/],
    ["tsv_cols_65", "기관명\t소집일\t공석\t1지망" + "\tx".repeat(61) + "\nA\t2027-03-18\t1\t5" + "\t1".repeat(61), /64열/],
    ["csv_many_commas", "a" + ",".repeat(200000) + "b", /64열/],
    ["tsv_many_tabs", "a" + "\t".repeat(200000) + "b", /64열/],
  ];
  for (const [name, payload, pattern] of cases) {
    const start = Date.now();
    assert.throws(() => parsePastedCompetition(payload), pattern, name);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 500, `${name} took ${elapsed}ms`);
  }
});

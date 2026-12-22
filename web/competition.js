(() => {
  "use strict";

  async function requestJson(path, {signal, body} = {}) {
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) {
      throw new Error("허용되지 않은 API 경로입니다.");
    }
    const options = {signal, cache: "no-store", redirect: "manual"};
    if (body !== undefined) {
      options.method = "POST";
      options.headers = {"Content-Type": "application/json"};
      options.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(path, options);
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new Error("서버에 연결할 수 없습니다. 접속 주소와 연결 상태를 확인해 주세요.");
    }
    if (response.type === "opaqueredirect") {
      throw new Error("API 요청이 다른 주소로 연결됐습니다. 공익맵 접속 주소를 확인해 주세요.");
    }
    const status = `HTTP ${response.status}`;
    const invalidResponse = `서버 응답을 읽을 수 없습니다 (${status}).`;
    const mediaType = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
    if (mediaType !== "application/json") throw new Error(invalidResponse);
    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new Error(invalidResponse);
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(invalidResponse);
    if (!response.ok) {
      throw new Error((typeof data.error === "string" && data.error) || `조회에 실패했습니다 (${status}).`);
    }
    return data;
  }

  const MAX_PASTE_BYTES = 512 * 1024;
  const MAX_PASTE_ROWS = 5000;
  const MAX_PASTE_COLS = 64;
  const MAX_PASTE_ITEMS = 5000;
  const MAX_HTML_TABLE_ROWS = MAX_PASTE_ROWS;
  const MAX_HTML_TABLE_COLS = MAX_PASTE_COLS;
  const MAX_DATE_CELL_CHARS = 40;
  const MAX_COUNT_CELL_CHARS = 32;
  const MAX_HEADER_CELL_CHARS = 128;

  function utf8ByteLength(text) {
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(text).length;
    }
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code <= 0x7f) bytes += 1;
      else if (code <= 0x7ff) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
        } else {
          bytes += 3;
        }
      } else bytes += 3;
    }
    return bytes;
  }

  function decodeHtmlEntities(text) {
    return text.replace(/&(#[0-9]+|#x[0-9a-fA-F]+|nbsp|amp|lt|gt|quot|apos);/gi, (full, entity) => {
      const lower = entity.toLowerCase();
      if (lower === "nbsp") return " ";
      if (lower === "amp") return "&";
      if (lower === "lt") return "<";
      if (lower === "gt") return ">";
      if (lower === "quot") return '"';
      if (lower === "apos") return "'";
      const isHex = lower.startsWith("#x");
      const cp = Number.parseInt(lower.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
        ? String.fromCodePoint(cp)
        : full;
    });
  }

  function cleanHtmlCell(raw) {
    const withoutBreaks = raw.replace(/<br\b[^<>]*>/gi, " ");
    const stripped = withoutBreaks.replace(/<[^<>]*>/g, "");
    return decodeHtmlEntities(stripped).replace(/\s+/g, " ").trim();
  }

  function mergeGroupHeaderRow(topCells, subCells) {
    const width = Math.max(topCells.length, subCells.length);
    let group = "";
    const merged = [];
    for (let idx = 0; idx < width; idx++) {
      const top = (topCells[idx] || "").trim();
      const sub = (subCells[idx] || "").trim();
      if (top) group = top;
      if (!sub) {
        merged.push(top);
      } else if (sub === top) {
        merged.push(sub);
      } else if (
        group &&
        /^(?:[0-3](?:회(?:\s*이상)?|스택)?|원천\s*분류\s*3|계|합계|경쟁률|지원(?:자|자수|인원)?|접수(?:인원)?)$/i.test(sub)
      ) {
        merged.push(`${group} ${sub}`);
      } else {
        merged.push(sub);
      }
    }
    return merged;
  }

  function extractHtmlTableRows(html) {
    const cleaned = html
      .replace(/<script\b[^<>]*>[\s\S]*?(?:<\/\s*script\b[^<>]*>|$)/gi, "")
      .replace(/<style\b[^<>]*>[\s\S]*?(?:<\/\s*style\b[^<>]*>|$)/gi, "");
    const rowRegex = /<tr\b[^<>]*>([\s\S]*?)(?:<\/\s*tr\b[^<>]*>|(?=<tr\b|<\/\s*(?:table|tbody|thead|tfoot)\b|$))/gi;
    const cellRegex = /<(t[hd])\b([^<>]*)>([\s\S]*?)(?:<\/\s*\1\b[^<>]*>|(?=<t[hd]\b|<\/?\s*tr\b|$))/gi;
    const rows = [];
    const spans = new Array(MAX_PASTE_COLS).fill(null);
    let rowMatch;
    let scannedRows = 0;
    let r = 0;
    while (
      r < MAX_PASTE_ROWS &&
      scannedRows < MAX_PASTE_ROWS * 2 &&
      (rowMatch = rowRegex.exec(cleaned)) !== null
    ) {
      scannedRows++;
      const cells = [];
      const pendingSpans = [];
      let hasHeaderCell = false;
      let hasDataCell = false;
      let sawCell = false;
      let cellMatch;
      let col = 0;
      const fillOccupied = () => {
        while (col < MAX_PASTE_COLS && spans[col]) {
          cells.push(spans[col].val);
          col++;
        }
      };
      cellRegex.lastIndex = 0;
      while ((cellMatch = cellRegex.exec(rowMatch[1])) !== null) {
        sawCell = true;
        fillOccupied();
        if (col >= MAX_PASTE_COLS) break;
        const tag = cellMatch[1].toLowerCase();
        const attrs = cellMatch[2] || "";
        const text = cleanHtmlCell(cellMatch[3] || "");
        if (tag === "th") hasHeaderCell = true;
        else hasDataCell = true;
        const colMatch = /\bcolspan\s*=\s*["']?(\d+)/i.exec(attrs);
        const rowSpanMatch = /\browspan\s*=\s*["']?(\d+)/i.exec(attrs);
        const rawCspan = colMatch ? Math.min(32, Math.max(1, Number(colMatch[1]))) : 1;
        const rawRspan = rowSpanMatch ? Math.min(64, Math.max(1, Number(rowSpanMatch[1]))) : 1;
        const cspan = Math.min(MAX_PASTE_COLS - col, rawCspan);
        const rspan = Math.min(MAX_PASTE_ROWS - r, rawRspan);
        for (let dc = 0; dc < cspan; dc++) {
          const val = dc === 0 ? text : "";
          cells.push(val);
          if (rspan > 1) pendingSpans.push([col + dc, rspan - 1, val]);
        }
        col += cspan;
      }
      if (sawCell) fillOccupied();
      if (cells.some(Boolean)) {
        for (let c = 0; c < MAX_PASTE_COLS; c++) {
          if (spans[c] && --spans[c].left <= 0) spans[c] = null;
        }
        for (const [c, left, val] of pendingSpans) spans[c] = { left, val };
        rows.push({ cells, hasHeaderCell, hasDataCell });
        r++;
      }
    }
    const maxScan = Math.min(rows.length - 1, 4);
    for (let i = 0; i < maxScan; i++) {
      const top = rows[i];
      const sub = rows[i + 1];
      if (
        top.hasHeaderCell &&
        !top.hasDataCell &&
        sub.hasHeaderCell &&
        !sub.hasDataCell &&
        top.cells.length === sub.cells.length &&
        top.cells.filter(Boolean).length >= 2 &&
        !sub.cells.some((c) => normalizeDateCell(c) !== null)
      ) {
        const merged = mergeGroupHeaderRow(top.cells, sub.cells);
        return [
          ...rows.slice(0, i).map((item) => item.cells),
          merged,
          ...rows.slice(i + 2).map((item) => item.cells),
        ];
      }
    }
    return rows.map((item) => item.cells);
  }

  function parseCsvRows(text) {
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"' && field === "") {
        inQuotes = true;
      } else if (ch === ",") {
        if (row.length + 1 >= MAX_PASTE_COLS) {
          throw new Error(`붙여넣은 표의 열 수가 너무 많습니다 (최대 ${MAX_PASTE_COLS}열).`);
        }
        row.push(field.trim());
        field = "";
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && text[i + 1] === "\n") i++;
        row.push(field.trim());
        if (row.some(Boolean)) {
          if (rows.length >= MAX_PASTE_ROWS) {
            throw new Error(`붙여넣은 표의 행 수가 너무 많습니다 (최대 ${MAX_PASTE_ROWS}행).`);
          }
          rows.push(row);
        }
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
    row.push(field.trim());
    if (row.some(Boolean)) {
      if (rows.length >= MAX_PASTE_ROWS) {
        throw new Error(`붙여넣은 표의 행 수가 너무 많습니다 (최대 ${MAX_PASTE_ROWS}행).`);
      }
      rows.push(row);
    }
    return rows;
  }

  function hasNonBlankTabLine(text) {
    let idx = text.indexOf("\t");
    while (idx !== -1) {
      let lineStart = idx;
      while (lineStart > 0 && text.charCodeAt(lineStart - 1) !== 10 && text.charCodeAt(lineStart - 1) !== 13) {
        lineStart--;
      }
      let lineEnd = idx + 1;
      while (lineEnd < text.length && text.charCodeAt(lineEnd) !== 10 && text.charCodeAt(lineEnd) !== 13) {
        lineEnd++;
      }
      if (text.slice(lineStart, lineEnd).trim() !== "") return true;
      idx = text.indexOf("\t", lineEnd);
    }
    return false;
  }

  function splitPlainTableRows(text) {
    if (!hasNonBlankTabLine(text)) {
      return parseCsvRows(text);
    }
    const lines = [];
    let start = 0;
    const len = text.length;
    while (start <= len) {
      let end = start;
      while (end < len) {
        const code = text.charCodeAt(end);
        if (code === 10 || code === 13) break;
        end++;
      }
      const line = text.slice(start, end);
      if (line.trim() !== "") {
        if (lines.length >= MAX_PASTE_ROWS) {
          throw new Error(`붙여넣은 표의 행 수가 너무 많습니다 (최대 ${MAX_PASTE_ROWS}행).`);
        }
        lines.push(line);
      }
      if (end >= len) break;
      start = end + (text.charCodeAt(end) === 13 && text.charCodeAt(end + 1) === 10 ? 2 : 1);
    }
    return lines.map((line) => {
      const parts = line.split("\t", MAX_PASTE_COLS + 1);
      if (parts.length > MAX_PASTE_COLS) {
        throw new Error(`붙여넣은 표의 열 수가 너무 많습니다 (최대 ${MAX_PASTE_COLS}열).`);
      }
      return parts.map((cell) => {
        const t = cell.trim();
        return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/""/g, '"').trim() : t;
      });
    });
  }

  function normalizeDateCell(cell) {
    const trimmed = String(cell ?? "").trim();
    if (!trimmed || trimmed.length > MAX_DATE_CELL_CHARS) return null;
    const t = trimmed
      .replace(/(?:\([월화수목금토일](?:요일)?\)|\[[월화수목금토일](?:요일)?\]|[월화수목금토일]요일)$/u, "")
      .trim();
    if (!t) return null;
    let y, m, d;
    let match = /^(20\d{2})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})\s*일?\.?$/.exec(t);
    if (match) {
      [, y, m, d] = match;
    } else {
      match = /^(20\d{2})(\d{2})(\d{2})$/.exec(t);
      if (!match) return null;
      [, y, m, d] = match;
    }
    const year = Number(y), month = Number(m), day = Number(d);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
    return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  function parseStrictCount(cell) {
    const t = String(cell ?? "").trim();
    if (!t || t.length > MAX_COUNT_CELL_CHARS || /[:%.]/.test(t)) return null;
    const match = /^([0-9]{1,3}(?:,[0-9]{3})*|[0-9]+)\s*(?:명|건)?$/.exec(t);
    if (!match) return null;
    const n = Number(match[1].replace(/,/g, ""));
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  function parseZeroableCount(cell) {
    const t = String(cell ?? "").trim();
    return (t === "-" || t === "없음") ? 0 : parseStrictCount(t);
  }

  function parseMappedCount(cell) {
    const t = String(cell ?? "").trim();
    if (!t || t === "-" || t === "없음") return 0;
    return parseStrictCount(t) ?? 0;
  }

  function normalizeHeaderText(cell) {
    const raw = String(cell ?? "").trim();
    if (!raw || raw.length > MAX_HEADER_CELL_CHARS) return "";
    return raw
      .replace(/\((?:명|건|회|계|합계|단위[^()]{0,32})\)/g, "")
      .replace(/[\s_()[\]·\-:/]/g, "")
      .toLowerCase();
  }

  function matchHeaderColumn(cell) {
    const raw = String(cell ?? "");
    if (raw.length > 120) return null;
    const h = normalizeHeaderText(raw);
    if (!h) return null;
    if (["복무기관명", "복무기관", "기관명", "기관"].includes(h)) return "insName";
    if (["소집일자", "소집일", "입영일자", "입영일", "소집예정일"].includes(h)) return "startDate";
    if (["공석", "공석수", "공석인원", "배정인원", "모집인원", "정원", "계획인원"].includes(h)) return "vacancy";
    if (["1지망", "1지망계", "1지망지원", "1지망지원자", "1지망지원자수", "1지망인원", "1지망접수", "지원", "지원계", "지원합계", "지원자", "지원자수", "지원인원", "지원현황", "접수계", "접수합계", "접수인원"].includes(h)) return "firstChoiceApplicants";
    if (["2지망", "2지망계", "2지망지원", "2지망지원자", "2지망지원자수", "2지망인원", "2지망접수"].includes(h)) return "secondChoiceApplicants";
    if (/^2지망.*(?:원천분류3|3스택|3회이상|3회|3)$/.test(h)) return "second3";
    if (/^2지망.*(?:2스택|2회|2)$/.test(h)) return "second2";
    if (/^2지망.*(?:1스택|1회|1)$/.test(h)) return "second1";
    if (/^2지망.*(?:0스택|0회|0)$/.test(h)) return "second0";
    if (/^(?:1지망)?(?:원천분류3|3스택|3회이상|3회)$/.test(h) || /^(?:1지망|지원현황|지원|접수).*(?:원천분류3|3스택|3회이상|3회|3)$/.test(h)) return "first3";
    if (/^(?:1지망)?(?:2스택|2회)$/.test(h) || /^(?:1지망|지원현황|지원|접수).*(?:2스택|2회|2)$/.test(h)) return "first2";
    if (/^(?:1지망)?(?:1스택|1회)$/.test(h) || /^(?:1지망|지원현황|지원|접수).*(?:1스택|1회|1)$/.test(h)) return "first1";
    if (/^(?:1지망)?(?:0스택|0회)$/.test(h) || /^(?:1지망|지원현황|지원|접수).*(?:0스택|0회|0)$/.test(h)) return "first0";
    if (["전공", "전공자", "전공자수", "전공지원", "전공지원자", "전공별도"].includes(h)) return "jeonGongApplicants";
    if (["기관코드", "복무기관코드", "코드"].includes(h)) return "institutionCode";
    if (["기관유형", "유형", "기관분류"].includes(h)) return "insType";
    if (["복무분야", "분야"].includes(h)) return "serviceField";
    if (["훈련부대", "입영부대", "부대", "입영부대명"].includes(h)) return "budae";
    if (["선복무", "선복무여부"].includes(h)) return "seonBokMuYn";
    if (["주소", "소재지", "복무기관주소"].includes(h)) return "address";
    return null;
  }

  function mapHeaderColumns(cells) {
    const map = Object.create(null);
    cells.forEach((cell, idx) => {
      let key = matchHeaderColumn(cell);
      if (
        (key === "first3" || key === "first2" || key === "first1" || key === "first0") &&
        Object.hasOwn(map, key)
      ) {
        const alt = "second" + key.slice(5);
        if (!Object.hasOwn(map, alt)) key = alt;
      }
      if (key && !Object.hasOwn(map, key)) map[key] = idx;
    });
    if (!Object.hasOwn(map, "first3") && !Object.hasOwn(map, "first2") && !Object.hasOwn(map, "first1") && !Object.hasOwn(map, "first0")) {
      const norms = cells.map(normalizeHeaderText);
      let assignedFirst = false;
      for (let i = 0; i + 3 < norms.length; i++) {
        if (/^(?:3\+?)$/.test(norms[i]) && norms[i + 1] === "2" && norms[i + 2] === "1" && norms[i + 3] === "0") {
          if (!assignedFirst) {
            map.first3 = i; map.first2 = i + 1; map.first1 = i + 2; map.first0 = i + 3;
            assignedFirst = true;
          } else if (!Object.hasOwn(map, "second3")) {
            map.second3 = i; map.second2 = i + 1; map.second1 = i + 2; map.second0 = i + 3;
          }
          i += 3;
        }
      }
    }
    return map;
  }

  function hasSubheaderRow(topCells, subCells) {
    if (!topCells || !subCells || topCells.filter(Boolean).length < 2) return false;
    if (subCells.some((c) => normalizeDateCell(c) !== null)) return false;
    return subCells.some((sub, idx) => {
      const s = String(sub ?? "").trim();
      const top = String(topCells[idx] ?? "").trim();
      return s &&
        /^(?:[0-3](?:회(?:\s*이상)?|스택)?|원천\s*분류\s*3|계|합계|경쟁률|지원(?:자|자수|인원)?|접수(?:인원)?)$/i.test(s) &&
        (!top || /^(?:1지망|2지망|지원|접수)/.test(top));
    });
  }

  function detectHeaderRow(rows) {
    const limit = Math.min(rows.length, 5);
    for (let r = 0; r < limit; r++) {
      const cells = rows[r];
      if (r + 1 < rows.length && hasSubheaderRow(cells, rows[r + 1])) {
        const mergedMap = mapHeaderColumns(mergeGroupHeaderRow(cells, rows[r + 1]));
        const coreCount = ["insName", "startDate", "vacancy", "firstChoiceApplicants"].filter((k) => Object.hasOwn(mergedMap, k)).length;
        if (coreCount >= 2 && (Object.hasOwn(mergedMap, "insName") || Object.hasOwn(mergedMap, "startDate"))) {
          return { rowIndex: r + 1, map: mergedMap };
        }
      }
      const map = mapHeaderColumns(cells);
      const coreCount = ["insName", "startDate", "vacancy", "firstChoiceApplicants"].filter((k) => Object.hasOwn(map, k)).length;
      if (coreCount >= 2 && (Object.hasOwn(map, "insName") || Object.hasOwn(map, "startDate"))) {
        return { rowIndex: r, map };
      }
    }
    return null;
  }

  function round1dp(value) {
    return Math.round(value * 10) / 10;
  }

  function computeMaxStack(item) {
    if (!item.hasStackBreakdown) return { label: "스택 분포 미제공", rate: 0 };
    const tiers = [
      ["원천 분류 3", item.first3],
      ["2스택", item.first2],
      ["1스택", item.first1],
      ["0스택", item.first0],
      ["3스택(2지망)", item.second3],
      ["2스택(2지망)", item.second2],
      ["1스택(2지망)", item.second1],
      ["0스택(2지망)", item.second0],
    ];
    const hit = tiers.find(([, count]) => count > 0);
    if (!hit) return { label: "지원자 없음", rate: 0 };
    return { label: hit[0], rate: item.vacancy ? round1dp(hit[1] / item.vacancy) : 0 };
  }

  function parsePastedCompetition(rawText) {
    const text = typeof rawText === "string" ? rawText : String(rawText ?? "");
    if (text.length > MAX_PASTE_BYTES || utf8ByteLength(text) > MAX_PASTE_BYTES) {
      throw new Error("붙여넣은 내용이 너무 큽니다 (최대 512KB).");
    }
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error("인식할 수 있는 접수현황 행이 없습니다. 복무기관명·소집일자·공석·지원인원이 포함된 표를 붙여넣어 주세요.");
    }
    const isHtml = /<\s*(?:table|tbody|thead|tr)\b/i.test(trimmed) && /<\s*t[dh]\b/i.test(trimmed);
    const rawRows = isHtml ? extractHtmlTableRows(trimmed) : splitPlainTableRows(trimmed);
    const header = detectHeaderRow(rawRows);
    const dataRows = header ? rawRows.slice(header.rowIndex + 1) : rawRows;
    const map = header?.map || null;
    const hasFirstStacks = Boolean(map && Object.hasOwn(map, "first3") && Object.hasOwn(map, "first2") && Object.hasOwn(map, "first1") && Object.hasOwn(map, "first0"));
    const hasSecondStacks = Boolean(map && Object.hasOwn(map, "second3") && Object.hasOwn(map, "second2") && Object.hasOwn(map, "second1") && Object.hasOwn(map, "second0"));

    const items = [];
    for (const cells of dataRows) {
      if (items.length >= MAX_PASTE_ITEMS) break;
      if (!cells.some(Boolean)) continue;
      let insName = "";
      let startDate = null;
      let vacancy = null;
      let firstChoice = null;
      let secondChoice = 0;
      let first3 = 0, first2 = 0, first1 = 0, first0 = 0;
      let second3 = 0, second2 = 0, second1 = 0, second0 = 0;
      let jeonGong = 0;
      let institutionCode = 0;
      let insType = "";
      let serviceFields = [];
      let budae = "";
      let seonBokMuYn = "N";
      let address = "";

      if (map) {
        if (Object.hasOwn(map, "insName")) insName = (cells[map.insName] || "").trim();
        if (Object.hasOwn(map, "startDate")) startDate = normalizeDateCell(cells[map.startDate]);
        if (Object.hasOwn(map, "vacancy")) vacancy = parseStrictCount(cells[map.vacancy]);
        if (Object.hasOwn(map, "firstChoiceApplicants")) firstChoice = parseZeroableCount(cells[map.firstChoiceApplicants]);
        if (Object.hasOwn(map, "secondChoiceApplicants")) secondChoice = parseMappedCount(cells[map.secondChoiceApplicants]);
        if (hasFirstStacks) {
          first3 = parseMappedCount(cells[map.first3]);
          first2 = parseMappedCount(cells[map.first2]);
          first1 = parseMappedCount(cells[map.first1]);
          first0 = parseMappedCount(cells[map.first0]);
          if (firstChoice == null) firstChoice = first3 + first2 + first1 + first0;
        }
        if (hasSecondStacks) {
          second3 = parseMappedCount(cells[map.second3]);
          second2 = parseMappedCount(cells[map.second2]);
          second1 = parseMappedCount(cells[map.second1]);
          second0 = parseMappedCount(cells[map.second0]);
          if (!Object.hasOwn(map, "secondChoiceApplicants")) secondChoice = second3 + second2 + second1 + second0;
        }
        if (Object.hasOwn(map, "jeonGongApplicants")) jeonGong = parseMappedCount(cells[map.jeonGongApplicants]);
        if (Object.hasOwn(map, "institutionCode")) {
          const codeNum = parseStrictCount(cells[map.institutionCode]);
          if (codeNum && codeNum > 0) institutionCode = codeNum;
        }
        if (Object.hasOwn(map, "insType")) insType = (cells[map.insType] || "").trim();
        if (Object.hasOwn(map, "serviceField")) {
          const sf = (cells[map.serviceField] || "").trim();
          if (sf && sf !== "-") serviceFields = sf.split(/[,/·]/).map((s) => s.trim()).filter(Boolean);
        }
        if (Object.hasOwn(map, "budae")) {
          const b = (cells[map.budae] || "").trim();
          budae = b === "-" ? "" : b;
        }
        if (Object.hasOwn(map, "seonBokMuYn")) {
          const s = (cells[map.seonBokMuYn] || "").trim().toUpperCase();
          if (s === "Y" || s === "선복무") seonBokMuYn = "Y";
        }
        if (Object.hasOwn(map, "address")) address = (cells[map.address] || "").trim();
      } else {
        const dateIdx = cells.findIndex((c) => normalizeDateCell(c) !== null);
        if (dateIdx < 0) continue;
        startDate = normalizeDateCell(cells[dateIdx]);
        let nameIdx = -1;
        for (let i = 0; i < cells.length; i++) {
          const c = cells[i].trim();
          if (!c || i === dateIdx || /[:%]/.test(c) || parseStrictCount(c) !== null || /^(?:Y|N)$/i.test(c)) continue;
          nameIdx = i;
          insName = c;
          break;
        }
        const counts = [];
        const startScan = Math.max(dateIdx, nameIdx) + 1;
        for (let i = startScan; i < cells.length; i++) {
          const rawCell = String(cells[i] ?? "").trim();
          const n = parseStrictCount(rawCell);
          if (n !== null) {
            counts.push(n);
          } else if (counts.length >= 2 && (!rawCell || rawCell === "-" || rawCell === "없음")) {
            break;
          }
        }
        if (counts.length < 2) {
          counts.length = 0;
          for (let i = 0; i < cells.length; i++) {
            if (i === dateIdx || i === nameIdx || (i === 0 && nameIdx > 0)) continue;
            const rawCell = String(cells[i] ?? "").trim();
            const n = parseStrictCount(rawCell);
            if (n !== null) {
              counts.push(n);
            } else if (counts.length >= 2 && (!rawCell || rawCell === "-" || rawCell === "없음")) {
              break;
            }
          }
        }
        if (counts.length >= 2) {
          vacancy = counts[0];
          firstChoice = counts[1];
          if (counts.length >= 3) secondChoice = counts[2];
        }
      }

      if (!insName || /^(?:합계|총계|소계|계)$/.test(insName.replace(/\s+/g, "")) || !startDate || vacancy == null || firstChoice == null) continue;

      const base = {
        institutionCode,
        insName,
        insType: insType || "붙여넣기 입력",
        address: address || null,
        workplaceNote: null,
        isHqAddress: false,
        serviceFields,
        restrictions: [],
        startDate,
        vacancy,
        firstChoiceApplicants: firstChoice,
        secondChoiceApplicants: secondChoice,
        first3, first2, first1, first0,
        second3, second2, second1, second0,
        jeonGongApplicants: jeonGong,
        budae,
        seonBokMuYn,
        hasStackBreakdown: hasFirstStacks,
        hasSecondStackBreakdown: hasSecondStacks,
        firstChoiceRate: vacancy ? round1dp(firstChoice / vacancy) : 0,
        secondChoiceRate: vacancy ? round1dp(secondChoice / vacancy) : 0,
        myStackCounts: null,
        distanceM: null,
        isPasted: true,
        matchedPublicCatalog: false,
      };
      const maxStack = computeMaxStack(base);
      base.maxStackLabel = maxStack.label;
      base.maxStackRate = maxStack.rate;
      items.push(base);
    }

    if (!items.length) {
      throw new Error("인식할 수 있는 접수현황 행이 없습니다. 복무기관명·소집일자·공석·지원인원이 포함된 표를 붙여넣어 주세요.");
    }

    const monthVacancy = Array(12).fill(0);
    const fieldSet = new Set();
    let totalVacancy = 0;
    let totalFirstChoice = 0;
    let lowCompetitionSlots = 0;
    for (const item of items) {
      const m = Number(item.startDate.slice(5, 7));
      if (m >= 1 && m <= 12) monthVacancy[m - 1] += item.vacancy;
      for (const f of item.serviceFields) fieldSet.add(f);
      totalVacancy += item.vacancy;
      totalFirstChoice += item.firstChoiceApplicants;
      if (item.vacancy > 0 && item.firstChoiceApplicants <= item.vacancy) lowCompetitionSlots++;
    }

    return {
      items,
      monthVacancy,
      availableServiceFields: [...fieldSet].sort((a, b) => a.localeCompare(b, "ko")),
      hasAnyStackBreakdown: items.some((i) => i.hasStackBreakdown),
      summary: {
        totalSlots: items.length,
        eligibleSlots: items.length,
        filteredOut: 0,
        totalVacancy,
        totalFirstChoice,
        avgFirstChoiceRate: totalVacancy ? round1dp(totalFirstChoice / totalVacancy) : 0,
        lowCompetitionSlots,
      },
    };
  }

  window.gongikApi = {requestJson};
  window.gongikPaste = {parsePastedCompetition, matchesBudaeFilter};
  if (typeof document === "undefined") return;

  const byId = (id) => document.getElementById(id);
  const form = byId("search-form");
  const tabs = [...document.querySelectorAll('.view-tabs [role="tab"]')];
  const district = byId("sigungu-select");
  const panel = byId("competition-panel");
  const address = byId("address-input");
  const year = byId("comp-year");
  const round = byId("comp-round");
  const stack = byId("comp-stack");
  const sort = byId("comp-sort");
  const search = byId("comp-search");
  const second = byId("comp-second");
  const dialog = byId("institution-history");
  let report = null;
  let queryKey = "";
  let pending = null;
  let historyRequest = null;
  let pastedItems = null;
  let pasteCatalogRequest = null;
  const publicCatalogBySigungu = new Map();

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function calendarControls(prefix, refresh) {
    const strip = byId(prefix + "-months");
    const field = byId(prefix + "-field");
    const budae = byId(prefix + "-budae");
    let month = "";
    let totals = [];
    function months() {
      strip.replaceChildren(...Array.from({ length: 13 }, (_, i) => {
        const value = i ? String(i) : "";
        const label = i ? i + "월" + (totals.length ? " (" + totals[i - 1] + ")" : "") : "전체";
        const button = element("button", label, "month-chip");
        button.type = "button";
        if (i && totals.length && prefix === "comp") {
          const bar = element("progress");
          bar.max = Math.max(1, ...totals);
          bar.value = totals[i - 1];
          bar.setAttribute("aria-hidden", "true");
          button.append(bar);
        }
        button.setAttribute("aria-pressed", String(month === value));
        button.onclick = () => {
          month = value;
          months();
          strip.children[i].focus();
          refresh();
        };
        return button;
      }));
    }
    function fields(names, selected) {
      field.replaceChildren(new Option("전체 분야", ""));
      for (const name of new Set([...names, selected].filter(Boolean))) field.add(new Option(name, name));
      field.value = selected;
    }
    months();
    return {
      values: () => ({ month, budae: budae.value, serviceField: field.value }),
      apply(state) {
        if (!state || typeof state !== "object") return;
        if (Object.hasOwn(state, "month")) month = /^(?:[1-9]|1[0-2])$/.test(state.month) ? String(state.month) : "";
        if (Object.hasOwn(state, "budae") && ["all","nonsan","other","none"].includes(state.budae)) budae.value = state.budae;
        if (Object.hasOwn(state, "serviceField")) fields(Array.from(field.options, o => o.value), state.serviceField || "");
        months();
      },
      render(counts, names) {
        totals = counts || [];
        months();
        fields(names || [], field.value);
      }
    };
  }
  const calendar = calendarControls("comp", () => loadCompetition());

  function fieldPills(names) {
    return (names || []).map(name => {
      const pill = element("span", name, "type-pill");
      pill.title = "기관 연간 계획 기준";
      return pill;
    });
  }

  function selectTabById(tabId) {
    const tab = tabs.find(b => b.id === tabId);
    if (!tab) return;
    for (const b of tabs) {
      const active = b === tab;
      b.setAttribute("aria-selected", String(active));
      b.tabIndex = active ? 0 : -1;
      byId(b.getAttribute("aria-controls")).hidden = !active;
      document.body.classList.toggle(b.id.replace("-tab", "-active"), active);
    }
    const hints = Object.assign(Object.create(null), {"competition-tab": "distance-hint", "zone-tab": "zone-address-hint", "portfolio-tab": "portfolio-address-hint"});
    address.required = tabId === "commute-tab" || tabId === "zone-tab";
    address.setAttribute("aria-describedby", ["privacy-hint", hints[tabId]].filter(Boolean).join(" "));
    if (tabId === "commute-tab") window.gongikCommute?.onSelect?.();
    if (tabId === "competition-tab") loadCompetition();
    if (tabId === "zone-tab") window.gongikZoneMap.onSelect();
    if (tabId === "portfolio-tab") window.gongikPortfolio.onSelect();
  }
  window.gongikTabs = { selectTabById };
  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => selectTabById(tab.id));
    tab.addEventListener("keydown", event => {
      const keyMap = Object.assign(Object.create(null), {Home: 0, End: tabs.length - 1, ArrowLeft: (i + tabs.length - 1) % tabs.length,
        ArrowRight: (i + 1) % tabs.length});
      const next = keyMap[event.key];
      if (next == null) return;
      event.preventDefault();
      tabs[next].focus();
      selectTabById(tabs[next].id);
    });
  });

  function clearPasteMode({clearInput = false} = {}) {
    pasteCatalogRequest?.abort();
    pasteCatalogRequest = null;
    if (!pending) panel.setAttribute("aria-busy", "false");
    pastedItems = null;
    byId("comp-paste-clear").hidden = true;
    byId("comp-paste-error").classList.add("hidden");
    byId("comp-paste-error").textContent = "";
    const status = byId("comp-status");
    status.setAttribute("role", "status");
    status.className = "";
    if (clearInput) byId("comp-paste-input").value = "";
  }

  function normalizeInstitutionName(name) {
    return String(name ?? "").replace(/\s+/g, "").toLocaleLowerCase();
  }

  function mergeCatalogEntries(sigunguCode, entries, originText = null, isFullCatalog = false) {
    if (!sigunguCode || !Array.isArray(entries)) return;
    const prev = publicCatalogBySigungu.get(sigunguCode) || {
      byCode: new Map(),
      byName: new Map(),
      distanceOrigin: null,
      fullDistanceOrigin: null,
      fullCatalogLoaded: false,
      lastSearchSig: null,
    };
    if (originText === "") {
      for (const rec of prev.byCode.values()) rec.distanceM = null;
      for (const rec of prev.byName.values()) rec.distanceM = null;
      prev.distanceOrigin = null;
      prev.fullDistanceOrigin = null;
    } else if (originText !== null && prev.distanceOrigin !== originText) {
      for (const rec of prev.byCode.values()) rec.distanceM = null;
      for (const rec of prev.byName.values()) rec.distanceM = null;
      prev.distanceOrigin = originText;
      prev.fullDistanceOrigin = null;
    }
    if (isFullCatalog) {
      prev.fullCatalogLoaded = true;
      prev.fullDistanceOrigin = originText || null;
    }
    for (const entry of entries) {
      const code = Number(entry.institutionCode || 0);
      const name = entry.insName || entry.name || "";
      const norm = normalizeInstitutionName(name);
      const existing = (code > 0 ? prev.byCode.get(code) : null) || (norm ? prev.byName.get(norm) : null);
      const mergedCode = code > 0 ? code : (existing?.institutionCode || 0);
      const restrictions = isFullCatalog
        ? (Array.isArray(entry.restrictions) ? entry.restrictions.slice() : [])
        : (Array.isArray(entry.restrictions) && entry.restrictions.length
          ? entry.restrictions.slice()
          : (existing?.restrictions ? existing.restrictions.slice() : []));
      const serviceFields = Array.isArray(entry.serviceFields) && entry.serviceFields.length
        ? entry.serviceFields.slice()
        : (existing?.serviceFields ? existing.serviceFields.slice() : []);
      const record = {
        institutionCode: mergedCode,
        insName: name || existing?.insName || "",
        insType: entry.insType || entry.type || existing?.insType || "",
        address: entry.address || existing?.address || null,
        workplaceNote: entry.workplaceNote || existing?.workplaceNote || null,
        isHqAddress: entry.isHqAddress !== undefined ? Boolean(entry.isHqAddress) : Boolean(existing?.isHqAddress),
        restrictions,
        serviceFields,
        distanceM: typeof entry.distanceM === "number"
          ? entry.distanceM
          : (entry.distanceM === null || originText === "" ? null : (existing?.distanceM ?? null)),
      };
      if (record.institutionCode > 0) prev.byCode.set(record.institutionCode, record);
      if (norm) prev.byName.set(norm, record);
    }
    publicCatalogBySigungu.set(sigunguCode, prev);
  }

  function currentPublicCatalog() {
    const sigungu = district.value;
    const lastSearch = window.gongikCommute?.getLastSearch?.();
    if (lastSearch && String(lastSearch.sigunguCode) === String(sigungu)) {
      const originText = address.value.trim();
      const sameOrigin = Boolean(originText && lastSearch.originInput === originText);
      const existing = publicCatalogBySigungu.get(sigungu);
      const sig = `${lastSearch.originInput || ""}:${lastSearch.items?.length || 0}:${lastSearch.unlocatedItems?.length || 0}`;
      if (!existing || existing.lastSearchSig !== sig) {
        const entries = [...(lastSearch.items || []), ...(lastSearch.unlocatedItems || [])]
          .map((e) => sameOrigin ? e : { ...e, distanceM: undefined });
        mergeCatalogEntries(sigungu, entries, sameOrigin ? originText : null, false);
        const updated = publicCatalogBySigungu.get(sigungu);
        if (updated) updated.lastSearchSig = sig;
      }
    }
    return publicCatalogBySigungu.get(sigungu) || null;
  }

  async function refreshPastedCatalog() {
    if (!pastedItems || panel.hidden) return;
    const errBox = byId("comp-paste-error");
    const sigungu = district.value;
    const originText = address.value.trim();
    const finishFast = () => {
      pasteCatalogRequest?.abort();
      pasteCatalogRequest = null;
      if (!pending) panel.setAttribute("aria-busy", "false");
      errBox.textContent = "";
      errBox.classList.add("hidden");
      applyPastedView();
    };
    if (!sigungu) {
      finishFast();
      return;
    }
    const existing = currentPublicCatalog();
    if (!originText) {
      mergeCatalogEntries(sigungu, [], "", false);
      if (existing?.fullCatalogLoaded) {
        finishFast();
        return;
      }
    } else if (existing && existing.fullCatalogLoaded && existing.fullDistanceOrigin === originText) {
      finishFast();
      return;
    }
    pasteCatalogRequest?.abort();
    const req = new AbortController();
    pasteCatalogRequest = req;
    panel.setAttribute("aria-busy", "true");
    try {
      const data = await requestJson("/api/institution-catalog", {
        signal: req.signal,
        body: originText ? { sigungu, address: originText } : { sigungu },
      });
      if (req.signal.aborted || !pastedItems) return;
      mergeCatalogEntries(sigungu, data.items || [], originText || "", true);
      errBox.textContent = "";
      errBox.classList.add("hidden");
      applyPastedView();
    } catch (err) {
      if (req.signal.aborted || !pastedItems) return;
      applyPastedView();
      const msg = (originText ? "공개 기관 거리 보강 실패: " : "공개 기관 목록 보강 실패: ") + err.message;
      errBox.textContent = msg;
      errBox.classList.remove("hidden");
      const box = byId("comp-paste-box");
      if (box && !box.open) {
        const status = byId("comp-status");
        status.setAttribute("role", "alert");
        status.className = "banner banner-error";
        status.textContent = msg;
      }
    } finally {
      if (pasteCatalogRequest === req) {
        pasteCatalogRequest = null;
        if (!pending) panel.setAttribute("aria-busy", "false");
      }
    }
  }

  function matchesLocalFilter(item, filter) {
    const restrictions = item.restrictions || [];
    const has = (kw) => restrictions.some((r) => r.includes(kw));
    switch (filter) {
      case "mental": return has("정신과질환");
      case "spine": return has("척추질환");
      case "criminal": return has("성범죄") || has("수형") || item.insType === "사회복지시설";
      case "asthma": return has("기관지천식");
      case "atopy": return has("아토피");
      case "seizure": return has("경련성");
      case "tattoo": return has("문신");
      case "no_welfare": return item.insType === "사회복지시설";
      default: return false;
    }
  }

  function matchesBudaeFilter(budaeRaw, filterValue) {
    const b = String(budaeRaw || "").trim();
    const isNonsan = b.includes("육군훈련소") || b.includes("논산");
    if (filterValue === "all") return true;
    if (filterValue === "nonsan") return isNonsan;
    if (filterValue === "other") return b !== "" && !isNonsan;
    if (filterValue === "none") return b === "";
    return true;
  }

  function applyPastedView() {
    if (!pastedItems) return;
    const status = byId("comp-status");
    const catalog = currentPublicCatalog();
    const activeFilters = new FormData(form).getAll("filter");
    const { month, budae, serviceField } = calendar.values();
    const seonVal = byId("comp-seon").value;
    const stackVal = stack.value === "" ? null : Number(stack.value);

    const originText = address.value.trim();
    const enriched = pastedItems.map((raw) => {
      const item = { ...raw, serviceFields: raw.serviceFields.slice(), restrictions: raw.restrictions.slice() };
      const match = item.institutionCode > 0
        ? (catalog?.byCode.get(item.institutionCode) || null)
        : (catalog?.byName.get(normalizeInstitutionName(item.insName)) || null);
      if (match) {
        if (!item.institutionCode && match.institutionCode) item.institutionCode = match.institutionCode;
        item.matchedPublicCatalog = item.institutionCode > 0;
        if (item.insType === "붙여넣기 입력" && match.insType) item.insType = match.insType;
        if (!item.address && match.address) item.address = match.address;
        if (match.workplaceNote) item.workplaceNote = match.workplaceNote;
        item.isHqAddress = match.isHqAddress;
        if (!item.restrictions.length && match.restrictions.length) item.restrictions = match.restrictions.slice();
        if (!item.serviceFields.length && match.serviceFields.length) item.serviceFields = match.serviceFields.slice();
        if (originText && catalog?.distanceOrigin === originText && item.distanceM == null && match.distanceM != null) {
          item.distanceM = match.distanceM;
        }
      }
      if (stackVal != null && item.hasStackBreakdown) {
        const tiers = [item.first0, item.first1, item.first2, item.first3];
        item.myStackCounts = {
          same: tiers[stackVal],
          higher: tiers.slice(stackVal + 1).reduce((a, b) => a + b, 0),
        };
      } else {
        item.myStackCounts = null;
      }
      return item;
    });

    const eligible = enriched.filter((item) => !activeFilters.some((f) => matchesLocalFilter(item, f)));
    const preMonth = eligible.filter((item) =>
      matchesBudaeFilter(item.budae, budae)
      && (seonVal === "all" || item.seonBokMuYn === seonVal)
    );
    const fieldSet = new Set();
    for (const item of preMonth) {
      for (const f of item.serviceFields) fieldSet.add(f);
    }
    const availableServiceFields = [...fieldSet].sort((a, b) => a.localeCompare(b, "ko"));

    const monthVacancy = Array(12).fill(0);
    const items = [];
    for (const item of preMonth) {
      if (serviceField && !item.serviceFields.includes(serviceField)) continue;
      const m = Number(item.startDate.slice(5, 7));
      if (m >= 1 && m <= 12) monthVacancy[m - 1] += item.vacancy;
      if (!month || String(m) === String(month)) items.push(item);
    }

    const totalVacancy = items.reduce((n, i) => n + i.vacancy, 0);
    const totalFirstChoice = items.reduce((n, i) => n + i.firstChoiceApplicants, 0);
    const summary = {
      totalSlots: pastedItems.length,
      eligibleSlots: items.length,
      filteredOut: pastedItems.length - items.length,
      totalVacancy,
      totalFirstChoice,
      avgFirstChoiceRate: totalVacancy ? round1dp(totalFirstChoice / totalVacancy) : 0,
      lowCompetitionSlots: items.filter((i) => i.vacancy > 0 && i.firstChoiceApplicants <= i.vacancy).length,
    };

    const synthetic = new URLSearchParams({ sigungu: district.value || "", pasted: "1" });
    if (stackVal != null) synthetic.set("myStack", String(stackVal));
    if (items.some((i) => i.distanceM != null)) synthetic.set("address", "1");
    queryKey = synthetic.toString();

    report = {
      fetchedAtMs: Date.now(),
      monthVacancy,
      availableServiceFields,
      total: pastedItems.length,
      filteredOut: summary.filteredOut,
      summary,
      items,
      isPasted: true,
    };

    sort.querySelector('[value="stack"]').disabled = !(stackVal != null && items.some((i) => i.hasStackBreakdown));
    sort.querySelector('[value="distance"]').disabled = !items.some((i) => i.distanceM != null);
    if (sort.selectedOptions[0]?.disabled) sort.value = "low";

    calendar.render(monthVacancy, availableServiceFields);
    renderSummary(summary);
    renderRows();
    status.setAttribute("role", "status");
    status.className = "banner banner-info";
    status.textContent = "붙여넣은 실시간 접수현황 " + pastedItems.length + "건을 브라우저에서 분석 중입니다 (서버·외부 전송 및 저장 없음).";
    byId("comp-results").hidden = false;
  }

  async function loadCompetition(force = false) {
    if (panel.hidden) return;
    if (pastedItems && !force) {
      refreshPastedCatalog();
      return;
    }
    const sigungu = byId("sigungu-select").value;
    const status = byId("comp-status");
    status.setAttribute("role", "status");
    status.className = "";
    if (!sigungu) {
      status.textContent = "경쟁률을 조회할 시·군·구를 선택해 주세요.";
      return;
    }
    const params = new URLSearchParams({ sigungu, year: year.value, round: round.value });
    if (address.value.trim()) params.set("address", address.value.trim());
    if (stack.value !== "") params.set("myStack", stack.value);
    const filters = new FormData(form).getAll("filter");
    if (filters.length) params.set("filters", filters.join(","));
    for (const [name, value] of Object.entries(calendar.values())) if (value) params.set(name, value);
    params.set("seonBokMu", byId("comp-seon").value);
    const key = params.toString();
    if (key === queryKey && (!force || pending)) return;
    if (pending) pending.abort();
    const request = new AbortController();
    pending = request;
    queryKey = key;
    report = null;
    byId("comp-results").hidden = true;
    byId("comp-summary").hidden = true;
    panel.setAttribute("aria-busy", "true");
    status.textContent = params.has("address") ? "경쟁률과 직선거리를 조회하고 있습니다…" : "경쟁률을 조회하고 있습니다…";
    try {
      const data = await requestJson("/api/competition", {signal: request.signal, body: Object.fromEntries(params)});
      if (request.signal.aborted || pastedItems) return;
      mergeCatalogEntries(sigungu, data.items, params.get("address") || null);
      report = data;
      sort.querySelector('[value="stack"]').disabled = !params.has("myStack");
      sort.querySelector('[value="distance"]').disabled = !params.has("address");
      if (sort.selectedOptions[0]?.disabled) sort.value = "low";
      calendar.render(data.monthVacancy, data.availableServiceFields);
      renderSummary(data.summary);
      renderRows();
      status.setAttribute("role", "status");
      status.textContent = "";
      byId("comp-results").hidden = false;
    } catch (err) {
      if (request.signal.aborted || pastedItems) return;
      queryKey = "";
      status.setAttribute("role", "alert");
      status.textContent = "조회 실패 · 다시 시도 (" + err.message + ") ";
      const retry = element("button", "다시 시도", "secondary-action");
      retry.type = "button";
      retry.onclick = () => loadCompetition(true);
      status.append(retry);
    } finally {
      if (pending === request) {
        pending = null;
        if (!pasteCatalogRequest) panel.setAttribute("aria-busy", "false");
      }
    }
  }

  form.addEventListener("submit", (event) => {
    if (!panel.hidden) {
      event.preventDefault();
      if (pastedItems && event.submitter !== byId("competition-submit")) {
        refreshPastedCatalog();
        return;
      }
      clearPasteMode();
      loadCompetition(true);
    }
  });
  form.addEventListener("change", (event) => {
    if (event.target === stack) sort.value = stack.value === "" ? "low" : "stack";
    if (event.target === district || event.target === year || event.target === round) {
      clearPasteMode();
    }
    if (event.target === address && pastedItems) {
      refreshPastedCatalog();
      return;
    }
    loadCompetition();
  });

  function rateText(rate) {
    return rate.toFixed(1) + ":1";
  }

  function fetchedTime() {
    return new Date(report.fetchedAtMs).toLocaleTimeString("ko-KR", {hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"});
  }

  function renderSummary(s) {
    const list = byId("comp-summary");
    list.replaceChildren();
    const metrics = [
      ["조건 부합 / 전체 소집일", s.eligibleSlots + " / " + s.totalSlots, "필터 제외 " + s.filteredOut + "건"],
      ["마지막 조회 시각", fetchedTime()],
      ["총 정원", s.totalVacancy + "명"],
      ["1지망 지원", s.totalFirstChoice + "명"],
      ["평균 1지망 경쟁률", s.totalVacancy ? rateText(s.avgFirstChoiceRate) : "—", "1지망 지원자 합계 ÷ 정원 합계"],
      ["1지망 정원 이하", s.lowCompetitionSlots + "건"],
    ];
    for (const [label, value, detail] of metrics) {
      const group = element("div");
      group.append(element("dt", label), element("dd", value));
      if (detail) group.lastChild.append(element("small", detail));
      list.append(group);
    }
    list.hidden = false;
  }

  function roundName(value) {
    return Number(value) === 1 ? "재학생입영원" : "본인선택";
  }

  function switchButton(y, r) {
    const button = element("button", r === Number(round.value) ? y + "년 같은 회차 보기" : roundName(r) + " 보기", "secondary-action");
    button.type = "button";
    button.addEventListener("click", () => {
      year.value = String(y);
      round.value = String(r);
      year.focus();
      loadCompetition();
    });
    return button;
  }

  function showEmpty() {
    const empty = byId("comp-empty");
    empty.replaceChildren();
    if (report.total === 0) {
      const y = Number(year.value);
      const r = Number(round.value);
      const districtName = byId("sigungu-select").selectedOptions[0]?.textContent || "";
      empty.append(element("p", districtName + " " + y + "년 " + roundName(r) + " 집계 자료가 없습니다"));
      const actions = element("div", null, "empty-actions");
      actions.append(switchButton(y > 2021 ? y - 1 : y + 1, r), switchButton(y, r === 1 ? 2 : 1));
      empty.append(element("small", "마지막 조회 시각: " + fetchedTime()), actions);
    } else {
      empty.append(element("p", "조건에 맞는 소집일 없음"));
      const reset = element("button", "로컬 필터 초기화", "secondary-action");
      reset.type = "button";
      reset.onclick = () => {
        const wasPasted = Boolean(report?.isPasted);
        search.value = "";
        calendar.apply({month: "", budae: "all", serviceField: ""});
        byId("comp-seon").value = "all";
        byId("filter-reset-btn").click();
        if (!wasPasted && !pending) {
          if (report) renderRows();
          else loadCompetition(true);
        }
      };
      empty.append(reset);
    }
  }

  function compare(a, b) {
    const dateOrder = a.startDate.localeCompare(b.startDate) || a.insName.localeCompare(b.insName, "ko");
    if (sort.value === "date") return dateOrder;
    if (sort.value === "stack") return (a.myStackCounts?.same ?? Infinity) - (b.myStackCounts?.same ?? Infinity) || dateOrder;
    if (sort.value === "distance") return (a.distanceM ?? Infinity) - (b.distanceM ?? Infinity) || dateOrder;
    if (!a.vacancy || !b.vacancy) return Number(!a.vacancy) - Number(!b.vacancy) || dateOrder;
    const rateOrder = a.firstChoiceApplicants / a.vacancy - b.firstChoiceApplicants / b.vacancy;
    return (sort.value === "high" ? -rateOrder : rateOrder) || dateOrder;
  }

  function rateBadge(item, choice) {
    if (!item.vacancy) return element("span", "산출 불가", "type-pill");
    const count = item[choice + "ChoiceApplicants"];
    const color = count >= item.vacancy * 5 ? "rate-high" : count <= item.vacancy ? "rate-low" : "";
    return element("span", rateText(item[choice + "ChoiceRate"]), "rate-badge " + color);
  }

  function breakdown(item, choice) {
    const missing = choice === "second" ? item.hasSecondStackBreakdown === false : item.hasStackBreakdown === false;
    if (missing) {
      return element("span", "스택 분포 미제공", "muted");
    }
    const counts = [3, 2, 1, 0].map((n) => item[choice + n]);
    return element("span", counts.join(" / "), "stack-counts");
  }

  function institutionButton(code, name, titleName = name) {
    if (!code) return element("span", name || "기관명 미상", "inst-name");
    const button = element("button", name || "기관 이력", "inst-name institution-link");
    button.type = "button";
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-expanded", "false");
    button.addEventListener("click", () => openHistory(code, button, titleName));
    return button;
  }
  function getState() {
    const {month, budae, serviceField} = calendar.values();
    return {year: year.value, round: round.value, month, budae, field: serviceField, seonBokMu: byId("comp-seon").value};
  }
  function applyPublicState(state) {
    for (const [control, value] of [[year,state.year], [round,state.round], [byId("comp-seon"),state.seonBokMu]]) {
      if ([...control.options].some(o => o.value === value)) control.value = value;
    }
    calendar.apply({...state, serviceField: state.field});
  }
  function visibleItems() {
    const needle = search.value.trim().toLocaleLowerCase();
    return (report?.items || []).filter(s => s.insName.toLocaleLowerCase().includes(needle)).sort(compare);
  }
  function exportCsvData() {
    return {filename: "소집일별-경쟁률.csv", headers: ["기관 코드","기관명","소집일","부대","정원","1지망 지원","2지망 지원","전공자 (별도)"],
      rows: visibleItems().map(i => [i.institutionCode,i.insName,i.startDate,i.budae,i.vacancy,i.firstChoiceApplicants,i.secondChoiceApplicants,i.jeonGongApplicants])};
  }
  window.competition = { institutionButton, calendarControls, fieldPills, getState, applyPublicState, exportCsvData, parsePastedCompetition };

  function cell(label, ...parts) {
    const td = element("td");
    td.dataset.label = label;
    td.append(...parts);
    return td;
  }

  function headingRow(row, labels) {
    row.replaceChildren(...labels.map((label) => {
      const th = element("th", label);
      th.scope = "col";
      return th;
    }));
  }

  function renderRows() {
    if (!report) return;
    const items = visibleItems();
    const request = new URLSearchParams(queryKey);
    const showStack = request.has("myStack");
    const showDistance = request.has("address");
    byId("comp-count").textContent = items.length + "개 소집일";
    byId("comp-table").hidden = !items.length;
    byId("comp-empty").hidden = !!items.length;
    if (!items.length) {
      showEmpty();
      return;
    }
    const stacks = "1지망 원천분류 3 / 2 / 1 / 0스택";
    const labels = ["기관명", "소집일", "정원", "1지망 경쟁률", stacks];
    if (showStack) labels.push("내 스택 지원 현황");
    if (second.checked) labels.push("2지망 경쟁률", "2지망 3 / 2 / 1 / 0스택");
    if (showDistance) labels.push("직선거리");
    headingRow(byId("comp-head"), labels);
    const body = document.createDocumentFragment();
    for (const item of items) {
      const row = element("tr");
      const name = element("div");
      name.append(institutionButton(item.isPasted && !(item.matchedPublicCatalog && item.institutionCode > 0) ? 0 : item.institutionCode, item.insName), element("span", item.insType, "inst-meta"));
      name.append(...fieldPills(item.serviceFields), element("span", item.budae || "부대 미기재", "type-pill"));
      if (item.seonBokMuYn === "Y") name.append(element("span", "선복무", "type-pill"));
      if (item.jeonGongApplicants > 0) name.append(element("span", "전공 " + item.jeonGongApplicants + "명 (합계 별도)", "type-pill"));
      if (!item.isPasted || (item.matchedPublicCatalog && item.institutionCode > 0)) {
        if (item.institutionCode > 0 || (!item.isPasted && item.address)) {
          const commute = element("button", "통근·경로 확인", "secondary-action");
          commute.type = "button";
          commute.setAttribute("aria-haspopup", "dialog");
          commute.onclick = () => {
            if (address.value.trim()) {
              window.gongikZoneMap.openRouteDetail({address: address.value.trim(), sigungu: Number(district.value),
                code: item.institutionCode || undefined, name: item.name || item.insName,
                instAddress: item.isPasted ? undefined : item.address, workplaceNote: item.workplaceNote});
              return;
            }
            window.gongikTabs.selectTabById("commute-tab");
            byId("error-banner").textContent = "통근 경로를 확인하려면 출발지를 입력해 주세요.";
            byId("error-banner").classList.remove("hidden");
            address.focus();
          };
          name.append(commute);
        }
        name.append(window.gongikPortfolio.bookmarkButton({institutionCode: item.institutionCode,
          sigunguCode: Number(request.get("sigungu")), name: item.insName, type: item.insType}));
      } else {
        name.append(element("span", "붙여넣기 전용 (공개 기관 매칭 시 경로·찜 가능)", "inst-meta"));
      }
      if (item.restrictions.length) name.append(element("span", "제한 · " + item.restrictions.join(", "), "inst-meta restrict-meta"));
      const first = element("div");
      first.append(rateBadge(item, "first"), element("small", item.firstChoiceApplicants + "명 지원", "sub-detail"));
      const stackCell = element("div");
      stackCell.append(breakdown(item, "first"));
      if (item.hasStackBreakdown !== false) {
        stackCell.append(element("small",
          item.maxStackLabel + (item.vacancy && item.maxStackLabel !== "지원자 없음" ? " · " + rateText(item.maxStackRate) : ""), "sub-detail"));
      }
      row.append(cell(labels[0], name), cell(labels[1], element("time", item.startDate)),
        cell(labels[2], element("span", item.vacancy + "명")), cell(labels[3], first), cell(stacks, stackCell));
      if (showStack) {
        const counts = item.myStackCounts;
        row.append(cell("내 스택 지원 현황", element("span", counts ? "같은 스택 " + counts.same + "명 · 상위 스택 " + counts.higher + "명" : "미제공")));
      }
      if (second.checked) {
        const details = element("div");
        details.append(rateBadge(item, "second"), element("small", item.secondChoiceApplicants + "명 지원", "sub-detail"));
        row.append(cell("2지망 경쟁률", details), cell("2지망 3 / 2 / 1 / 0스택", breakdown(item, "second")));
      }
      if (showDistance) {
        const m = item.distanceM;
        row.append(cell("직선거리", element("span", m == null ? "미확인" : item.isHqAddress ? "본청 약 " + (m / 1000).toFixed(2) + " km (실제 배치지 미정)" : m < 1000 ? m + " m" : (m / 1000).toFixed(2) + " km")));
      }
      body.append(row);
    }
    byId("comp-body").replaceChildren(body);
  }
  sort.addEventListener("change", renderRows);
  search.addEventListener("input", renderRows);
  second.addEventListener("change", renderRows);

  function historyTable(title, headers, rows) {
    const section = element("section");
    section.append(element("h3", title));
    if (!rows.length) {
      section.append(element("p", "표시할 자료가 없습니다.", "muted"));
      return section;
    }
    const wrap = element("div", null, "table-wrap");
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", title + " 표");
    const table = element("table", null, "results-table");
    table.setAttribute("aria-label", title);
    headingRow(table.createTHead().insertRow(), headers);
    const body = table.createTBody();
    for (const values of rows) {
      const tr = body.insertRow();
      values.forEach((value, i) => tr.append(cell(headers[i], element("span", value))));
    }
    wrap.append(table);
    section.append(wrap);
    return section;
  }

  let lastHistoryButton = null;
  async function openHistory(code, button, titleName) {
    if (historyRequest) historyRequest.abort();
    const request = new AbortController();
    historyRequest = request;
    if (lastHistoryButton && lastHistoryButton !== button) {
      lastHistoryButton.setAttribute("aria-expanded", "false");
    }
    lastHistoryButton = button || null;
    const displayName = (titleName || button?.textContent || "기관").trim();
    const content = byId("history-content");
    byId("history-title").textContent = displayName + " · 모집 이력";
    const status = element("p", "기관 이력을 조회하고 있습니다…");
    status.setAttribute("role", "status");
    content.replaceChildren(status);
    button?.setAttribute("aria-expanded", "true");
    dialog.setAttribute("aria-busy", "true");
    if (!dialog.open) {
      button?.focus?.();
      dialog.showModal();
    }
    try {
      const data = await requestJson("/api/institution-history?code=" + encodeURIComponent(code), {signal: request.signal});
      if (request.signal.aborted) return;
      const s = data.summary;
      status.textContent = "모집 기록 " + s.totalRecords + "건 · 평균 1지망 경쟁률 " + (s.totalVacancy ? rateText(s.avgFirstChoiceRate) : "—");
      content.append(historyTable("연도별 복무분야 · 정원", ["연도", "복무분야", "정원"],
        data.yearPlans.map((p) => [p.year, p.serviceFieldName, p.vacancy + "명"])));
      content.append(historyTable("소집일별 역대 경쟁률", ["접수년도", "회차", "소집일", "정원", "1지망 경쟁률", "2지망 경쟁률"],
        data.records.map((r) => [r.year, roundName(r.round), r.startDate, r.vacancy + "명",
          r.vacancy ? rateText(r.firstChoiceRate) : "정원 없음", r.vacancy ? rateText(r.secondChoiceRate) : "정원 없음"])));
    } catch (err) {
      if (!request.signal.aborted) {
        status.setAttribute("role", "alert");
        status.textContent = err.message;
        const retry = element("button", "다시 시도", "secondary-action");
        retry.type = "button";
        retry.addEventListener("click", () => openHistory(code, button, displayName));
        content.append(retry);
      }
    } finally {
      if (historyRequest === request) {
        historyRequest = null;
        dialog.setAttribute("aria-busy", "false");
      }
    }
  }

  byId("comp-paste-apply").addEventListener("click", () => {
    const errBox = byId("comp-paste-error");
    try {
      const parsed = parsePastedCompetition(byId("comp-paste-input").value);
      pending?.abort();
      pending = null;
      panel.setAttribute("aria-busy", "false");
      pastedItems = parsed.items;
      errBox.textContent = "";
      errBox.classList.add("hidden");
      byId("comp-paste-clear").hidden = false;
      applyPastedView();
      refreshPastedCatalog();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
    }
  });
  byId("comp-paste-sample").addEventListener("click", () => {
    byId("comp-paste-input").value = [
      "복무기관명\t소집일자\t공석\t1지망\t2지망\t원천분류3\t2스택\t1스택\t0스택\t전공\t훈련부대\t선복무",
      "강남구청\t2027-01-07\t1\t181\t91\t23\t34\t53\t71\t0\t육군훈련소\tN",
      "강남구도시관리공단\t2027-02-18\t2\t5\t3\t0\t1\t2\t2\t1\t육군훈련소\tN",
    ].join("\n");
    byId("comp-paste-error").classList.add("hidden");
  });
  byId("comp-paste-clear").addEventListener("click", () => {
    clearPasteMode({ clearInput: true });
    loadCompetition(true);
  });

  dialog.addEventListener("close", () => {
    if (historyRequest) historyRequest.abort();
    historyRequest = null;
    dialog.setAttribute("aria-busy", "false");
    if (lastHistoryButton) {
      lastHistoryButton.setAttribute("aria-expanded", "false");
      if (document.contains(lastHistoryButton)) lastHistoryButton.focus();
    }
  });
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog || (event.clientX === 0 && event.clientY === 0)) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  });
})();

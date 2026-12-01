/* 금융소득노트 계산 엔진 — 화면과 분리된 순수 함수 모음 (브라우저·Node 공용) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FinEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------- 날짜 유틸 (YYYY-MM-DD 문자열, UTC 기준) ---------- */
  const DAY = 86400000;
  function toMs(d) { const [y, m, dd] = d.split('-').map(Number); return Date.UTC(y, m - 1, dd); }
  function fromMs(ms) { return new Date(ms).toISOString().slice(0, 10); }
  function days(a, b) { return Math.round((toMs(b) - toMs(a)) / DAY); }
  function addDays(d, n) { return fromMs(toMs(d) + n * DAY); }
  function ymd(y, m, d) { return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
  function lastDay(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
  function addMonths(d, n, keepDay) {
    const [y, m, dd] = d.split('-').map(Number);
    const t = (m - 1) + n; const ny = y + Math.floor(t / 12); const nm = ((t % 12) + 12) % 12 + 1;
    return ymd(ny, nm, Math.min(keepDay || dd, lastDay(ny, nm)));
  }
  function monthsBetween(a, b) {
    const [y1, m1, d1] = a.split('-').map(Number); const [y2, m2, d2] = b.split('-').map(Number);
    let n = (y2 - y1) * 12 + (m2 - m1); if (d2 < d1 && d2 !== lastDay(y2, m2)) n -= 1; return Math.max(n, 0);
  }
  function today() { const t = new Date(); return ymd(t.getFullYear(), t.getMonth() + 1, t.getDate()); }
  const yearOf = d => Number(d.slice(0, 4));
  const monthOf = d => Number(d.slice(5, 7));
  const floor = Math.floor;

  /* ---------- 세금 ---------- */
  function netOf(gross, rate) { return gross - floor(gross * (rate ?? 15.4) / 100); }
  function grossFromNet(net, rate) { return Math.round(net / (1 - (rate ?? 15.4) / 100)); }

  /* ---------- 파킹통장 구간 금리 ---------- */
  function tiersAt(p, d) {
    let tiers = p.tiers || [];
    (p.rateHistory || []).slice().sort((a, b) => a.from.localeCompare(b.from))
      .forEach(h => { if (h.from <= d) tiers = h.tiers; });
    return tiers;
  }
  // 하루치 이자(원 미만 포함 실수). tiers: [{upTo: 금액 또는 null, rate: %}] 오름차순
  function parkingDaily(balance, tiers) {
    let left = balance, prev = 0, sum = 0;
    for (const t of tiers) {
      const cap = t.upTo == null ? Infinity : t.upTo;
      const amt = Math.max(Math.min(left, cap - prev), 0);
      sum += amt * (t.rate / 100) / 365; left -= amt; prev = cap;
      if (left <= 0) break;
    }
    return sum;
  }
  function parkingInterest(p, from, to) { // [from, to) 기간
    let s = 0; for (let d = from; d < to; d = addDays(d, 1)) s += parkingDaily(p.principal, tiersAt(p, d));
    return floor(s + 1e-9);
  }

  /* ---------- 상품별 이자 지급 일정 ---------- */
  // 반환: [{pid, date, gross, kind:'maturity'|'periodic'}]
  function scheduleFor(p, horizonYear) {
    const out = [], r = (p.rate || 0) / 100;
    const push = (date, gross, kind) => out.push({ pid: p.id, date, gross: Math.max(floor(gross + 1e-9), 0), kind });
    const end = p.status === 'closed' ? p.closedDate : null;
    const alive = d => !end || d <= end;
    if (p.type === 'deposit') {
      if (!p.start || !p.maturity) return out;
      if (p.payMode === 'monthly') {
        let prev = p.start, i = 1, keep = Number(p.start.slice(8, 10));
        while (true) {
          const d = addMonths(p.start, i++, keep); if (d > p.maturity) break;
          if (alive(d)) push(d, p.principal * r * days(prev, d) / 365, 'periodic'); prev = d;
        }
      } else if (alive(p.maturity)) {
        let g;
        if (p.calc === 'compound') g = p.principal * (Math.pow(1 + r / 12, monthsBetween(p.start, p.maturity)) - 1);
        else g = p.principal * r * days(p.start, p.maturity) / 365;
        push(p.maturity, g, 'maturity');
      }
    } else if (p.type === 'saving') {
      if (!p.start || !p.maturity || !alive(p.maturity)) return out;
      if (p.savingKind === 'free') {
        const g = (p.txns || []).filter(t => t.kind !== 'out')
          .reduce((s, t) => s + t.amount * r * Math.max(days(t.date, p.maturity), 0) / 365, 0);
        push(p.maturity, g, 'maturity');
      } else {
        const n = monthsBetween(p.start, p.maturity);
        push(p.maturity, p.monthly * r * (n * (n + 1) / 2) / 12, 'maturity');
      }
    } else if (p.type === 'parking') {
      if (!p.start) return out;
      const payDay = p.payDay || Number(p.start.slice(8, 10));
      let prev = p.start;
      let [y, m] = p.start.split('-').map(Number);
      while (y <= horizonYear) {
        const d = ymd(y, m, Math.min(payDay, lastDay(y, m)));
        if (d > prev) {
          const stop = end && end < d ? end : d;
          if (stop > prev) push(stop, parkingInterest(p, prev, stop), 'periodic');
          if (end && end < d) break;
          prev = d;
        }
        m++; if (m > 12) { m = 1; y++; }
      }
    }
    return out;
  }

  /* ---------- 연도 집계 ---------- */
  const isTaxable = p => !p || !p.taxType || p.taxType === 'general';
  // state: {products, ledger}; opt: {today, defer: Set(pid)}
  function yearSummary(state, year, opt = {}) {
    const now = opt.today || today(); const defer = opt.defer || new Set();
    const products = state.products || []; const byId = Object.fromEntries(products.map(p => [p.id, p]));
    const months = Array.from({ length: 12 }, () => ({ total: 0, items: [] }));
    let confirmed = 0, due = 0, planned = 0;
    const ledgerKeys = new Set();
    (state.ledger || []).forEach(l => { if (l.pid) ledgerKeys.add(l.pid + '|' + l.date.slice(0, 7)); });
    (state.ledger || []).forEach(l => {
      if (yearOf(l.date) !== year || l.taxType === 'exempt') return;
      confirmed += l.gross; const mo = months[monthOf(l.date) - 1];
      mo.total += l.gross; mo.items.push({ label: l.label || (byId[l.pid] && byId[l.pid].name) || '수령', gross: l.gross, status: 'confirmed' });
    });
    products.filter(isTaxable).forEach(p => {
      scheduleFor(p, year + 1).forEach(s => {
        let date = s.date;
        if (defer.has(p.id) && s.kind === 'maturity') date = addMonths(date, 12); // 가상 이연
        if (yearOf(date) !== year) return;
        if (ledgerKeys.has(p.id + '|' + s.date.slice(0, 7))) return; // 이중 집계 방지
        const st = date <= now ? 'due' : 'planned';
        if (st === 'due') due += s.gross; else planned += s.gross;
        const mo = months[monthOf(date) - 1]; mo.total += s.gross;
        mo.items.push({ label: p.name, gross: s.gross, status: st, est: true });
      });
    });
    return { year, confirmed, due, planned, total: confirmed + due + planned, months };
  }

  /* ---------- 실시간 누적 이자 ---------- */
  function balanceAt(p, d) {
    if (p.type === 'deposit') return p.principal;
    if (p.type === 'parking') return p.principal;
    if (p.type === 'saving') {
      if (p.savingKind === 'free') return (p.txns || []).filter(t => t.date <= d).reduce((s, t) => s + (t.kind === 'out' ? -t.amount : t.amount), 0);
      return p.monthly * Math.min(monthsBetween(p.start, d) + 1, monthsBetween(p.start, p.maturity));
    }
    return 0;
  }
  function activeAt(p, d) {
    if (p.status === 'closed' || !p.start || d < p.start) return false;
    if (p.maturity && d >= p.maturity) return false;
    return ['deposit', 'saving', 'parking'].includes(p.type);
  }
  function perDay(p, d) {
    if (!activeAt(p, d)) return 0;
    if (p.type === 'parking') return parkingDaily(p.principal, tiersAt(p, d));
    return balanceAt(p, d) * (p.rate / 100) / 365;
  }
  // 가입일부터 오늘 0시까지 쌓인 이자(세전, 추정)
  function accruedTo(p, d) {
    if (!p.start || p.status === 'closed') return 0;
    const stop = p.maturity && p.maturity < d ? p.maturity : d;
    if (p.type === 'deposit' && p.payMode !== 'monthly') return p.principal * (p.rate / 100) * Math.max(days(p.start, stop), 0) / 365;
    if (p.type === 'saving') {
      let s = 0; for (let x = p.start; x < stop; x = addDays(x, 1)) s += balanceAt(p, x) * (p.rate / 100) / 365; return s;
    }
    // 월지급 예금·파킹: 마지막 지급일 이후 쌓인 분
    const paid = scheduleFor(p, yearOf(d)).filter(s => s.date <= d).map(s => s.date).pop() || p.start;
    if (p.type === 'parking') { let s = 0; for (let x = paid; x < stop; x = addDays(x, 1)) s += parkingDaily(p.principal, tiersAt(p, x)); return s; }
    return p.principal * (p.rate / 100) * Math.max(days(paid, stop), 0) / 365;
  }
  function liveStats(products, d) {
    d = d || today();
    const list = products.filter(p => activeAt(p, d));
    const daily = list.reduce((s, p) => s + perDay(p, d), 0);
    const accrued = list.reduce((s, p) => s + accruedTo(p, d), 0);
    const principal = list.reduce((s, p) => s + balanceAt(p, d), 0);
    const byType = {}; list.forEach(p => { byType[p.type] = (byType[p.type] || 0) + balanceAt(p, d); });
    return { daily, perSecond: daily / 86400, monthly: daily * 365 / 12, yearly: daily * 365, accrued, principal, byType };
  }

  /* ---------- 연금저축·IRP 세액공제 ---------- */
  const LIMIT_PENSION = 6000000, LIMIT_TOTAL = 9000000;
  function pensionSummary(accounts, year, opt = {}) {
    const now = opt.today || today(); const rate = opt.creditRate ?? 13.2;
    let ps = 0, irp = 0, psPlan = 0, irpPlan = 0;
    (accounts || []).forEach(a => {
      const isIrp = a.kind === 'irp'; let paid = 0, plan = 0; const paidMonths = new Set();
      (a.payments || []).forEach(x => { if (yearOf(x.date) === year) { paid += x.amount; paidMonths.add(monthOf(x.date)); } });
      // 남은 달 자동납입 예정(이번 달 이후, 이미 기록된 달 제외)
      if (a.monthly > 0 && yearOf(now) <= year) {
        const fromM = yearOf(now) === year ? monthOf(now) : 1;
        const openM = a.opened && yearOf(a.opened) === year ? monthOf(a.opened) : (a.opened && yearOf(a.opened) > year ? 13 : 1);
        for (let mth = Math.max(fromM, openM); mth <= 12; mth++) if (!paidMonths.has(mth)) plan += a.monthly;
      }
      if (isIrp) { irp += paid; irpPlan += plan; } else { ps += paid; psPlan += plan; }
    });
    const recog = (p, i) => { const a = Math.min(p, LIMIT_PENSION); return a + Math.min(i, LIMIT_TOTAL - a); };
    const recognized = recog(ps, irp), recognizedWithPlan = recog(ps + psPlan, irp + irpPlan);
    return {
      pensionSaving: ps, irp, psPlan, irpPlan, recognized, recognizedWithPlan, creditRate: rate,
      refund: floor(recognized * rate / 100), refundWithPlan: floor(recognizedWithPlan * rate / 100),
      remainingPension: Math.max(LIMIT_PENSION - ps, 0), remainingTotal: Math.max(LIMIT_TOTAL - recognized, 0),
      overPension: Math.max(ps - LIMIT_PENSION, 0)
    };
  }

  /* ---------- 가이드 ---------- */
  function maxExtraPrincipal(remaining, ratePct, months) {
    if (remaining <= 0 || ratePct <= 0 || months <= 0) return 0;
    return floor(remaining / (ratePct / 100 * months / 12));
  }

  /* ---------- 엑셀/CSV 행 처리 ---------- */
  function normDate(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number' && v > 20000 && v < 80000) return fromMs(Date.UTC(1899, 11, 30) + Math.round(v) * DAY); // 엑셀 일련번호
    const s = String(v).trim(); let m;
    if ((m = s.match(/^(\d{4})[.\-\/년\s]*(\d{1,2})[.\-\/월\s]*(\d{1,2})/))) return ymd(+m[1], +m[2], +m[3]);
    if ((m = s.match(/^(\d{4})(\d{2})(\d{2})/))) return ymd(+m[1], +m[2], +m[3]);
    return null;
  }
  function normAmount(v) {
    if (typeof v === 'number') return v;
    if (v == null) return 0; const s = String(v).replace(/[^\d.\-]/g, ''); return s ? Number(s) : 0;
  }
  const clean = s => String(s ?? '').replace(/\s/g, '');
  function findHeader(rows, keys) {
    for (let i = 0; i < Math.min(rows.length, 30); i++) {
      const cells = rows[i].map(clean);
      const idx = keys.map(k => cells.findIndex(c => c === k || c.includes(k)));
      if (idx.every(x => x >= 0)) return { row: i, idx };
    }
    return null;
  }
  // map: {date: 열번호, amount: 열번호, memo: 열번호|-1}, headerRow
  function extractRows(rows, map, headerRow, taxRate) {
    const out = [];
    for (let i = headerRow + 1; i < rows.length; i++) {
      const r = rows[i]; const date = normDate(r[map.date]); const amount = normAmount(r[map.amount]);
      if (!date || !(amount > 0)) continue;
      const memo = map.memo >= 0 ? String(r[map.memo] ?? '').trim() : '';
      out.push({ date, net: amount, gross: grossFromNet(amount, taxRate), memo, interest: /이자|결산|INT/i.test(memo) });
    }
    return out; // 지정한 열 이외의 값(계좌번호·잔액 등)은 담지 않는다
  }
  function parseCSV(text) {
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true; else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  /* ---------- 간이 XLSX 읽기 (외부 라이브러리 없이: zip + XML) ---------- */
  async function inflateRaw(bytes) {
    const ds = new DecompressionStream('deflate-raw');
    const buf = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
    return new Uint8Array(buf);
  }
  async function unzip(buf) {
    const u8 = new Uint8Array(buf), dv = new DataView(buf); const files = {};
    let eocd = -1; for (let i = u8.length - 22; i >= Math.max(0, u8.length - 70000); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('zip 아님');
    const cnt = dv.getUint16(eocd + 10, true); let off = dv.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    for (let n = 0; n < cnt; n++) {
      const method = dv.getUint16(off + 10, true), csize = dv.getUint32(off + 20, true);
      const nlen = dv.getUint16(off + 28, true), elen = dv.getUint16(off + 30, true), clen = dv.getUint16(off + 32, true);
      const lho = dv.getUint32(off + 42, true); const name = dec.decode(u8.subarray(off + 46, off + 46 + nlen));
      files[name] = { method, csize, lho }; off += 46 + nlen + elen + clen;
    }
    return {
      names: Object.keys(files),
      async text(name) {
        const f = files[name]; if (!f) return null;
        const s = f.lho + 30 + dv.getUint16(f.lho + 26, true) + dv.getUint16(f.lho + 28, true);
        const raw = u8.subarray(s, s + f.csize);
        return dec.decode(f.method === 0 ? raw : await inflateRaw(raw));
      }
    };
  }
  const xmlText = s => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&amp;/g, '&');
  function colIndex(ref) { const L = ref.match(/^[A-Z]+/)[0]; let n = 0; for (const ch of L) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; }
  async function readXlsx(buf) {
    const z = await unzip(buf);
    const ssXml = await z.text('xl/sharedStrings.xml'); const ss = [];
    if (ssXml) for (const m of ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) ss.push(xmlText(m[1].replace(/<rPh[\s\S]*?<\/rPh>/g, '')));
    const sheetName = z.names.filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort()[0];
    const xml = await z.text(sheetName); const rows = [];
    for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const row = [];
      for (const cm of rm[1].matchAll(/<c ([^>]*?)(\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1]; const ref = (attrs.match(/r="([A-Z]+)\d+"/) || [])[1]; const t = (attrs.match(/t="(\w+)"/) || [])[1];
        const body = cm[3] || ''; const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        let val = '';
        if (t === 's') val = ss[Number(v)] ?? ''; else if (t === 'inlineStr') val = xmlText(body); else if (t === 'str') val = xmlText(v || '');
        else if (v != null) val = isNaN(Number(v)) ? v : Number(v);
        row[ref ? colIndex(ref) : row.length] = val;
      }
      rows.push(Array.from(row, x => x ?? ''));
    }
    return rows;
  }
  // HTML 표로 된 .xls(국내 은행에서 흔함) 처리 — 정규식 기반
  function readHtmlTable(text) {
    const rows = [];
    for (const tr of text.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const row = []; for (const td of tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)) row.push(xmlText(td[1]).replace(/&nbsp;/g, ' ').trim());
      rows.push(row);
    }
    return rows;
  }
  async function readSheet(buf, filename) {
    const u8 = new Uint8Array(buf);
    if (u8[0] === 0x50 && u8[1] === 0x4b) return readXlsx(buf);
    if (u8[0] === 0xd0 && u8[1] === 0xcf) throw new Error('구형 엑셀(.xls 바이너리) 형식입니다. 엑셀에서 "다른 이름으로 저장 → .xlsx 또는 .csv"로 바꿔 올려주세요.');
    let text = new TextDecoder('utf-8').decode(u8);
    if (text.includes('�')) { try { text = new TextDecoder('euc-kr').decode(u8); } catch (e) { } }
    if (/<table/i.test(text)) return readHtmlTable(text);
    return parseCSV(text.replace(/^﻿/, ''));
  }

  return {
    days, addDays, addMonths, monthsBetween, today, ymd, netOf, grossFromNet, parkingDaily, parkingInterest, tiersAt,
    scheduleFor, yearSummary, liveStats, accruedTo, pensionSummary, maxExtraPrincipal,
    normDate, normAmount, findHeader, extractRows, parseCSV, readSheet, readXlsx, LIMIT_PENSION, LIMIT_TOTAL
  };
});

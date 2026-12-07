/**
 * =============================================================================
 * IPQC FGs ONHOLD & REWORK — CLOUDFLARE WORKER + D1 SQL BACKEND (v1.0)
 * =============================================================================
 * Tương thích 100% với Frontend (index.html + app.js v11.7 + api.js v2.0)
 * và Google Apps Script Photo/Excel Bridge (v10.0):
 *   - Phục vụ Static Assets (./public) và API (/api) trên cùng 1 domain Workers.
 *   - Lưu trữ chuẩn hóa trên 9 bảng SQL (Cloudflare D1 — SQLite).
 *   - Chỉ đọc/ghi đích danh phiếu bị thay đổi (transaction atomic), tốc độ < 100 ms.
 *   - Hỗ trợ đầy đủ: AUTH_LOGIN, LOAD_DB, UPSERT_TICKET (gộp đồng thời), MERGE_ONHOLD,
 *     SPLIT_PALLET (hoán đổi 2 chiều), COMPENSATE_OK, ADMIN_EDIT_TICKET,
 *     ADMIN_DELETE_TICKET, ADMIN_BULK_UPDATE_DEFECTS, ADMIN_MERGE_DUPLICATE_JOBS,
 *     ADD_MODEL, IMPORT_SNAPSHOT, SYNC_MASTER_FROM_SHEETS, EXPORT_ALL.
 */

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

const DEFAULT_LINES = ["D4/5-01", "D4/5-02", "D4/5-03B", "D4/5-03C", "D4/5-06", "D4/5-11", "D4/5-12"];
const DEFAULT_SUPS = ["TAI", "NAM", "GIAN", "BUU"];
const DEFAULT_CATEGORIES = ["Assembly", "Cosmetic", "Function", "Material", "Shortage material", "Packing", "Other"];
const DEFAULT_PICS = ["PDN", "SQE", "PIE", "PE", "ME", "WH", "IQC", "IPQC", "TBD"];
const DEFAULT_ACTIONS = [
  "Sorting & Rework 100%",
  "Rework 100%",
  "Sorting 100%",
  "PDN need to check material and rework",
  "Replace component",
  "Repacking",
  "Return to Supplier",
  "Scrap",
  "TBD"
];
const DEFAULT_ADMINS = ["633203", "ADMIN"];

// =============================================================================
// 1. TIỆN ÍCH THỜI GIAN (GMT+7), CHUỖI & PHẢN HỒI JSON
// =============================================================================
function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-API-Key, Authorization",
    "Content-Type": "application/json; charset=utf-8"
  };
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status: status,
    headers: corsHeaders()
  });
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function getVnDateParts(dateObj) {
  const d = dateObj instanceof Date ? dateObj : new Date();
  const vn = new Date(d.getTime() + VN_OFFSET_MS);
  return {
    y: vn.getUTCFullYear(),
    m: pad2(vn.getUTCMonth() + 1),
    d: pad2(vn.getUTCDate()),
    hh: pad2(vn.getUTCHours()),
    mm: pad2(vn.getUTCMinutes()),
    ss: pad2(vn.getUTCSeconds()),
    hourNum: vn.getUTCHours()
  };
}

function nowDateIso() {
  const p = getVnDateParts(new Date());
  return `${p.y}-${p.m}-${p.d}`;
}

function nowDateTimeIso() {
  const p = getVnDateParts(new Date());
  return `${p.y}-${p.m}-${p.d} ${p.hh}:${p.mm}`;
}

function nowDateTimeSecIso() {
  const p = getVnDateParts(new Date());
  return `${p.y}-${p.m}-${p.d} ${p.hh}:${p.mm}:${p.ss}`;
}

function getProdShiftFromDate_(dateObj) {
  const d = dateObj instanceof Date ? dateObj : new Date();
  // Lùi 7 giờ theo giờ VN => cộng 0 giờ vào UTC (vì VN = UTC+7, lùi 7h = UTC!)
  const prod = new Date(d.getTime());
  const prodDate = `${prod.getUTCFullYear()}-${pad2(prod.getUTCMonth() + 1)}-${pad2(prod.getUTCDate())}`;
  const hh = prod.getUTCHours();
  return { prodDate: prodDate, shift: hh < 12 ? "Day" : "Night" };
}

function normalizeModelCode(raw) {
  const s = String(raw == null ? "" : raw).trim().replace(/^'+/, "");
  if (!s) return "";
  if (/^\d{6,8}$/.test(s)) return s.padStart(9, "0");
  return s;
}

function cleanJobCode(raw) {
  return String(raw == null ? "" : raw)
    .trim()
    .replace(/^job[\s:\-#]*/i, "")
    .trim()
    .replace(/^0+(?=[1-9])/, "");
}

function normalizeJobKey(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function normalizeDefectKey(str) {
  return String(str || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function formatDateToIso(val) {
  if (val === null || val === undefined || val === "") return "";
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    const p = getVnDateParts(d);
    return `${p.y}-${p.m}-${p.d}`;
  }
  return s;
}

function appendUniqueToken_(baseStr, addStr, sep) {
  const s = sep || " / ";
  const parts = [];
  const seen = {};
  const addFrom = function (raw) {
    String(raw || "").split(/\s*[\/|,\n]+\s*/).forEach(function (tok) {
      const clean = tok.trim();
      if (!clean) return;
      const k = clean.toLowerCase();
      if (!seen[k]) { seen[k] = true; parts.push(clean); }
    });
  };
  addFrom(baseStr);
  addFrom(addStr);
  return parts.join(s);
}

function inferShiftFromDateTime_(dateTimeStr, rawShift) {
  const s = String(rawShift || "").trim();
  if (s && s.indexOf("/") === -1 && s.indexOf(",") === -1 && s.indexOf("\n") === -1) {
    if (/^day$/i.test(s)) return "Day";
    if (/^night$/i.test(s)) return "Night";
    return s;
  }
  const m = String(dateTimeStr || "").match(/\b(\d{1,2}):(\d{2})\b/);
  if (m) {
    const hh = parseInt(m[1], 10);
    return (hh >= 7 && hh < 19) ? "Day" : "Night";
  }
  if (/night/i.test(s) && !/day/i.test(s)) return "Night";
  return "Day";
}

function stripBase64Deep_(val) {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") {
    if (/^data:(image|video|application)\//i.test(val)) return "";
    if (val.length > 8000 && /^[A-Za-z0-9+/=\r\n]+$/.test(val.slice(0, 200))) return "";
    return val;
  }
  if (Array.isArray(val)) {
    const arr = [];
    for (let i = 0; i < val.length; i++) {
      const item = stripBase64Deep_(val[i]);
      if (item !== "" && item !== null && item !== undefined) arr.push(item);
    }
    return arr;
  }
  if (typeof val === "object") {
    const out = {};
    for (const key of Object.keys(val)) {
      const v = val[key];
      if (typeof v === "string" && /^data:(image|video|application)\//i.test(v)) continue;
      if ((key === "base64" || key === "dataUrl" || key === "rawBase64" || key === "fileContentBase64") && typeof v === "string" && v.length > 200) continue;
      out[key] = stripBase64Deep_(v);
    }
    return out;
  }
  return val;
}

function sortPalletsNaturally_(pallets) {
  return (pallets || []).slice().sort(function (a, b) {
    const sa = String((a && a.palletNo) || "").trim().toUpperCase();
    const sb = String((b && b.palletNo) || "").trim().toUpperCase();
    const ma = sa.match(/^(\d+)([A-Z]*)$/);
    const mb = sb.match(/^(\d+)([A-Z]*)$/);
    if (ma && mb) {
      const na = parseInt(ma[1], 10);
      const nb = parseInt(mb[1], 10);
      if (na !== nb) return na - nb;
      return ma[2].localeCompare(mb[2]);
    }
    return sa.localeCompare(sb);
  });
}

// =============================================================================
// 2. NGHIỆP VỤ TÍNH TRẠNG THÁI, KHỬ TRÙNG & HOÁN ĐỔI (ĐỒNG BỘ 100% VỚI APP v11.7)
// =============================================================================
function sanitizeTicketFields(ticket) {
  if (!ticket || typeof ticket !== "object") return ticket;
  ticket.id = String(ticket.id || "").trim();
  ticket.model = normalizeModelCode(ticket.model);
  ticket.job = cleanJobCode(ticket.job);
  if (ticket.onholdDate) ticket.onholdDate = formatDateToIso(ticket.onholdDate);
  if (ticket.dateFinish) ticket.dateFinish = formatDateToIso(ticket.dateFinish);
  ticket.pallets = Array.isArray(ticket.pallets) ? ticket.pallets : [];

  for (let i = 0; i < ticket.pallets.length; i++) {
    const p = ticket.pallets[i];
    if (!p) continue;
    p.palletNo = String(p.palletNo || "").trim().toUpperCase();
    if (/^\d+$/.test(p.palletNo)) p.palletNo = p.palletNo + "A";
    p.job = cleanJobCode(p.job || ticket.job);
    p.totalQty = Number(p.totalQty != null ? p.totalQty : (p.qty || 0));
    p.palletRole = p.palletRole === "NG_CONSOLIDATED" ? "NG_CONSOLIDATED" : "NORMAL";
    p.isSplitNewPallet = Boolean(p.isSplitNewPallet);
    p.shortfallQty = Math.max(0, Number(p.shortfallQty || 0));
    if (!Array.isArray(p.splitLogs)) p.splitLogs = [];
    p.defects = Array.isArray(p.defects) ? p.defects : [];

    for (let j = 0; j < p.defects.length; j++) {
      const d = p.defects[j];
      if (!d) continue;
      if (!d.id) d.id = `d_${ticket.id || "t"}_${i}_${j}`;
      d.name = String(d.name || "").trim();
      d.partNumber = String(d.partNumber || "").trim();
      d.initialQty = Number(d.initialQty || 0);
      d.okQty = Math.min(d.initialQty, Math.max(0, Number(d.okQty || 0)));
      if (!Array.isArray(d.logs)) d.logs = [];
      if (!Array.isArray(d.snList)) d.snList = [];
      if (d.ngSnRecords !== undefined && !Array.isArray(d.ngSnRecords)) d.ngSnRecords = [];
    }
  }
  return ticket;
}

function isSplitCreatedPallet_(p) {
  if (!p) return false;
  if (p.isSplitNewPallet === true) return true;
  const defs = Array.isArray(p.defects) ? p.defects : [];
  if (p.palletRole === "NG_CONSOLIDATED" && defs.length > 0) {
    const hasSplit = defs.some((d) => Boolean(d && d.isSplit));
    const hasNormalInitial = defs.some((d) => d && !d.isSplit && !d.isNew);
    return hasSplit && !hasNormalInitial;
  }
  return false;
}

function getPalletPendingNgSnSet_(pallet) {
  const snSet = {};
  if (!pallet || !Array.isArray(pallet.defects)) return snSet;
  pallet.defects.forEach((d) => {
    if (!d) return;
    if (Array.isArray(d.ngSnRecords) && d.ngSnRecords.length > 0) {
      d.ngSnRecords.forEach((r) => {
        if (!r || !r.sn) return;
        const st = String(r.status || "PENDING").toUpperCase();
        if (st === "PENDING" || st === "NG" || st === "") {
          snSet[String(r.sn).trim().toUpperCase()] = true;
        }
      });
    } else if ((d.isNew || d.isSplit) && Array.isArray(d.snList) && d.snList.length > 0) {
      const rem = Math.max(0, Number(d.initialQty || 0) - Number(d.okQty || 0));
      if (rem > 0) {
        const okCount = Math.max(0, Number(d.okQty || 0));
        d.snList.slice(okCount).forEach((sn) => {
          const clean = String(sn || "").trim();
          if (clean) snSet[clean.toUpperCase()] = true;
        });
      }
    }
  });
  return snSet;
}

function getPalletAvailableOkCount_(pallet) {
  if (!pallet || isSplitCreatedPallet_(pallet)) return 0;
  const totalQty = Math.max(0, Number(pallet.totalQty || 0));
  if (totalQty <= 0) return 0;
  const ngSnSet = getPalletPendingNgSnSet_(pallet);
  let maxNgPending = 0;

  (pallet.defects || []).forEach((d) => {
    if (!d) return;
    const initQ = Math.max(0, Number(d.initialQty || 0));
    const okQ = Math.min(initQ, Math.max(0, Number(d.okQty || 0)));
    const remQ = Math.max(0, initQ - okQ);
    let dNgPend = 0;
    if (d.isNew || d.isSplit || String(d.workflowType || "").toUpperCase() === "NG_ONLY") {
      dNgPend = remQ;
    } else if (d.sortOkQty !== undefined || d.ngFoundQty !== undefined) {
      const byCnt = Math.max(
        0,
        Number(d.ngFoundQty || 0) -
        Number(d.ngReworkedQty || 0) -
        Number(d.ngSplitOutQty || 0) -
        Number(d.ngReleasedQty || 0)
      );
      dNgPend = Math.min(remQ, byCnt);
    }
    if (dNgPend > maxNgPending) maxNgPending = dNgPend;
  });

  const activeNgCount = Math.max(Object.keys(ngSnSet).length, maxNgPending);
  return Math.max(0, totalQty - activeNgCount);
}

function deduplicatePalletDefects_(pallet) {
  if (!pallet || !Array.isArray(pallet.defects) || pallet.defects.length <= 1) return 0;
  const map = {};
  const merged = [];
  let removedCount = 0;

  for (let i = 0; i < pallet.defects.length; i++) {
    const d = pallet.defects[i];
    if (!d || !String(d.name || "").trim()) continue;
    const isOpenState = Math.max(0, Number(d.initialQty || 0) - Number(d.okQty || 0)) > 0 ? "OPEN" : "DONE";
    const key = normalizeDefectKey(d.name) + "||" + normalizeDefectKey(d.partNumber || "") + "||" + (d.isNew ? "1" : "0") + "||" + isOpenState;

    if (!map[key]) {
      map[key] = d;
      merged.push(d);
    } else {
      removedCount++;
      const tgt = map[key];
      const tInit = Number(tgt.initialQty || 0);
      const dInit = Number(d.initialQty || 0);
      tgt.initialQty = d.isNew ? (tInit + dInit) : Math.max(tInit, dInit);
      tgt.okQty = Math.min(tgt.initialQty, Math.max(Number(tgt.okQty || 0), Number(d.okQty || 0)));

      if (tgt.sortOkQty !== undefined || d.sortOkQty !== undefined) tgt.sortOkQty = Math.max(Number(tgt.sortOkQty || 0), Number(d.sortOkQty || 0));
      if (tgt.ngFoundQty !== undefined || d.ngFoundQty !== undefined) tgt.ngFoundQty = Math.max(Number(tgt.ngFoundQty || 0), Number(d.ngFoundQty || 0));
      if (tgt.ngReworkedQty !== undefined || d.ngReworkedQty !== undefined) tgt.ngReworkedQty = Math.max(Number(tgt.ngReworkedQty || 0), Number(d.ngReworkedQty || 0));
      if (tgt.ngSplitOutQty !== undefined || d.ngSplitOutQty !== undefined) tgt.ngSplitOutQty = Math.max(Number(tgt.ngSplitOutQty || 0), Number(d.ngSplitOutQty || 0));
      if (tgt.ngReleasedQty !== undefined || d.ngReleasedQty !== undefined) tgt.ngReleasedQty = Math.max(Number(tgt.ngReleasedQty || 0), Number(d.ngReleasedQty || 0));
      if (tgt.unsortedReleasedQty !== undefined || d.unsortedReleasedQty !== undefined) tgt.unsortedReleasedQty = Math.max(Number(tgt.unsortedReleasedQty || 0), Number(d.unsortedReleasedQty || 0));
      if (tgt.okQty >= tgt.initialQty && (tgt.status === "Release" || d.status === "Release")) tgt.status = "Release";

      const recSeen = {};
      const recOut = [];
      (Array.isArray(tgt.ngSnRecords) ? tgt.ngSnRecords : []).concat(Array.isArray(d.ngSnRecords) ? d.ngSnRecords : []).forEach((r) => {
        if (!r || !r.sn) return;
        const k = String(r.sn).trim().toUpperCase();
        if (!recSeen[k]) { recSeen[k] = r; recOut.push(r); }
        else if (String(recSeen[k].status || "PENDING").toUpperCase() === "PENDING" && String(r.status || "PENDING").toUpperCase() !== "PENDING") {
          recSeen[k].status = r.status;
        }
      });
      if (recOut.length > 0) {
        tgt.ngSnRecords = recOut;
        tgt.snList = recOut.map((r) => r.sn);
      } else {
        const sSeen = {};
        const sOut = [];
        (Array.isArray(tgt.snList) ? tgt.snList : []).concat(Array.isArray(d.snList) ? d.snList : []).forEach((sn) => {
          const clean = String(sn || "").trim();
          const k = clean.toUpperCase();
          if (clean && !sSeen[k]) { sSeen[k] = true; sOut.push(clean); }
        });
        tgt.snList = sOut;
      }

      const logSeen = {};
      const logsOut = [];
      (Array.isArray(tgt.logs) ? tgt.logs : []).concat(Array.isArray(d.logs) ? d.logs : []).forEach((lg) => {
        if (!lg) return;
        const sig = [lg.mode || "", lg.qty || 0, lg.time || "", lg.user || "", lg.note || ""].join("|");
        if (!logSeen[sig]) { logSeen[sig] = true; logsOut.push(lg); }
      });
      tgt.logs = logsOut;
    }
  }

  pallet.defects = merged;
  return removedCount;
}

function isDefectReworked_(d) {
  const logs = Array.isArray(d.logs) ? d.logs : [];
  for (let i = 0; i < logs.length; i++) {
    const m = String(logs[i].mode || "");
    if (m === "Single" || m === "Bulk" || m === "Sort_OK" || m === "Rework_NG" || m === "Shortage_RW") return true;
  }
  return logs.length === 0 && Number(d.okQty || 0) > 0 && d.status !== "Release";
}

function isDefectPureRelease_(d) {
  const initQ = Number(d.initialQty || 0);
  const okQ = Number(d.okQty || 0);
  if (Math.max(0, initQ - okQ) > 0) return false;
  if (isDefectReworked_(d)) return false;
  const logs = Array.isArray(d.logs) ? d.logs : [];
  const hasRelLog = logs.some((lg) => lg.mode === "Release");
  return d.status === "Release" || hasRelLog;
}

function calcPalletState(pallet) {
  const defects = Array.isArray(pallet.defects) ? pallet.defects : [];
  let doneCount = 0, pureRelCount = 0, pendingCount = 0, anyRework = false;
  let maxDefInit = 0, maxDefRem = 0;
  let allPartialShortage = defects.length > 0;

  for (let i = 0; i < defects.length; i++) {
    const d = defects[i];
    const initQ = Number(d.initialQty || 0);
    const okQ = Number(d.okQty || 0);
    const remQ = Math.max(0, initQ - okQ);
    if (!d.isPartialShortage) allPartialShortage = false;
    if (!d.isNew && initQ > maxDefInit) maxDefInit = initQ;
    if (remQ > maxDefRem) maxDefRem = remQ;
    if (isDefectReworked_(d)) anyRework = true;
    if (remQ === 0) {
      doneCount++;
      if (isDefectPureRelease_(d)) pureRelCount++;
    } else {
      pendingCount++;
    }
  }

  const isDone = defects.length > 0 && pendingCount === 0;
  const isAllRelease = isDone && !anyRework && pureRelCount === defects.length;
  const code = isAllRelease ? "RELEASE" : (isDone ? "DONE" : (anyRework ? "REWORK" : "ONHOLD"));
  const palletInit = (allPartialShortage && maxDefInit > 0)
    ? maxDefInit
    : (Number(pallet.totalQty || 0) > 0 ? Number(pallet.totalQty) : maxDefInit);
  const palletRem = isDone ? 0 : maxDefRem;

  return { isDone, isAllRelease, anyRework, code, doneCount, pendingCount, palletInit, palletRem };
}

function calcTicketState(t) {
  const pallets = Array.isArray(t.pallets) ? t.pallets : [];
  const remPallets = [];
  let totalInit = 0, totalRem = 0, anyRework = false, allRelease = pallets.length > 0;
  const defectNames = [], partByDefect = [], seenDef = {};

  for (let i = 0; i < pallets.length; i++) {
    const p = pallets[i];
    const ps = calcPalletState(p);
    if (!ps.isDone) remPallets.push(p.palletNo);
    if (!ps.isAllRelease) allRelease = false;
    if (ps.anyRework) anyRework = true;
    totalInit += ps.palletInit;
    totalRem += ps.palletRem;

    for (const d of (p.defects || [])) {
      const dn = String(d.name || "").trim();
      const dk = normalizeDefectKey(dn);
      if (!dk) continue;
      if (seenDef[dk] === undefined) {
        seenDef[dk] = defectNames.length;
        defectNames.push(dn);
        partByDefect.push(String(d.partNumber || "").trim());
      } else if (!partByDefect[seenDef[dk]] && String(d.partNumber || "").trim()) {
        partByDefect[seenDef[dk]] = String(d.partNumber).trim();
      }
    }
  }

  const isDone = pallets.length > 0 && remPallets.length === 0;
  const status = (isDone && !anyRework && allRelease)
    ? "RELEASE"
    : (isDone ? "DONE" : (anyRework ? "REWORK" : "ONHOLD"));

  return { remPallets, totalInit, totalOk: Math.max(0, totalInit - totalRem), totalRem, isDone, status, defectNames, partByDefect };
}

function scoreTicketCompleteness_(t) {
  if (!t || typeof t !== "object") return -1;
  let score = 0;
  const pallets = Array.isArray(t.pallets) ? t.pallets : [];
  score += pallets.length * 10;
  for (const p of pallets) {
    const defs = Array.isArray(p.defects) ? p.defects : [];
    score += defs.length * 20;
    for (const d of defs) {
      score += Number(d.okQty || 0) * 2;
      if (Array.isArray(d.logs)) score += d.logs.length * 50;
      if (d.status === "Release") score += 40;
      if (d.isNew) score += 15;
    }
  }
  if (t.dateFinish) score += 25;
  return score;
}

function mergeConcurrentTicketUpdate_(existing, incoming, actor) {
  if (!existing) return incoming;
  if (!incoming) return existing;

  const merged = JSON.parse(JSON.stringify(existing));
  if (!merged.createdAt && incoming.createdAt) merged.createdAt = incoming.createdAt;
  if (incoming.line) merged.line = appendUniqueToken_(merged.line, incoming.line, " / ");
  if (incoming.shift) merged.shift = appendUniqueToken_(merged.shift, incoming.shift, " / ");
  if (incoming.sup) merged.sup = appendUniqueToken_(merged.sup, incoming.sup, " / ");
  if (incoming.lotFileName) merged.lotFileName = appendUniqueToken_(merged.lotFileName, incoming.lotFileName, " | ");
  if (incoming.lotSpFileName) merged.lotSpFileName = appendUniqueToken_(merged.lotSpFileName, incoming.lotSpFileName, " | ");
  if (incoming.evidenceFolderUrl && !merged.evidenceFolderUrl) merged.evidenceFolderUrl = incoming.evidenceFolderUrl;

  const exPallets = Array.isArray(merged.pallets) ? merged.pallets : [];
  const inPallets = Array.isArray(incoming.pallets) ? incoming.pallets : [];
  const exPltMap = {};
  exPallets.forEach((p) => {
    const k = String(p.palletNo || "").trim().toUpperCase();
    if (k) exPltMap[k] = p;
  });

  inPallets.forEach((inP) => {
    const pKey = String(inP.palletNo || "").trim().toUpperCase();
    if (!pKey) return;
    const exP = exPltMap[pKey];
    if (!exP) {
      exPallets.push(JSON.parse(JSON.stringify(inP)));
      exPltMap[pKey] = exPallets[exPallets.length - 1];
      return;
    }

    const exSplitCount = Array.isArray(exP.splitLogs) ? exP.splitLogs.length : 0;
    const inSplitCount = Array.isArray(inP.splitLogs) ? inP.splitLogs.length : 0;
    if (inSplitCount > exSplitCount) {
      exP.totalQty = Number(inP.totalQty || 0);
      exP.shortfallQty = Math.max(0, Number(inP.shortfallQty || 0));
    }
    if (inP.palletRole === "NG_CONSOLIDATED") exP.palletRole = "NG_CONSOLIDATED";
    if (inP.isSplitNewPallet) exP.isSplitNewPallet = true;

    const slSeen = {};
    const slOut = [];
    (exP.splitLogs || []).concat(inP.splitLogs || []).forEach((sl) => {
      if (!sl) return;
      const sig = typeof sl === "string" ? sl : [sl.time || "", sl.user || "", sl.detail || sl.text || ""].join("|");
      if (!slSeen[sig]) { slSeen[sig] = true; slOut.push(sl); }
    });
    exP.splitLogs = slOut;

    exP.defects = Array.isArray(exP.defects) ? exP.defects : [];
    (inP.defects || []).forEach((inD) => {
      if (!inD || !String(inD.name || "").trim()) return;
      let exD = inD.id ? exP.defects.find((d) => d && d.id && d.id === inD.id) : null;
      if (!exD) {
        const inKey = normalizeDefectKey(inD.name) + "||" + normalizeDefectKey(inD.partNumber || "") + "||" + (inD.isNew ? "1" : "0");
        exD = exP.defects.find((d) => {
          if (!d) return false;
          return (normalizeDefectKey(d.name) + "||" + normalizeDefectKey(d.partNumber || "") + "||" + (d.isNew ? "1" : "0")) === inKey;
        });
      }
      if (!exD) {
        exP.defects.push(JSON.parse(JSON.stringify(inD)));
        return;
      }

      const exSplitOut = Number(exD.ngSplitOutQty || 0);
      const inSplitOut = Number(inD.ngSplitOutQty || 0);
      if (exSplitCount > inSplitCount && exSplitOut > inSplitOut) {
        exD.ngSplitOutQty = exSplitOut;
      } else {
        exD.initialQty = Math.max(Number(exD.initialQty || 0), Number(inD.initialQty || 0));
        exD.ngSplitOutQty = Math.max(exSplitOut, inSplitOut);
      }

      if (exD.sortOkQty !== undefined || inD.sortOkQty !== undefined) exD.sortOkQty = Math.max(Number(exD.sortOkQty || 0), Number(inD.sortOkQty || 0));
      if (exD.ngFoundQty !== undefined || inD.ngFoundQty !== undefined) exD.ngFoundQty = Math.max(Number(exD.ngFoundQty || 0), Number(inD.ngFoundQty || 0));
      if (exD.ngReworkedQty !== undefined || inD.ngReworkedQty !== undefined) exD.ngReworkedQty = Math.max(Number(exD.ngReworkedQty || 0), Number(inD.ngReworkedQty || 0));
      if (exD.ngReleasedQty !== undefined || inD.ngReleasedQty !== undefined) exD.ngReleasedQty = Math.max(Number(exD.ngReleasedQty || 0), Number(inD.ngReleasedQty || 0));
      if (exD.unsortedReleasedQty !== undefined || inD.unsortedReleasedQty !== undefined) exD.unsortedReleasedQty = Math.max(Number(exD.unsortedReleasedQty || 0), Number(inD.unsortedReleasedQty || 0));
      exD.okQty = Math.min(Number(exD.initialQty || 0), Math.max(Number(exD.okQty || 0), Number(inD.okQty || 0)));

      const recMap = {};
      const recOut = [];
      (exD.ngSnRecords || []).concat(inD.ngSnRecords || []).forEach((r) => {
        if (!r || !r.sn) return;
        const k = String(r.sn).trim().toUpperCase();
        const st = String(r.status || "PENDING").toUpperCase();
        if (!recMap[k]) {
          recMap[k] = JSON.parse(JSON.stringify(r));
          recOut.push(recMap[k]);
        } else {
          const curSt = String(recMap[k].status || "PENDING").toUpperCase();
          if ((curSt === "PENDING" || curSt === "NG" || curSt === "") && st !== "PENDING" && st !== "NG" && st !== "") {
            recMap[k].status = r.status;
            if (r.resolvedAt) recMap[k].resolvedAt = r.resolvedAt;
            if (r.target) recMap[k].target = r.target;
          }
        }
      });
      if (recOut.length > 0) {
        exD.ngSnRecords = recOut;
        exD.snList = recOut.map((r) => r.sn);
      } else {
        const sSeen = {};
        const sOut = [];
        (exD.snList || []).concat(inD.snList || []).forEach((s) => {
          const clean = String(s || "").trim();
          const k = clean.toUpperCase();
          if (clean && !sSeen[k]) { sSeen[k] = true; sOut.push(clean); }
        });
        exD.snList = sOut;
      }

      const lgSeen = {};
      const lgOut = [];
      (exD.logs || []).concat(inD.logs || []).forEach((lg) => {
        if (!lg) return;
        const sig = [lg.mode || "", lg.qty || 0, lg.time || "", lg.user || "", lg.note || ""].join("|");
        if (!lgSeen[sig]) { lgSeen[sig] = true; lgOut.push(lg); }
      });
      exD.logs = lgOut;

      if (exD.okQty >= exD.initialQty && (exD.status === "Release" || inD.status === "Release") && !isDefectReworked_(exD)) {
        exD.status = "Release";
      }
      if (!exD.partNumber && inD.partNumber) exD.partNumber = inD.partNumber;
      if (!exD.defectPhotoName && inD.defectPhotoName) exD.defectPhotoName = inD.defectPhotoName;
      if (!exD.defectSpFileName && inD.defectSpFileName) exD.defectSpFileName = inD.defectSpFileName;
    });

    deduplicatePalletDefects_(exP);
  });

  merged.pallets = exPallets;
  const st = calcTicketState(merged);
  merged.partNumber = st.partByDefect.some((x) => x.length > 0) ? st.partByDefect.join("\n") : "";
  if (st.isDone) {
    merged.dateFinish = merged.dateFinish || incoming.dateFinish || nowDateIso();
    merged.ipqcFollowClose = incoming.ipqcFollowClose || merged.ipqcFollowClose || actor || "";
  } else {
    merged.dateFinish = "";
  }
  merged.updatedAt = new Date().toISOString();
  merged.updatedBy = actor || incoming.updatedBy || merged.updatedBy || "";
  return merged;
}

function mergeTicketIntoTarget_(target, incoming, actor) {
  if (!target || !incoming) return target;
  const stampOrigin = (tk) => {
    const baseDate = formatDateToIso(tk.onholdDate);
    const baseShift = String(tk.shift || "Day").trim();
    const baseLine = String(tk.line || "").trim();
    const baseSup = String(tk.sup || "").trim();
    const basePic = String(tk.pic || "").trim();
    const baseAction = String(tk.action || "").trim();
    const baseCat = String(tk.category || "").trim();
    const hasSingleShift = baseShift && baseShift.indexOf("/") === -1;
    const hasSingleLine = baseLine && baseLine.indexOf("/") === -1;
    const hasSingleSup = baseSup && baseSup.indexOf("/") === -1;

    (tk.pallets || []).forEach((pl) => {
      (pl.defects || []).forEach((df) => {
        if (!df.issueDate) df.issueDate = formatDateToIso(df.addedDate) || baseDate;
        if (!df.issueShift) df.issueShift = inferShiftFromDateTime_(df.addedDate || tk.createdAt, hasSingleShift ? baseShift : "");
        if (!df.issueLine && hasSingleLine) df.issueLine = baseLine;
        if (!df.issueSup && hasSingleSup) df.issueSup = baseSup;
        if (!df.issuePic && basePic && basePic.indexOf("/") === -1) df.issuePic = basePic;
        if (!df.issueAction && baseAction && baseAction.indexOf("|") === -1) df.issueAction = baseAction;
        if (!df.issueCategory && baseCat) df.issueCategory = baseCat;
      });
    });
  };
  stampOrigin(target);
  stampOrigin(incoming);

  const dT = formatDateToIso(target.onholdDate);
  const dI = formatDateToIso(incoming.onholdDate);
  if (dI && (!dT || dI < dT)) target.onholdDate = dI;
  if (incoming.createdAt && (!target.createdAt || String(incoming.createdAt) < String(target.createdAt))) target.createdAt = incoming.createdAt;

  target.line = appendUniqueToken_(target.line, incoming.line, " / ");
  target.shift = appendUniqueToken_(target.shift, incoming.shift, " / ");
  target.sup = appendUniqueToken_(target.sup, incoming.sup, " / ");
  target.pic = appendUniqueToken_(target.pic, incoming.pic, " / ");
  target.action = appendUniqueToken_(target.action, incoming.action, " | ");
  if (!target.category && incoming.category) target.category = incoming.category;
  if (!target.product && incoming.product) target.product = incoming.product;
  if (!target.bu && incoming.bu) target.bu = incoming.bu;
  if (incoming.lotFileName) target.lotFileName = appendUniqueToken_(target.lotFileName, incoming.lotFileName, " | ");
  if (incoming.lotSpFileName) target.lotSpFileName = appendUniqueToken_(target.lotSpFileName, incoming.lotSpFileName, " | ");
  if (incoming.evidenceFolderUrl && !target.evidenceFolderUrl) target.evidenceFolderUrl = incoming.evidenceFolderUrl;

  target.pallets = Array.isArray(target.pallets) ? target.pallets : [];
  for (const rawInP of (incoming.pallets || [])) {
    const inP = JSON.parse(JSON.stringify(rawInP));
    const inPNo = String(inP.palletNo || "").trim().toUpperCase();
    if (!inPNo) continue;
    const exP = target.pallets.find((x) => String(x.palletNo || "").trim().toUpperCase() === inPNo);
    if (!exP) {
      inP.job = target.job;
      target.pallets.push(inP);
    } else {
      exP.job = target.job;
      exP.totalQty = Math.max(Number(exP.totalQty || 0), Number(inP.totalQty || 0));
      if (Array.isArray(inP.splitLogs) && inP.splitLogs.length > 0) {
        exP.splitLogs = (exP.splitLogs || []).concat(inP.splitLogs);
      }
      exP.defects = Array.isArray(exP.defects) ? exP.defects : [];
      for (const incD of (inP.defects || [])) {
        const incKey = normalizeDefectKey(incD.name);
        if (!incKey) continue;
        const matchEx = exP.defects.find((ed) => normalizeDefectKey(ed.name) === incKey);
        if (!matchEx) {
          exP.defects.push(incD);
        } else {
          const exLen = (matchEx.logs || []).length;
          const inLen = (incD.logs || []).length;
          if (Number(incD.okQty || 0) > Number(matchEx.okQty || 0) || (Number(incD.okQty || 0) === Number(matchEx.okQty || 0) && inLen > exLen)) {
            matchEx.okQty = Number(incD.okQty || 0);
            matchEx.initialQty = Math.max(Number(matchEx.initialQty || 0), Number(incD.initialQty || 0));
            if (inLen > exLen) matchEx.logs = incD.logs;
            if (incD.status === "Release") matchEx.status = "Release";
          } else {
            matchEx.initialQty = Math.max(Number(matchEx.initialQty || 0), Number(incD.initialQty || 0));
          }
          if (!matchEx.partNumber && incD.partNumber) matchEx.partNumber = incD.partNumber;
        }
      }
    }
  }

  target.pallets = sortPalletsNaturally_(target.pallets);
  target.pallets.forEach((pl) => deduplicatePalletDefects_(pl));
  const st = calcTicketState(target);
  target.partNumber = st.partByDefect.some((x) => x.length > 0) ? st.partByDefect.join("\n") : "";
  target.dateFinish = st.isDone ? (target.dateFinish || nowDateIso()) : "";
  target.updatedAt = new Date().toISOString();
  target.updatedBy = actor || target.updatedBy || "";
  return target;
}

// =============================================================================
// 3. TẦNG TRUY VẤN CLOUDFLARE D1 (READ / WRITE ATOMIC)
// =============================================================================
async function readMasterModelsD1(db) {
  const { results } = await db.prepare("SELECT model, product, bu FROM master_models ORDER BY model ASC").all();
  const map = {};
  for (const r of (results || [])) {
    const code = normalizeModelCode(r.model);
    if (!code) continue;
    map[code] = { product: String(r.product || "").trim(), bu: String(r.bu || "FC").trim() };
  }
  return map;
}

async function readMasterUsersD1(db) {
  const { results } = await db.prepare("SELECT msnv, full_name, password, role, status, note FROM users").all();
  const map = {};
  for (const r of (results || [])) {
    const empId = String(r.msnv || "").trim();
    if (!empId) continue;
    const key = empId.toUpperCase();
    const roleRaw = String(r.role || "USER").trim().toUpperCase();
    const statusRaw = String(r.status || "ACTIVE").trim().toUpperCase();
    const isAdmin = roleRaw === "ADMIN" || roleRaw === "SUPERADMIN";
    const active = statusRaw !== "LOCK" && statusRaw !== "LOCKED" && statusRaw !== "INACTIVE" && statusRaw !== "DISABLED";
    map[key] = {
      empId: empId,
      name: String(r.full_name || "").trim() || empId,
      password: String(r.password || "").trim(),
      role: isAdmin ? "ADMIN" : "USER",
      isAdmin: isAdmin,
      active: active
    };
  }
  return map;
}

async function readMasterConfigD1(db) {
  const [ddRes, usersMap] = await Promise.all([
    db.prepare("SELECT group_type, value FROM master_dropdowns WHERE active = 1 ORDER BY group_type, sort_order, id").all(),
    readMasterUsersD1(db)
  ]);

  const cfg = {
    lines: [],
    supervisors: [],
    categories: [],
    pics: [],
    actions: [],
    admins: [],
    usersDirectory: {}
  };
  const addUniq = (arr, v) => {
    const s = String(v || "").trim();
    if (s && arr.indexOf(s) === -1) arr.push(s);
  };

  for (const r of (ddRes.results || [])) {
    const g = String(r.group_type || "").toUpperCase();
    if (g === "LINE") addUniq(cfg.lines, r.value);
    else if (g === "SUP" || g === "SUPERVISOR") addUniq(cfg.supervisors, r.value);
    else if (g === "CATEGORY") addUniq(cfg.categories, r.value);
    else if (g === "PIC") addUniq(cfg.pics, r.value);
    else if (g === "ACTION") addUniq(cfg.actions, r.value);
    else if (g === "ADMIN") addUniq(cfg.admins, r.value);
  }

  for (const k of Object.keys(usersMap)) {
    const u = usersMap[k];
    cfg.usersDirectory[k] = {
      empId: u.empId,
      name: u.name,
      role: u.role,
      isAdmin: u.isAdmin,
      active: u.active
    };
    if (u.isAdmin && u.active) addUniq(cfg.admins, u.empId);
  }

  if (cfg.lines.length === 0) cfg.lines = DEFAULT_LINES.slice();
  if (cfg.supervisors.length === 0) cfg.supervisors = DEFAULT_SUPS.slice();
  if (cfg.categories.length === 0) cfg.categories = DEFAULT_CATEGORIES.slice();
  if (cfg.pics.length === 0) cfg.pics = DEFAULT_PICS.slice();
  if (cfg.actions.length === 0) cfg.actions = DEFAULT_ACTIONS.slice();
  if (cfg.admins.length === 0) cfg.admins = DEFAULT_ADMINS.slice();

  return cfg;
}

async function isAdminEmpIdD1(db, empIdRaw) {
  const key = String(empIdRaw || "").trim().toUpperCase();
  if (!key) return false;
  const usersMap = await readMasterUsersD1(db);
  if (usersMap[key]) return usersMap[key].active !== false && usersMap[key].isAdmin === true;
  const cfg = await readMasterConfigD1(db);
  return (cfg.admins || []).some((a) => String(a || "").trim().toUpperCase() === key);
}

async function getNextTicketIdD1(db) {
  const row = await db.prepare("SELECT MAX(CAST(id AS INTEGER)) AS max_id FROM tickets").first();
  const maxId = Math.max(1527, Number((row && row.max_id) || 1527));
  return String(maxId + 1);
}

/**
 * Đọc toàn bộ hồ sơ (hoặc 1 danh sách ticketIds cụ thể) từ 5 bảng SQL
 * chỉ trong 1 lượt db.batch() duy nhất và dựng lại cấu trúc JSON chuẩn cho App.
 */
async function loadTicketsFromD1(db, ticketIdsOpt = null) {
  let batchQueries;
  if (Array.isArray(ticketIdsOpt) && ticketIdsOpt.length > 0) {
    const ph = ticketIdsOpt.map(() => "?").join(",");
    batchQueries = [
      db.prepare(`SELECT * FROM tickets WHERE id IN (${ph})`).bind(...ticketIdsOpt),
      db.prepare(`SELECT * FROM pallets WHERE ticket_id IN (${ph}) ORDER BY sort_order ASC, id ASC`).bind(...ticketIdsOpt),
      db.prepare(`SELECT * FROM defects WHERE ticket_id IN (${ph}) ORDER BY sort_order ASC, id ASC`).bind(...ticketIdsOpt),
      db.prepare(`SELECT * FROM defect_sns WHERE ticket_id IN (${ph}) ORDER BY sort_order ASC, id ASC`).bind(...ticketIdsOpt),
      db.prepare(`SELECT * FROM action_logs WHERE ticket_id IN (${ph}) ORDER BY sort_order ASC, id ASC`).bind(...ticketIdsOpt)
    ];
  } else {
    batchQueries = [
      db.prepare("SELECT * FROM tickets ORDER BY CAST(id AS INTEGER) DESC, id DESC"),
      db.prepare("SELECT * FROM pallets ORDER BY ticket_id, sort_order ASC, id ASC"),
      db.prepare("SELECT * FROM defects ORDER BY pallet_id, sort_order ASC, id ASC"),
      db.prepare("SELECT * FROM defect_sns ORDER BY defect_id, sort_order ASC, id ASC"),
      db.prepare("SELECT * FROM action_logs ORDER BY ticket_id, sort_order ASC, id ASC")
    ];
  }

  const [tRes, pRes, dRes, sRes, lRes] = await db.batch(batchQueries);

  const ticketsById = {};
  const ticketsOrder = [];
  for (const r of (tRes.results || [])) {
    const tk = {
      id: String(r.id),
      onholdDate: r.onhold_date || "",
      createdAt: r.created_at || "",
      line: r.line || "",
      shift: r.shift || "Day",
      sup: r.sup || "",
      model: r.model || "",
      product: r.product || "",
      bu: r.bu || "FC",
      job: r.job || "",
      category: r.category || "",
      partNumber: r.part_number || "",
      pic: r.pic || "",
      action: r.action || "",
      onholdSystem: Boolean(r.onhold_system),
      lotFileName: r.lot_file_name || "",
      lotSpFileName: r.lot_sp_file_name || "",
      evidenceFolderUrl: r.evidence_folder_url || "",
      dateFinish: r.date_finish || "",
      ipqcFollowClose: r.ipqc_follow_close || "",
      createdBy: r.created_by || "",
      updatedAt: r.updated_at || "",
      updatedBy: r.updated_by || "",
      pallets: []
    };
    ticketsById[tk.id] = tk;
    ticketsOrder.push(tk);
  }

  const palletsById = {};
  for (const r of (pRes.results || [])) {
    const tk = ticketsById[String(r.ticket_id)];
    if (!tk) continue;
    const pl = {
      palletNo: r.pallet_no || "",
      job: r.job || tk.job || "",
      totalQty: Number(r.total_qty || 0),
      palletRole: r.pallet_role === "NG_CONSOLIDATED" ? "NG_CONSOLIDATED" : "NORMAL",
      isSplitNewPallet: Boolean(r.is_split_new_pallet),
      shortfallQty: Math.max(0, Number(r.shortfall_qty || 0)),
      splitLogs: [],
      defects: []
    };
    palletsById[String(r.id)] = pl;
    tk.pallets.push(pl);
  }

  const defectsById = {};
  for (const r of (dRes.results || [])) {
    const pl = palletsById[String(r.pallet_id)];
    if (!pl) continue;
    const df = {
      id: String(r.id),
      name: r.name || "",
      partNumber: r.part_number || "",
      issueCategory: r.issue_category || "",
      issueLine: r.issue_line || "",
      issueSup: r.issue_sup || "",
      issuePic: r.issue_pic || "",
      issueAction: r.issue_action || "",
      workflowType: r.workflow_type || "",
      isNew: Boolean(r.is_new),
      isAdded: Boolean(r.is_added),
      isSplit: Boolean(r.is_split),
      isPartialShortage: Boolean(r.is_partial_shortage),
      shortageQty: Number(r.shortage_qty || 0),
      initialQty: Number(r.initial_qty || 0),
      okQty: Number(r.ok_qty || 0),
      status: r.status || "",
      issueDate: r.issue_date || "",
      issueShift: r.issue_shift || "",
      addedDate: r.added_date || "",
      addedBy: r.added_by || "",
      defectPhotoName: r.defect_photo_name || "",
      defectSpFileName: r.defect_sp_file_name || "",
      issueLotFile: r.issue_lot_file || "",
      snList: [],
      ngSnRecords: [],
      logs: []
    };
    if (r.sort_ok_qty !== null && r.sort_ok_qty !== undefined) df.sortOkQty = Number(r.sort_ok_qty);
    if (r.ng_found_qty !== null && r.ng_found_qty !== undefined) df.ngFoundQty = Number(r.ng_found_qty);
    if (r.ng_reworked_qty !== null && r.ng_reworked_qty !== undefined) df.ngReworkedQty = Number(r.ng_reworked_qty);
    if (r.ng_split_out_qty !== null && r.ng_split_out_qty !== undefined) df.ngSplitOutQty = Number(r.ng_split_out_qty);
    if (r.ng_released_qty !== null && r.ng_released_qty !== undefined) df.ngReleasedQty = Number(r.ng_released_qty);
    if (r.unsorted_released_qty !== null && r.unsorted_released_qty !== undefined) df.unsortedReleasedQty = Number(r.unsorted_released_qty);
    if (Number(r.split_shortfall_adj || 0) > 0) df.splitShortfallAdj = Number(r.split_shortfall_adj);

    defectsById[df.id] = df;
    pl.defects.push(df);
  }

  for (const r of (sRes.results || [])) {
    const df = defectsById[String(r.defect_id)];
    if (!df) continue;
    const sn = String(r.sn || "").trim();
    if (!sn) continue;
    if (df.snList.indexOf(sn) === -1) df.snList.push(sn);
    const rec = { sn: sn, status: r.status || "PENDING" };
    if (r.target_pallet) rec.target = r.target_pallet;
    if (r.found_at) rec.foundAt = r.found_at;
    if (r.found_by) rec.foundBy = r.found_by;
    if (r.resolved_at) rec.resolvedAt = r.resolved_at;
    df.ngSnRecords.push(rec);
  }

  for (const r of (lRes.results || [])) {
    const scope = String(r.log_scope || "DEFECT").toUpperCase();
    if (scope === "PALLET_SPLIT") {
      const pl = palletsById[String(r.pallet_id)];
      if (!pl) continue;
      pl.splitLogs.push({
        time: r.action_time || "",
        prodDate: r.prod_date || "",
        shift: r.shift || "",
        user: r.actor || "",
        detail: r.note || ""
      });
    } else {
      const df = defectsById[String(r.defect_id)];
      if (!df) continue;
      const lg = {
        mode: r.mode || "Single",
        qty: Number(r.qty || 0),
        time: r.action_time || "",
        user: r.actor || ""
      };
      if (r.method) lg.method = r.method;
      if (r.prod_date) lg.prodDate = r.prod_date;
      if (r.shift) lg.shift = r.shift;
      if (r.note) lg.note = r.note;
      if (r.sn_list_json) {
        try {
          const parsedSns = JSON.parse(r.sn_list_json);
          if (Array.isArray(parsedSns) && parsedSns.length > 0) lg.snList = parsedSns;
        } catch (e) {}
      }
      df.logs.push(lg);
    }
  }

  return ticketsOrder;
}

/**
 * Tạo mảng lệnh SQL (INSERT/DELETE) cho 1 hồ sơ để chạy atomic trong db.batch().
 */
function buildSaveTicketStatements(db, rawTicket) {
  const t = sanitizeTicketFields(stripBase64Deep_(JSON.parse(JSON.stringify(rawTicket))));
  const st = calcTicketState(t);
  const tid = String(t.id);
  const stmts = [];

  // Xóa dữ liệu con cũ trước khi ghi mới để không bao giờ sót dòng mồ côi
  stmts.push(db.prepare("DELETE FROM action_logs WHERE ticket_id = ?").bind(tid));
  stmts.push(db.prepare("DELETE FROM defect_sns WHERE ticket_id = ?").bind(tid));
  stmts.push(db.prepare("DELETE FROM defects WHERE ticket_id = ?").bind(tid));
  stmts.push(db.prepare("DELETE FROM pallets WHERE ticket_id = ?").bind(tid));

  stmts.push(
    db.prepare(`
      INSERT OR REPLACE INTO tickets (
        id, onhold_date, created_at, line, shift, sup, model, product, bu, job,
        category, part_number, pic, action, onhold_system, lot_file_name,
        lot_sp_file_name, evidence_folder_url, date_finish, ipqc_follow_close,
        status, created_by, updated_at, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      tid,
      t.onholdDate || nowDateIso(),
      t.createdAt || nowDateTimeIso(),
      t.line || "",
      t.shift || "Day",
      t.sup || "",
      t.model || "",
      t.product || "",
      t.bu || "FC",
      t.job || "",
      t.category || "",
      t.partNumber || (st.partByDefect.some((x) => x.length > 0) ? st.partByDefect.join("\n") : ""),
      t.pic || "",
      t.action || "",
      t.onholdSystem ? 1 : 0,
      t.lotFileName || "",
      t.lotSpFileName || "",
      t.evidenceFolderUrl || "",
      t.dateFinish || "",
      t.ipqcFollowClose || "",
      st.status,
      t.createdBy || "",
      t.updatedAt || new Date().toISOString(),
      t.updatedBy || ""
    )
  );

  const usedDefIds = {};
  (t.pallets || []).forEach((p, pIdx) => {
    const pNo = String(p.palletNo || "").trim().toUpperCase() || `P${pIdx + 1}`;
    const pid = `${tid}__${pNo}`;
    const ps = calcPalletState(p);

    stmts.push(
      db.prepare(`
        INSERT OR REPLACE INTO pallets (
          id, ticket_id, pallet_no, job, total_qty, pallet_role,
          is_split_new_pallet, shortfall_qty, status, sort_order, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        pid,
        tid,
        pNo,
        p.job || t.job || "",
        Number(p.totalQty || 0),
        p.palletRole === "NG_CONSOLIDATED" ? "NG_CONSOLIDATED" : "NORMAL",
        p.isSplitNewPallet ? 1 : 0,
        Math.max(0, Number(p.shortfallQty || 0)),
        ps.code,
        pIdx,
        t.updatedAt || new Date().toISOString()
      )
    );

    // SplitLogs cấp Pallet
    (p.splitLogs || []).forEach((sl, sIdx) => {
      const slObj = typeof sl === "string" ? { detail: sl } : (sl || {});
      stmts.push(
        db.prepare(`
          INSERT INTO action_logs (
            ticket_id, pallet_id, defect_id, log_scope, mode, method, qty,
            prod_date, shift, action_time, actor, sn_list_json, note, sort_order
          ) VALUES (?, ?, NULL, 'PALLET_SPLIT', 'SplitLog', '', 0, ?, ?, ?, ?, '', ?, ?)
        `).bind(
          tid, pid,
          slObj.prodDate || "",
          slObj.shift || "",
          slObj.time || "",
          slObj.user || "",
          slObj.detail || slObj.text || "",
          sIdx
        )
      );
    });

    (p.defects || []).forEach((d, dIdx) => {
      let did = String(d.id || `d_${tid}_${pIdx}_${dIdx}`).trim();
      if (usedDefIds[did]) did = `${did}_${pIdx}_${dIdx}`;
      usedDefIds[did] = true;

      stmts.push(
        db.prepare(`
          INSERT OR REPLACE INTO defects (
            id, pallet_id, ticket_id, name, part_number, issue_category,
            issue_line, issue_sup, issue_pic, issue_action, workflow_type,
            is_new, is_added, is_split, is_partial_shortage, shortage_qty,
            initial_qty, ok_qty, sort_ok_qty, ng_found_qty, ng_reworked_qty,
            ng_split_out_qty, ng_released_qty, unsorted_released_qty,
            split_shortfall_adj, status, issue_date, issue_shift,
            added_date, added_by, defect_photo_name, defect_sp_file_name,
            issue_lot_file, sort_order
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          did, pid, tid,
          d.name || "",
          d.partNumber || "",
          d.issueCategory || "",
          d.issueLine || "",
          d.issueSup || "",
          d.issuePic || "",
          d.issueAction || "",
          d.workflowType || "",
          d.isNew ? 1 : 0,
          d.isAdded ? 1 : 0,
          d.isSplit ? 1 : 0,
          d.isPartialShortage ? 1 : 0,
          Number(d.shortageQty || 0),
          Number(d.initialQty || 0),
          Number(d.okQty || 0),
          d.sortOkQty !== undefined ? Number(d.sortOkQty) : null,
          d.ngFoundQty !== undefined ? Number(d.ngFoundQty) : null,
          d.ngReworkedQty !== undefined ? Number(d.ngReworkedQty) : null,
          d.ngSplitOutQty !== undefined ? Number(d.ngSplitOutQty) : null,
          d.ngReleasedQty !== undefined ? Number(d.ngReleasedQty) : null,
          d.unsortedReleasedQty !== undefined ? Number(d.unsortedReleasedQty) : null,
          Number(d.splitShortfallAdj || 0),
          d.status || "",
          d.issueDate || "",
          d.issueShift || "",
          d.addedDate || "",
          d.addedBy || "",
          d.defectPhotoName || "",
          d.defectSpFileName || "",
          d.issueLotFile || "",
          dIdx
        )
      );

      // Ghi SN (ưu tiên ngSnRecords, fallback snList)
      const snRecs = (Array.isArray(d.ngSnRecords) && d.ngSnRecords.length > 0)
        ? d.ngSnRecords
        : (Array.isArray(d.snList) ? d.snList.map((sn) => ({ sn: sn, status: (Number(d.okQty || 0) >= Number(d.initialQty || 0)) ? "REWORKED" : "PENDING" })) : []);

      snRecs.forEach((r, rIdx) => {
        if (!r || !String(r.sn || "").trim()) return;
        stmts.push(
          db.prepare(`
            INSERT INTO defect_sns (
              defect_id, pallet_id, ticket_id, sn, status, target_pallet,
              found_at, found_by, resolved_at, sort_order
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            did, pid, tid,
            String(r.sn).trim(),
            r.status || "PENDING",
            r.target || "",
            r.foundAt || "",
            r.foundBy || "",
            r.resolvedAt || "",
            rIdx
          )
        );
      });

      // Ghi Logs cấp Lỗi
      (d.logs || []).forEach((lg, lIdx) => {
        if (!lg) return;
        const snJson = (Array.isArray(lg.snList) && lg.snList.length > 0) ? JSON.stringify(lg.snList) : "";
        stmts.push(
          db.prepare(`
            INSERT INTO action_logs (
              ticket_id, pallet_id, defect_id, log_scope, mode, method, qty,
              prod_date, shift, action_time, actor, sn_list_json, note, sort_order
            ) VALUES (?, ?, ?, 'DEFECT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            tid, pid, did,
            lg.mode || "Single",
            lg.method || "",
            Number(lg.qty || 0),
            lg.prodDate || "",
            lg.shift || "",
            lg.time || "",
            lg.user || "",
            snJson,
            lg.note || "",
            lIdx
          )
        );
      });
    });
  });

  return stmts;
}

async function saveTicketAtomicD1(db, ticket) {
  const stmts = buildSaveTicketStatements(db, ticket);
  if (stmts.length > 0) await db.batch(stmts);
}

async function saveMultipleTicketsD1(db, ticketsList) {
  for (const tk of (ticketsList || [])) {
    await saveTicketAtomicD1(db, tk);
  }
}

async function deleteTicketD1(db, ticketId) {
  const tid = String(ticketId || "").trim();
  if (!tid) return;
  await db.batch([
    db.prepare("DELETE FROM action_logs WHERE ticket_id = ?").bind(tid),
    db.prepare("DELETE FROM defect_sns WHERE ticket_id = ?").bind(tid),
    db.prepare("DELETE FROM defects WHERE ticket_id = ?").bind(tid),
    db.prepare("DELETE FROM pallets WHERE ticket_id = ?").bind(tid),
    db.prepare("DELETE FROM tickets WHERE id = ?").bind(tid)
  ]);
}

async function appendAuditLogD1(db, action, recordId, actor, summary, snapshotObj) {
  try {
    let snapStr = "";
    if (snapshotObj) {
      snapStr = JSON.stringify(stripBase64Deep_(snapshotObj));
      if (snapStr.length > 25000) snapStr = snapStr.slice(0, 25000) + "...[TRUNCATED]";
    }
    await db.prepare(`
      INSERT INTO audit_logs (timestamp, action, record_id, actor, summary, snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(
      nowDateTimeSecIso(),
      String(action || ""),
      String(recordId || ""),
      String(actor || ""),
      String(summary || ""),
      snapStr
    ).run();
  } catch (err) {
    console.warn("appendAuditLogD1 warning:", err);
  }
}

// =============================================================================
// 4. BÙ HÀNG OK 2 CHIỀU DÙNG CHUNG (SPLIT_PALLET & COMPENSATE_OK)
// =============================================================================
function applyCompensateOkCore_(allTickets, targetTicket, targetPallet, p, actor, nowStr, shiftInfo, touchedIds) {
  const compSns = Array.isArray(p.compSNs) ? p.compSNs.map((s) => String(s || "").trim()).filter(Boolean) : [];
  const kQty = compSns.length;
  const curShortfall = Math.max(0, Number(targetPallet.shortfallQty || 0));
  if (kQty <= 0) return { ok: false, error: "Vui lòng nhập ít nhất 1 SN hàng OK bù vào." };
  if (kQty > curShortfall) return { ok: false, error: `SL bù (${kQty}) vượt quá SL đang thiếu (${curShortfall}).` };

  const fromPltNo = String(p.compPalletNo || "").trim().toUpperCase();
  const fromJob = cleanJobCode(p.compJob || targetPallet.job || targetTicket.job);
  const targetJob = cleanJobCode(targetPallet.job || targetTicket.job);
  const oldQty = Number(targetPallet.totalQty || 0);
  const nextQty = oldQty + kQty;
  const nextShortfall = Math.max(0, curShortfall - kQty);
  const stdQty = nextQty + nextShortfall;

  if (p.sourceType === "ONHOLD_DB" && p.compTicketId) {
    const compSrcTicket = allTickets.find((t) => String(t.id) === String(p.compTicketId));
    const compSrcPallet = compSrcTicket && (compSrcTicket.pallets || []).find((x) => String(x.palletNo || "").toUpperCase() === fromPltNo);
    if (!compSrcPallet) return { ok: false, error: `Không tìm thấy Pallet xuất bù ${fromPltNo} trong Database.` };
    if (isSplitCreatedPallet_(compSrcPallet)) {
      return { ok: false, error: `Pallet ${fromPltNo} là Pallet tách NG tạo mới (chỉ chứa 100% hàng NG) — không thể lấy hàng OK bù.` };
    }
    const hasUnfinishedShortage = (compSrcPallet.defects || []).some((d) => {
      const cat = String(d.issueCategory || compSrcTicket.category || "").toLowerCase();
      return (cat === "shortage material" || d.isPartialShortage) && (Number(d.initialQty || 0) - Number(d.okQty || 0) > 0);
    });
    if (hasUnfinishedShortage) {
      return { ok: false, error: `Pallet ${fromPltNo} đang thiếu vật tư chưa lắp bù xong — không thể rút hàng OK!` };
    }

    const pendingNgSnSet = getPalletPendingNgSnSet_(compSrcPallet);
    const badNgSns = compSns.filter((s) => pendingNgSnSet[String(s || "").trim().toUpperCase()]);
    if (badNgSns.length > 0) {
      return { ok: false, error: `SN ${badNgSns.join(", ")} đang là hàng NG trên Pallet ${fromPltNo} — không thể rút bù hàng OK!` };
    }

    const maxTake = getPalletAvailableOkCount_(compSrcPallet);
    if (maxTake <= 0) return { ok: false, error: `Pallet ${fromPltNo} không còn hàng OK để rút bù (toàn bộ đang là hàng NG).` };
    if (kQty > maxTake) return { ok: false, error: `Pallet ${fromPltNo} chỉ còn tối đa ${maxTake} pcs OK có thể rút bù (đã trừ máy NG).` };

    const logCompOut = `[Xuất bù -${kQty} pcs OK] -> bù sang Pallet ${targetPallet.palletNo} (Job ${targetJob}) • SN: ${compSns.join(", ")} • ${actor}`;
    const isSwap = Boolean(p.isSwapWithDest && Array.isArray(p.movedDefectKeys) && p.movedDefectKeys.length > 0);
    const swapDefKeySet = {};
    if (isSwap) p.movedDefectKeys.forEach((k) => { const nk = normalizeDefectKey(k); if (nk) swapDefKeySet[nk] = true; });

    compSrcPallet.totalQty = Math.max(0, Number(compSrcPallet.totalQty || 0) - kQty);
    (compSrcPallet.defects || []).forEach((d) => {
      if (isSwap && !swapDefKeySet[normalizeDefectKey(d.name)]) return;
      const sortOk = Number(d.sortOkQty || 0);
      const ngFound = Number(d.ngFoundQty || 0);
      const unsortRel = Number(d.unsortedReleasedQty || 0);
      const origPool = Number(d.initialQty || 0) + Number(d.ngSplitOutQty || 0);
      const hasV2 = d.sortOkQty !== undefined || d.ngFoundQty !== undefined;
      const unsorted = hasV2
        ? Math.max(0, origPool - sortOk - ngFound - unsortRel)
        : Math.max(0, Number(d.initialQty || 0) - Number(d.okQty || 0));
      const okAvail = Math.max(0, Number(d.okQty || 0));
      const takeFromOk = Math.min(okAvail, kQty);
      const takeFromUnsorted = Math.max(0, kQty - takeFromOk);

      if (takeFromOk > 0) {
        d.initialQty = Math.max(0, Number(d.initialQty || 0) - takeFromOk);
        d.okQty = Math.max(0, okAvail - takeFromOk);
        if (hasV2) {
          const dedSort = Math.min(sortOk, takeFromOk);
          d.sortOkQty = Math.max(0, sortOk - dedSort);
          const dedRw = takeFromOk - dedSort;
          if (dedRw > 0) {
            d.ngReworkedQty = Math.max(0, Number(d.ngReworkedQty || 0) - dedRw);
            d.ngFoundQty = Math.max(0, ngFound - dedRw);
          }
        }
      }
      if (takeFromUnsorted > 0 && unsorted > 0) {
        const deductU = Math.min(unsorted, takeFromUnsorted);
        d.initialQty = Math.max(Number(d.okQty || 0), Number(d.initialQty || 0) - deductU);
      }
      d.logs = d.logs || [];
      d.logs.push({
        user: actor, qty: -kQty, time: nowStr,
        prodDate: shiftInfo.prodDate, shift: shiftInfo.shift,
        mode: "CompOut", snList: compSns.slice(),
        note: `Xuất bù sang Pallet ${targetPallet.palletNo} (Job ${targetJob}) • SN: ${compSns.join(", ")}`
      });
    });
    compSrcPallet.splitLogs = compSrcPallet.splitLogs || [];
    compSrcPallet.splitLogs.push({ time: nowStr, prodDate: shiftInfo.prodDate, shift: shiftInfo.shift, user: actor, detail: logCompOut });
    compSrcTicket.updatedAt = new Date().toISOString();
    compSrcTicket.updatedBy = actor;
    if (touchedIds) touchedIds.add(String(compSrcTicket.id));
  }

  const logCompIn = `[Nhận bù +${kQty} pcs OK] <- lấy từ Pallet ${fromPltNo} (Job ${fromJob}${p.sourceType === "ONHOLD_DB" ? ", Onhold DB" : ", Line OK"}) • SN: ${compSns.join(", ")} • SL: ${oldQty} -> ${nextQty}/${stdQty}${nextShortfall === 0 ? " (Đủ)" : ` (còn thiếu ${nextShortfall})`} • ${actor}`;

  targetPallet.totalQty = nextQty;
  targetPallet.shortfallQty = nextShortfall;
  (targetPallet.defects || []).forEach((td) => {
    if (!td) return;
    const adj = Math.max(0, Number(td.splitShortfallAdj || 0));
    if (adj > 0) {
      const restoreCnt = Math.min(adj, kQty);
      const wasDone = Math.max(0, Number(td.initialQty || 0) - Number(td.okQty || 0)) === 0;
      td.initialQty = Number(td.initialQty || 0) + restoreCnt;
      td.splitShortfallAdj = Math.max(0, adj - restoreCnt);
      if (p.sourceType !== "ONHOLD_DB" || wasDone) {
        td.okQty = Math.min(td.initialQty, Number(td.okQty || 0) + restoreCnt);
        if (td.sortOkQty !== undefined) td.sortOkQty = Number(td.sortOkQty || 0) + restoreCnt;
      }
    }
  });
  targetPallet.splitLogs = targetPallet.splitLogs || [];
  targetPallet.splitLogs.push({ time: nowStr, prodDate: shiftInfo.prodDate, shift: shiftInfo.shift, user: actor, detail: logCompIn });
  if (targetPallet.defects && targetPallet.defects[0]) {
    targetPallet.defects[0].logs = targetPallet.defects[0].logs || [];
    targetPallet.defects[0].logs.push({
      user: actor, qty: kQty, time: nowStr,
      prodDate: shiftInfo.prodDate, shift: shiftInfo.shift,
      mode: "CompIn", snList: compSns.slice(),
      note: `Nhận bù từ Pallet ${fromPltNo} (Job ${fromJob}) • SN: ${compSns.join(", ")}`
    });
  }
  targetTicket.updatedAt = new Date().toISOString();
  targetTicket.updatedBy = actor;
  if (touchedIds) touchedIds.add(String(targetTicket.id));

  return { ok: true, summary: logCompIn };
}

// =============================================================================
// 5. ĐỒNG BỘ DANH MỤC MASTER (USERS, MODELS, DROPDOWNS) TỪ SHEETS -> D1
// =============================================================================
async function syncMasterTablesD1(db, payload) {
  const stmts = [];
  if (payload.masterModels && typeof payload.masterModels === "object") {
    const entries = Object.entries(payload.masterModels);
    if (entries.length > 0) {
      stmts.push(db.prepare("DELETE FROM master_models"));
      for (const [code, info] of entries) {
        const cleanCode = normalizeModelCode(code);
        if (!cleanCode) continue;
        stmts.push(
          db.prepare("INSERT OR REPLACE INTO master_models (model, product, bu, updated_at) VALUES (?, ?, ?, ?)")
            .bind(cleanCode, String((info && info.product) || "").trim(), String((info && info.bu) || "FC").trim(), new Date().toISOString())
        );
      }
    }
  }

  if (payload.masterConfig && typeof payload.masterConfig === "object") {
    const cfg = payload.masterConfig;
    const groups = [
      ["LINE", cfg.lines],
      ["SUP", cfg.supervisors || cfg.sups],
      ["CATEGORY", cfg.categories],
      ["PIC", cfg.pics],
      ["ACTION", cfg.actions],
      ["ADMIN", cfg.admins]
    ];
    const hasAny = groups.some(([, arr]) => Array.isArray(arr) && arr.length > 0);
    if (hasAny) {
      stmts.push(db.prepare("DELETE FROM master_dropdowns"));
      for (const [gType, arr] of groups) {
        if (!Array.isArray(arr)) continue;
        arr.forEach((val, idx) => {
          const v = String(val || "").trim();
          if (!v) return;
          stmts.push(
            db.prepare("INSERT OR IGNORE INTO master_dropdowns (group_type, value, sort_order, active) VALUES (?, ?, ?, 1)")
              .bind(gType, v, idx + 1)
          );
        });
      }
    }
  }

  if (Array.isArray(payload.users) && payload.users.length > 0) {
    stmts.push(db.prepare("DELETE FROM users"));
    for (const u of payload.users) {
      const msnv = String(u.empId || u.msnv || "").trim();
      if (!msnv) continue;
      stmts.push(
        db.prepare("INSERT OR REPLACE INTO users (msnv, full_name, password, role, status, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(
            msnv,
            String(u.name || u.fullName || msnv).trim(),
            String(u.password || "").trim(),
            String(u.role || (u.isAdmin ? "ADMIN" : "USER")).toUpperCase(),
            u.active === false ? "LOCK" : String(u.status || "ACTIVE").toUpperCase(),
            String(u.note || "").trim(),
            new Date().toISOString()
          )
      );
    }
  }

  if (stmts.length > 0) {
    // Chạy theo lô 80 lệnh để an toàn tuyệt đối với giới hạn D1
    for (let i = 0; i < stmts.length; i += 80) {
      await db.batch(stmts.slice(i, i + 80));
    }
  }
}

// =============================================================================
// 6. BỘ ĐỊNH TUYẾN CHÍNH (CLOUDFLARE WORKER ENTRYPOINT)
// =============================================================================
async function handleApiPost(request, env) {
  const db = env.DB;
  if (!db) return jsonResp({ ok: false, error: "Chưa gắn Cloudflare D1 Binding tên 'DB' trong wrangler.toml" }, 500);

  let data = null;
  try {
    data = await request.json();
  } catch (e) {
    return jsonResp({ ok: false, error: "Body JSON không hợp lệ." }, 400);
  }

  const secretKey = String(env.API_KEY || "IPQC2026").trim();
  const reqKey = String((data && data.apiKey) || request.headers.get("X-API-Key") || "").trim();
  if (secretKey && reqKey !== secretKey) {
    return jsonResp({ ok: false, error: "Sai API Key" }, 403);
  }

  const actionName = String((data && data.action) || "UNKNOWN").trim().toUpperCase();

  try {
    // -------------------------------------------------------------------------
    // 1. ĐĂNG NHẬP & ĐỌC DỮ LIỆU
    // -------------------------------------------------------------------------
    if (actionName === "AUTH_LOGIN") {
      const empId = String(data.empId || "").trim();
      const password = String(data.password || "").trim();
      if (!empId || !password) return jsonResp({ ok: false, error: "Vui lòng nhập đầy đủ MSNV và Mật khẩu." });

      const usersMap = await readMasterUsersD1(db);
      const rec = usersMap[empId.toUpperCase()];
      if (!rec) return jsonResp({ ok: false, error: `Không tìm thấy MSNV '${empId}' trong bảng users (D1).` });
      if (rec.active === false) return jsonResp({ ok: false, error: `Tài khoản [${rec.empId}] đang bị tạm khóa (LOCK).` });
      if (!rec.password || rec.password !== password) return jsonResp({ ok: false, error: `Sai mật khẩu cho MSNV ${rec.empId}.` });

      const [masterModels, masterConfig] = await Promise.all([readMasterModelsD1(db), readMasterConfigD1(db)]);
      return jsonResp({
        ok: true,
        action: "AUTH_LOGIN",
        backend: "CLOUDFLARE_D1",
        user: { empId: rec.empId, empName: rec.name, isAdmin: rec.isAdmin, role: rec.role },
        masterModels,
        masterConfig,
        autoBackupEnabled: true
      });
    }

    if (actionName === "LOAD_DB" || actionName === "EXPORT_ALL") {
      const [tickets, masterModels, masterConfig] = await Promise.all([
        loadTicketsFromD1(db),
        readMasterModelsD1(db),
        readMasterConfigD1(db)
      ]);
      return jsonResp({
        ok: true,
        action: actionName,
        backend: "CLOUDFLARE_D1",
        count: tickets.length,
        tickets,
        masterModels,
        masterConfig,
        modelsCount: Object.keys(masterModels).length,
        autoBackupEnabled: true,
        serverTime: new Date().toISOString()
      });
    }

    // -------------------------------------------------------------------------
    // 2. UPSERT_TICKET (TẠO MỚI + GỘP ĐỒNG THỜI KHI 2 IPQC SỬA CÙNG JOB)
    // -------------------------------------------------------------------------
    if (actionName === "UPSERT_TICKET") {
      if (!data.ticket || !data.ticket.id) return jsonResp({ ok: false, error: "Thiếu dữ liệu hồ sơ" });
      const incoming = sanitizeTicketFields(stripBase64Deep_(data.ticket));
      const actor = data.actor || incoming.updatedBy || "";
      incoming.updatedAt = new Date().toISOString();
      incoming.updatedBy = actor;

      let savedTicket = incoming;
      let finalAuditAction = data.auditAction || "UPDATE_TICKET";
      let autoMerged = false;

      if (data.auditAction === "CREATE_TICKET") {
        // Kiểm tra cùng Model + Job đang mở
        const { results: openRows } = await db.prepare(
          "SELECT id, job FROM tickets WHERE model = ? AND status NOT IN ('DONE', 'RELEASE')"
        ).bind(incoming.model).all();
        const inJobKey = normalizeJobKey(cleanJobCode(incoming.job));
        const matchRow = (openRows || []).find((r) => normalizeJobKey(cleanJobCode(r.job)) === inJobKey);

        if (matchRow) {
          const [existingTarget] = await loadTicketsFromD1(db, [String(matchRow.id)]);
          if (existingTarget) {
            mergeTicketIntoTarget_(existingTarget, incoming, actor);
            savedTicket = existingTarget;
            finalAuditAction = "AUTO_MERGE_ONHOLD";
            autoMerged = true;
          }
        } else {
          // Kiểm tra đụng ID nếu 2 IPQC tạo phiếu khác Model/Job cùng lúc
          const exIdRow = await db.prepare("SELECT id, model, job FROM tickets WHERE id = ?").bind(incoming.id).first();
          if (exIdRow && (String(exIdRow.model || "") !== incoming.model || normalizeJobKey(exIdRow.job) !== inJobKey)) {
            incoming.id = await getNextTicketIdD1(db);
          }
          if (!incoming.createdAt) incoming.createdAt = nowDateTimeIso();
        }
      } else {
        const [existingTicket] = await loadTicketsFromD1(db, [incoming.id]);
        if (existingTicket) {
          savedTicket = mergeConcurrentTicketUpdate_(existingTicket, incoming, actor);
        } else if (!incoming.createdAt) {
          incoming.createdAt = nowDateTimeIso();
        }
      }

      await saveTicketAtomicD1(db, savedTicket);
      await appendAuditLogD1(db, finalAuditAction, savedTicket.id, actor, data.auditSummary || `${savedTicket.model} • ${savedTicket.job}`, savedTicket);

      const [tickets, masterModels, masterConfig] = await Promise.all([
        loadTicketsFromD1(db),
        readMasterModelsD1(db),
        readMasterConfigD1(db)
      ]);
      return jsonResp({
        ok: true,
        action: "UPSERT_TICKET",
        backend: "CLOUDFLARE_D1",
        autoMerged,
        ticketId: savedTicket.id,
        count: tickets.length,
        tickets,
        masterModels,
        masterConfig,
        autoBackupEnabled: true,
        serverTime: new Date().toISOString()
      });
    }

    // -------------------------------------------------------------------------
    // 3. MERGE_ONHOLD
    // -------------------------------------------------------------------------
    if (actionName === "MERGE_ONHOLD") {
      const p = data.payload;
      if (!p || !p.model || !p.job || !Array.isArray(p.palletsPatch)) {
        return jsonResp({ ok: false, error: "Thiếu dữ liệu MERGE_ONHOLD" });
      }
      const actor = data.actor || "";
      const normModel = normalizeModelCode(p.model);
      const normJob = normalizeJobKey(cleanJobCode(p.job));

      const { results: openRows } = await db.prepare(
        "SELECT id, job FROM tickets WHERE model = ? AND status NOT IN ('DONE', 'RELEASE')"
      ).bind(normModel).all();
      const matchRow = (openRows || []).find((r) => normalizeJobKey(cleanJobCode(r.job)) === normJob);

      let target = null;
      if (matchRow) {
        const loaded = await loadTicketsFromD1(db, [String(matchRow.id)]);
        target = loaded[0] || null;
      }

      if (!target) {
        const newId = await getNextTicketIdD1(db);
        target = {
          id: newId,
          onholdDate: nowDateIso(),
          createdAt: p.createdAt || nowDateTimeIso(),
          line: p.line || "",
          shift: p.shift || "Day",
          sup: p.sup || "",
          model: normModel,
          product: p.product || "",
          bu: p.bu || "FC",
          job: cleanJobCode(p.job),
          category: p.category || "",
          partNumber: "",
          pic: p.pic || "",
          action: p.action || "",
          onholdSystem: Boolean(p.onholdSystem),
          lotFileName: p.lotFileName || "",
          lotSpFileName: p.lotSpFileName || "",
          evidenceFolderUrl: p.evidenceFolderUrl || "",
          dateFinish: "",
          ipqcFollowClose: "",
          createdBy: actor,
          pallets: []
        };
      } else {
        const prevSingleShift = target.shift && String(target.shift).indexOf("/") === -1 ? String(target.shift).trim() : "";
        const prevSingleLine = target.line && String(target.line).indexOf("/") === -1 ? String(target.line).trim() : "";
        const prevSingleSup = target.sup && String(target.sup).indexOf("/") === -1 ? String(target.sup).trim() : "";
        (target.pallets || []).forEach((pl) => {
          (pl.defects || []).forEach((df) => {
            if (!df.issueDate) df.issueDate = formatDateToIso(df.addedDate) || formatDateToIso(target.onholdDate);
            if (!df.issueShift) df.issueShift = inferShiftFromDateTime_(df.addedDate || target.createdAt, prevSingleShift);
            if (!df.issueLine && prevSingleLine) df.issueLine = prevSingleLine;
            if (!df.issueSup && prevSingleSup) df.issueSup = prevSingleSup;
            if (!df.issuePic && target.pic && String(target.pic).indexOf("/") === -1) df.issuePic = target.pic;
            if (!df.issueAction && target.action && String(target.action).indexOf("|") === -1) df.issueAction = target.action;
            if (!df.issueCategory && target.category) df.issueCategory = target.category;
          });
        });

        if (p.lotFileName) target.lotFileName = target.lotFileName ? `${target.lotFileName} | ${p.lotFileName}` : p.lotFileName;
        if (p.lotSpFileName) target.lotSpFileName = target.lotSpFileName ? `${target.lotSpFileName} | ${p.lotSpFileName}` : p.lotSpFileName;
        if (p.evidenceFolderUrl && !target.evidenceFolderUrl) target.evidenceFolderUrl = p.evidenceFolderUrl;
        if (p.action && (!target.action || target.action.indexOf(p.action) === -1)) target.action = target.action ? `${target.action} | ${p.action}` : p.action;
        if (p.pic && (!target.pic || target.pic.indexOf(p.pic) === -1)) target.pic = target.pic ? `${target.pic} / ${p.pic}` : p.pic;
        if (p.line) target.line = appendUniqueToken_(target.line, p.line, " / ");
        if (p.shift) target.shift = appendUniqueToken_(target.shift, p.shift, " / ");
        if (p.sup) target.sup = appendUniqueToken_(target.sup, p.sup, " / ");
        target.dateFinish = "";
      }

      target.pallets = target.pallets || [];
      const mergeTodayIso = nowDateIso();
      const mergeNowIso = p.createdAt || nowDateTimeIso();
      for (const patchPlt of p.palletsPatch) {
        const incomingDefs = (Array.isArray(patchPlt.defects) ? patchPlt.defects : []).map((incD) => {
          if (!incD.addedDate) incD.addedDate = mergeNowIso;
          if (!incD.issueDate) incD.issueDate = formatDateToIso(incD.addedDate) || mergeTodayIso;
          if (!incD.issueShift) incD.issueShift = p.shift || "Day";
          if (!incD.issueLine) incD.issueLine = p.line || "";
          if (!incD.issueSup) incD.issueSup = p.sup || "";
          if (!incD.issuePic) incD.issuePic = p.pic || "";
          if (!incD.issueAction) incD.issueAction = p.action || "";
          if (!incD.issueCategory) incD.issueCategory = p.category || "";
          return incD;
        });

        const existingPlt = target.pallets.find((x) => String(x.palletNo || "").toUpperCase() === String(patchPlt.palletNo || "").toUpperCase());
        if (!existingPlt) {
          target.pallets.push({ palletNo: patchPlt.palletNo, job: target.job, totalQty: patchPlt.qty, defects: incomingDefs });
        } else {
          existingPlt.job = target.job;
          existingPlt.defects = existingPlt.defects || [];
          for (const incD of incomingDefs) {
            const incKey = normalizeDefectKey(incD.name);
            const dupPending = existingPlt.defects.some((ed) => Math.max(0, Number(ed.initialQty || 0) - Number(ed.okQty || 0)) > 0 && normalizeDefectKey(ed.name) === incKey);
            if (!dupPending) existingPlt.defects.push(incD);
          }
          deduplicatePalletDefects_(existingPlt);
        }
      }

      const stMerged = calcTicketState(target);
      target.partNumber = stMerged.partByDefect.some((x) => x.length > 0) ? stMerged.partByDefect.join("\n") : "";
      target.updatedAt = new Date().toISOString();
      target.updatedBy = actor;

      await saveTicketAtomicD1(db, target);
      await appendAuditLogD1(db, "MERGE_ONHOLD", target.id, actor, data.auditSummary || `${target.model} • ${target.job}`, target);

      const [tickets, masterModels, masterConfig] = await Promise.all([
        loadTicketsFromD1(db),
        readMasterModelsD1(db),
        readMasterConfigD1(db)
      ]);
      return jsonResp({
        ok: true,
        action: "MERGE_ONHOLD",
        backend: "CLOUDFLARE_D1",
        ticketId: target.id,
        count: tickets.length,
        tickets,
        masterModels,
        masterConfig,
        autoBackupEnabled: true,
        serverTime: new Date().toISOString()
      });
    }

    // -------------------------------------------------------------------------
    // 4. SPLIT_PALLET (TÁCH NG + HOÁN ĐỔI 2 CHIỀU)
    // -------------------------------------------------------------------------
    if (actionName === "SPLIT_PALLET") {
      const p = data.payload;
      if (!p || !p.sourceTicketId || !p.sourcePalletNo || !p.targetPalletNo || !p.targetJob) {
        return jsonResp({ ok: false, error: "Thiếu dữ liệu tách Pallet" });
      }
      const allTickets = await loadTicketsFromD1(db);
      const todayStr = nowDateIso();
      const nowStr = p.time || nowDateTimeIso();
      const shiftInfo = getProdShiftFromDate_(new Date());
      const actor = data.actor || "Unknown";

      const srcTicket = allTickets.find((t) => String(t.id) === String(p.sourceTicketId));
      if (!srcTicket) return jsonResp({ ok: false, error: "Không tìm thấy hồ sơ nguồn" });
      const srcPallet = (srcTicket.pallets || []).find((x) => String(x.palletNo || "").toUpperCase() === String(p.sourcePalletNo).toUpperCase());
      if (!srcPallet) return jsonResp({ ok: false, error: "Không tìm thấy Pallet nguồn" });

      if (srcPallet.palletRole === "NG_CONSOLIDATED") return jsonResp({ ok: false, error: "Pallet gom NG đã khóa chức năng tách sang Pallet khác." });
      if (calcPalletState(srcPallet).isDone) return jsonResp({ ok: false, error: "Pallet đã Done — không cho phép tách hoặc gộp." });

      const srcJob = cleanJobCode(srcPallet.job || srcTicket.job);
      const targetJob = cleanJobCode(p.targetJob || srcJob);
      const targetPltNo = String(p.targetPalletNo).trim().toUpperCase();
      const destMode = String(p.destMode || "MERGE_EXISTING").toUpperCase();
      const ngMoves = Array.isArray(p.ngMoves) ? p.ngMoves : [];
      if (ngMoves.length === 0) return jsonResp({ ok: false, error: "Vui lòng chọn ít nhất 1 SN NG để tách đi." });

      const moveCnt = ngMoves.length;
      const movedSns = ngMoves.map((m) => String(m.sn || "").trim()).filter(Boolean);
      const normTargetJob = normalizeJobKey(targetJob);

      let destTicket = null;
      let destPallet = null;
      for (const rec of allTickets) {
        if (normalizeModelCode(rec.model) !== normalizeModelCode(srcTicket.model)) continue;
        for (const cp of (rec.pallets || [])) {
          if (String(cp.palletNo || "").trim().toUpperCase() === targetPltNo && normalizeJobKey(cleanJobCode(cp.job || rec.job)) === normTargetJob) {
            destTicket = rec;
            destPallet = cp;
            break;
          }
        }
        if (destPallet) break;
      }

      if (destMode === "MERGE_EXISTING") {
        if (!destPallet) return jsonResp({ ok: false, error: `Không tìm thấy Pallet ${targetPltNo} (Job ${targetJob}) đang Onhold để gộp.` });
        if (calcPalletState(destPallet).isDone) return jsonResp({ ok: false, error: `Pallet ${targetPltNo} (Job ${targetJob}) đã Done — không cho phép gộp hoặc tách.` });
      } else {
        if (destPallet) return jsonResp({ ok: false, error: `Pallet ${targetPltNo} (Job ${targetJob}) đã tồn tại — không thể tạo mới trùng mã.` });
        destTicket = allTickets.find((rec) =>
          normalizeModelCode(rec.model) === normalizeModelCode(srcTicket.model) &&
          normalizeJobKey(cleanJobCode(rec.job)) === normTargetJob &&
          !calcTicketState(rec).isDone
        ) || null;

        if (!destTicket) {
          const nextId = await getNextTicketIdD1(db);
          destTicket = {
            id: nextId,
            onholdDate: todayStr,
            createdAt: nowStr,
            line: srcTicket.line || "",
            shift: shiftInfo.shift || srcTicket.shift || "Day",
            sup: srcTicket.sup || "",
            model: srcTicket.model,
            product: srcTicket.product || "",
            bu: srcTicket.bu || "FC",
            job: targetJob,
            category: srcTicket.category || "",
            partNumber: "",
            pic: srcTicket.pic || "",
            action: srcTicket.action || "",
            lotFileName: "",
            lotSpFileName: "",
            evidenceFolderUrl: srcTicket.evidenceFolderUrl || "",
            dateFinish: "",
            ipqcFollowClose: "",
            createdBy: actor,
            updatedAt: new Date().toISOString(),
            updatedBy: actor,
            pallets: []
          };
          allTickets.unshift(destTicket);
        }
        destPallet = {
          palletNo: targetPltNo,
          job: targetJob,
          totalQty: 0,
          palletRole: "NG_CONSOLIDATED",
          isSplitNewPallet: true,
          shortfallQty: 0,
          splitLogs: [],
          defects: []
        };
        destTicket.pallets = destTicket.pallets || [];
        destTicket.pallets.push(destPallet);
      }

      const byDef = {};
      ngMoves.forEach((it) => {
        const did = String(it.defId || "");
        if (!byDef[did]) byDef[did] = { defName: it.defName || "", sns: [] };
        byDef[did].sns.push(String(it.sn || "").trim());
      });

      const resolvedMoves = [];
      const movedDefObjSet = [];
      for (const defId of Object.keys(byDef)) {
        const grp = byDef[defId];
        let srcDef = (srcPallet.defects || []).find((d) => d && d.id && d.id === defId);
        if (!srcDef && grp.defName) {
          const tgtKey = normalizeDefectKey(grp.defName);
          srcDef = (srcPallet.defects || []).find((d) => d && normalizeDefectKey(d.name) === tgtKey && (Number(d.initialQty || 0) - Number(d.okQty || 0)) > 0)
            || (srcPallet.defects || []).find((d) => d && normalizeDefectKey(d.name) === tgtKey);
        }
        if (srcDef) {
          resolvedMoves.push({ srcDef, grp });
          if (movedDefObjSet.indexOf(srcDef) === -1) movedDefObjSet.push(srcDef);
        }
      }
      if (resolvedMoves.length === 0) {
        return jsonResp({ ok: false, error: "Không tìm thấy lỗi tương ứng trên Pallet nguồn để tách NG. Hãy làm mới dữ liệu và thử lại." });
      }

      const movedNamesJoined = Object.keys(byDef).map((k) => byDef[k].defName).filter(Boolean).join(", ");
      const logOutTxt = `[Tách đi -${moveCnt} pcs NG] -> chuyển sang Pallet ${destPallet.palletNo} (Job ${targetJob}) • Lỗi: ${movedNamesJoined} • SN: ${movedSns.join(", ")} • ${actor}`;
      const logInTxt = `[Nhận tách +${moveCnt} pcs NG] <- nhận từ Pallet ${srcPallet.palletNo} (Job ${srcJob}) • Lỗi: ${movedNamesJoined} • SN: ${movedSns.join(", ")} • ${actor}`;

      srcPallet.totalQty = Math.max(0, Number(srcPallet.totalQty || 0) - moveCnt);
      srcPallet.shortfallQty = Math.max(0, Number(srcPallet.shortfallQty || 0)) + moveCnt;
      srcPallet.splitLogs = srcPallet.splitLogs || [];
      srcPallet.splitLogs.push({ time: nowStr, prodDate: shiftInfo.prodDate, shift: shiftInfo.shift, user: actor, detail: logOutTxt });

      const movedDefSpecs = [];
      resolvedMoves.forEach(({ srcDef, grp }) => {
        const cnt = grp.sns.length;
        srcDef.ngSplitOutQty = Number(srcDef.ngSplitOutQty || 0) + cnt;
        srcDef.initialQty = Math.max(Number(srcDef.okQty || 0), Number(srcDef.initialQty || 0) - cnt);
        if (Array.isArray(srcDef.ngSnRecords)) {
          srcDef.ngSnRecords.forEach((r) => {
            if (r && grp.sns.indexOf(r.sn) !== -1 && r.status === "PENDING") {
              r.status = "SPLIT_OUT";
              r.target = destPallet.palletNo;
              r.resolvedAt = nowStr;
            }
          });
        }
        const origPool = Number(srcDef.initialQty || 0) + Number(srcDef.ngSplitOutQty || 0);
        const sortOk = Number(srcDef.sortOkQty || 0);
        const ngFound = Number(srcDef.ngFoundQty || 0);
        const ngRw = Number(srcDef.ngReworkedQty || 0);
        const ngRel = Number(srcDef.ngReleasedQty || 0);
        const unsortRel = Number(srcDef.unsortedReleasedQty || 0);
        if (srcDef.sortOkQty !== undefined || srcDef.ngFoundQty !== undefined) {
          const remUnsort = Math.max(0, origPool - sortOk - ngFound - unsortRel);
          const remNg = Math.max(0, ngFound - ngRw - Number(srcDef.ngSplitOutQty || 0) - ngRel);
          srcDef.okQty = Math.max(0, Number(srcDef.initialQty || 0) - (remUnsort + remNg));
        } else {
          srcDef.okQty = Math.min(Number(srcDef.initialQty || 0), Number(srcDef.okQty || 0));
        }
        srcDef.logs = srcDef.logs || [];
        srcDef.logs.push({
          user: actor, qty: -cnt, time: nowStr,
          prodDate: shiftInfo.prodDate, shift: shiftInfo.shift,
          mode: "SplitOut", snList: grp.sns.slice(),
          note: `Chuyển sang Pallet ${destPallet.palletNo} (Job ${targetJob}) • SN: ${grp.sns.join(", ")}`
        });
        movedDefSpecs.push({
          name: srcDef.name,
          partNumber: srcDef.partNumber || "",
          issueCategory: srcDef.issueCategory || srcTicket.category || "",
          sns: grp.sns.slice(),
          cnt
        });
      });

      const touchedIds = new Set([String(srcTicket.id), String(destTicket.id)]);
      let compSummary = "";

      if (p.compensateOk && Array.isArray(p.compSNs) && p.compSNs.length > 0) {
        const movedSnSet = {};
        movedSns.forEach((s) => { movedSnSet[String(s || "").trim().toUpperCase()] = true; });
        const overlapSns = p.compSNs.filter((s) => movedSnSet[String(s || "").trim().toUpperCase()]);
        if (overlapSns.length > 0) {
          return jsonResp({ ok: false, error: `SN hàng OK bù bị trùng với SN NG vừa tách (${overlapSns.join(", ")})!` });
        }
        const compPltUpper = String(p.compPalletNo || "").trim().toUpperCase();
        const compJobKey = normalizeJobKey(cleanJobCode(p.compJob || srcJob));
        const isSwapWithDest = Boolean(
          (p.compSourceType || "NON_ONHOLD") === "ONHOLD_DB" &&
          destMode === "MERGE_EXISTING" &&
          compPltUpper === targetPltNo &&
          compJobKey === normTargetJob
        );
        const movedDefKeys = movedDefSpecs.map((sp) => normalizeDefectKey(sp.name)).filter(Boolean);

        const cRes = applyCompensateOkCore_(allTickets, srcTicket, srcPallet, {
          sourceType: p.compSourceType || "NON_ONHOLD",
          compTicketId: p.compTicketId || "",
          compPalletNo: p.compPalletNo || "",
          compJob: p.compJob || "",
          compSNs: p.compSNs,
          isSwapWithDest,
          movedDefectKeys
        }, actor, nowStr, shiftInfo, touchedIds);
        if (!cRes.ok) return jsonResp(cRes);
        compSummary = " | " + cRes.summary;
      }

      // Đồng bộ các lỗi full-pallet khác trên Pallet nguồn nếu tách NG mà chưa bù đủ OK
      (srcPallet.defects || []).forEach((otherDef) => {
        if (!otherDef || movedDefObjSet.indexOf(otherDef) !== -1) return;
        if (otherDef.isNew || otherDef.isPartialShortage || otherDef.isSplit) return;
        const curInitOther = Number(otherDef.initialQty || 0);
        if (curInitOther > Number(srcPallet.totalQty || 0)) {
          const dropOther = curInitOther - Number(srcPallet.totalQty || 0);
          otherDef.initialQty = Number(srcPallet.totalQty || 0);
          otherDef.okQty = Math.min(otherDef.initialQty, Number(otherDef.okQty || 0));
          otherDef.splitShortfallAdj = Number(otherDef.splitShortfallAdj || 0) + dropOther;
          otherDef.logs = otherDef.logs || [];
          otherDef.logs.push({
            user: actor, qty: -dropOther, time: nowStr,
            prodDate: shiftInfo.prodDate, shift: shiftInfo.shift,
            mode: "SplitOut",
            note: `Điều chỉnh theo SL Pallet nguồn tách NG chưa bù đủ (tạm giảm ${dropOther} pcs)`
          });
        }
      });

      movedDefSpecs.forEach((spec) => {
        destPallet.defects = destPallet.defects || [];
        const existDestDef = destPallet.defects.find((d) => normalizeDefectKey(d.name) === normalizeDefectKey(spec.name));
        if (existDestDef) {
          existDestDef.initialQty = Number(existDestDef.initialQty || 0) + spec.cnt;
          existDestDef.ngFoundQty = Number(existDestDef.ngFoundQty || 0) + spec.cnt;
          existDestDef.ngSnRecords = Array.isArray(existDestDef.ngSnRecords) ? existDestDef.ngSnRecords : [];
          existDestDef.snList = Array.isArray(existDestDef.snList) ? existDestDef.snList : [];
          spec.sns.forEach((sn) => {
            existDestDef.ngSnRecords.push({ sn, status: "PENDING", foundAt: nowStr, foundBy: actor });
            if (existDestDef.snList.indexOf(sn) === -1) existDestDef.snList.push(sn);
          });
          existDestDef.logs = existDestDef.logs || [];
          existDestDef.logs.push({
            user: actor, qty: spec.cnt, time: nowStr,
            prodDate: shiftInfo.prodDate, shift: shiftInfo.shift,
            mode: "SplitIn", snList: spec.sns.slice(),
            note: `Nhận từ Pallet ${srcPallet.palletNo} (Job ${srcJob}) • SN: ${spec.sns.join(", ")}`
          });
        } else {
          destPallet.defects.push({
            id: `dsplit_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
            name: spec.name,
            partNumber: spec.partNumber,
            issueCategory: spec.issueCategory,
            isNew: false,
            isSplit: true,
            initialQty: spec.cnt,
            okQty: 0,
            ngFoundQty: spec.cnt,
            ngReworkedQty: 0,
            ngSplitOutQty: 0,
            addedDate: nowStr,
            addedBy: actor,
            issueDate: shiftInfo.prodDate,
            issueShift: shiftInfo.shift,
            ngSnRecords: spec.sns.map((sn) => ({ sn, status: "PENDING", foundAt: nowStr, foundBy: actor })),
            snList: spec.sns.slice(),
            logs: [{
              user: actor, qty: spec.cnt, time: nowStr,
              prodDate: shiftInfo.prodDate, shift: shiftInfo.shift,
              mode: "SplitIn", snList: spec.sns.slice(),
              note: `Nhận từ Pallet ${srcPallet.palletNo} (Job ${srcJob}) • SN: ${spec.sns.join(", ")}`
            }]
          });
        }
      });

      destPallet.totalQty = Number(destPallet.totalQty || 0) + moveCnt;
      destPallet.palletRole = "NG_CONSOLIDATED";
      destPallet.splitLogs = destPallet.splitLogs || [];
      destPallet.splitLogs.push({ time: nowStr, prodDate: shiftInfo.prodDate, shift: shiftInfo.shift, user: actor, detail: logInTxt });

      destTicket.dateFinish = "";
      destTicket.updatedAt = new Date().toISOString();
      destTicket.updatedBy = actor;

      if (calcTicketState(srcTicket).isDone) {
        srcTicket.dateFinish = todayStr;
        srcTicket.ipqcFollowClose = actor;
      }
      srcTicket.updatedAt = new Date().toISOString();
      srcTicket.updatedBy = actor;

      const changedTickets = allTickets.filter((t) => touchedIds.has(String(t.id)));
      await saveMultipleTicketsD1(db, changedTickets);
      await appendAuditLogD1(db, "SPLIT_PALLET", `${srcTicket.id}->${destTicket.id}`, actor, logOutTxt + compSummary, p);

      const tickets = await loadTicketsFromD1(db);
      return jsonResp({
        ok: true,
        action: "SPLIT_PALLET",
        backend: "CLOUDFLARE_D1",
        count: tickets.length,
        tickets,
        autoBackupEnabled: true,
        serverTime: new Date().toISOString()
      });
    }

    // -------------------------------------------------------------------------
    // 5. COMPENSATE_OK
    // -------------------------------------------------------------------------
    if (actionName === "COMPENSATE_OK") {
      const p = data.payload;
      if (!p || !p.targetTicketId || !p.targetPalletNo || !Array.isArray(p.compSNs) || p.compSNs.length === 0) {
        return jsonResp({ ok: false, error: "Thiếu dữ liệu bù hàng OK hoặc danh sách SN." });
      }
      const needIds = [String(p.targetTicketId)];
      if (p.compTicketId && String(p.compTicketId) !== String(p.targetTicketId)) needIds.push(String(p.compTicketId));
      const subsetTickets = await loadTicketsFromD1(db, needIds);

      const actor = data.actor || "Unknown";
      const nowStr = p.time || nowDateTimeIso();
      const shiftInfo = getProdShiftFromDate_(new Date());

      const targetTicket = subsetTickets.find((t) => String(t.id) === String(p.targetTicketId));
      if (!targetTicket) return jsonResp({ ok: false, error: "Không tìm thấy hồ sơ cần bù hàng." });
      const targetPallet = (targetTicket.pallets || []).find((x) => String(x.palletNo || "").toUpperCase() === String(p.targetPalletNo).toUpperCase());
      if (!targetPallet) return jsonResp({ ok: false, error: "Không tìm thấy Pallet cần bù hàng." });

      const touchedIds = new Set([String(targetTicket.id)]);
      const compRes = applyCompensateOkCore_(subsetTickets, targetTicket, targetPallet, p, actor, nowStr, shiftInfo, touchedIds);
      if (!compRes.ok) return jsonResp(compRes);

      const changedTickets = subsetTickets.filter((t) => touchedIds.has(String(t.id)));
      await saveMultipleTicketsD1(db, changedTickets);
      await appendAuditLogD1(db, "COMPENSATE_OK", targetTicket.id, actor, compRes.summary, p);

      const tickets = await loadTicketsFromD1(db);
      return jsonResp({
        ok: true,
        action: "COMPENSATE_OK",
        backend: "CLOUDFLARE_D1",
        summary: compRes.summary,
        count: tickets.length,
        tickets,
        autoBackupEnabled: true,
        serverTime: new Date().toISOString()
      });
    }

    // -------------------------------------------------------------------------
    // 6. ADMIN ACTIONS (EDIT, DELETE, BULK DEFECTS, MERGE DUP JOBS, ADD MODEL)
    // -------------------------------------------------------------------------
    if (actionName === "ADMIN_EDIT_TICKET") {
      if (!(await isAdminEmpIdD1(db, data.empId))) return jsonResp({ ok: false, error: "Chỉ tài khoản Admin mới có quyền chỉnh sửa hồ sơ." });
      if (!data.ticket || !data.ticket.id) return jsonResp({ ok: false, error: "Thiếu dữ liệu hồ sơ cần sửa." });

      const incoming = sanitizeTicketFields(stripBase64Deep_(data.ticket));
      const actor = data.actor || ("Admin " + data.empId);
      const keepManualFinish = Boolean(incoming.keepManualFinish);
      delete incoming.keepManualFinish;
      (incoming.pallets || []).forEach((pl) => deduplicatePalletDefects_(pl));

      const st = calcTicketState(incoming);
      if (st.isDone) {
        if (!incoming.dateFinish) incoming.dateFinish = nowDateIso();
        if (!incoming.ipqcFollowClose) incoming.ipqcFollowClose = actor;
      } else if (!keepManualFinish) {
        incoming.dateFinish = "";
      }
      incoming.partNumber = st.partByDefect.some((x) => x.length > 0) ? st.partByDefect.join("\n") : "";
      incoming.updatedAt = new Date().toISOString();
      incoming.updatedBy = actor;

      const [prevT] = await loadTicketsFromD1(db, [incoming.id]);
      if (prevT) {
        if (!incoming.createdAt && prevT.createdAt) incoming.createdAt = prevT.createdAt;
        const oldDateIso = formatDateToIso(prevT.onholdDate);
        const newDateIso = formatDateToIso(incoming.onholdDate);
        if (newDateIso && newDateIso !== oldDateIso) {
          (incoming.pallets || []).forEach((pl) => (pl.defects || []).forEach((df) => {
            const curD = formatDateToIso(df.issueDate || df.addedDate);
            if (!curD || curD === oldDateIso) df.issueDate = newDateIso;
          }));
        }
      }

      await saveTicketAtomicD1(db, incoming);
      await appendAuditLogD1(db, "ADMIN_EDIT_TICKET", incoming.id, actor, data.auditSummary || `Admin sửa #${incoming.id}`, incoming);

      const tickets = await loadTicketsFromD1(db);
      return jsonResp({
        ok: true,
        action: "ADMIN_EDIT_TICKET",
        backend: "CLOUDFLARE_D1",
        ticketId: incoming.id,
        count: tickets.length,
        tickets,
        autoBackupEnabled: true,
        serverTime: new Date().toISOString()
      });
    }

    if (actionName === "ADMIN_DELETE_TICKET") {
      if (!(await isAdminEmpIdD1(db, data.empId))) return jsonResp({ ok: false, error: "Chỉ tài khoản Admin mới có quyền xóa hồ sơ." });
      const delId = String(data.ticketId || "").trim();
      if (!delId) return jsonResp({ ok: false, error: "Thiếu mã hồ sơ cần xóa." });

      const [target] = await loadTicketsFromD1(db, [delId]);
      const actor = data.actor || ("Admin " + data.empId);
      await deleteTicketD1(db, delId);
      await appendAuditLogD1(db, "ADMIN_DELETE_TICKET", delId, actor, `Admin xóa hồ sơ #${delId}`, target || null);

      const tickets = await loadTicketsFromD1(db);
      return jsonResp({
        ok: true,
        action: "ADMIN_DELETE_TICKET",
        backend: "CLOUDFLARE_D1",
        ticketId: delId,
        count: tickets.length,
        tickets,
        autoBackupEnabled: true,
        serverTime: new Date().toISOString()
      });
    }

    if (actionName === "ADMIN_BULK_UPDATE_DEFECTS") {
      if (!(await isAdminEmpIdD1(db, data.empId))) return jsonResp({ ok: false, error: "Chỉ tài khoản Admin mới có quyền sửa lỗi hàng loạt." });
      const oldName = String(data.oldDefectName || "").trim();
      const oldKey = normalizeDefectKey(oldName);
      if (!oldKey) return jsonResp({ ok: false, error: "Thiếu tên lỗi gốc cần chỉnh sửa." });

      const mode = String(data.mode || "UPDATE").toUpperCase();
      const newName = String(data.newDefectName || "").trim();
      const partMode = String(data.partMode || "KEEP").toUpperCase();
      const newPart = String(data.newPartNumber || "").trim();
      const restrictIds = Array.isArray(data.ticketIds) && data.ticketIds.length > 0 ? data.ticketIds.map((x) => String(x).trim()) : null;
      const pltSet = {};
      const restrictPlts = Array.isArray(data.palletNos) && data.palletNos.length > 0;
      if (restrictPlts) data.palletNos.forEach((pn) => { pltSet[String(pn).trim().toUpperCase()] = true; });

      const scopeTickets = await loadTicketsFromD1(db, restrictIds);
      const nowStr = nowDateTimeIso();
      const todayStr = nowDateIso();
      const actor = data.actor || ("Admin " + data.empId);

      let updatedTickets = 0, updatedDefects = 0, mergedDupDefects = 0, skippedEmptyPallets = 0;
      const changedList = [];

      for (const t of scopeTickets) {
        let ticketTouched = false;
        (t.pallets || []).forEach((p) => {
          if (restrictPlts && !pltSet[String(p.palletNo || "").trim().toUpperCase()]) return;
          const defs = Array.isArray(p.defects) ? p.defects : [];
          if (mode === "DELETE") {
            const kept = defs.filter((d) => normalizeDefectKey(d.name) !== oldKey);
            if (kept.length !== defs.length) {
              if (kept.length === 0) skippedEmptyPallets++;
              else { updatedDefects += (defs.length - kept.length); p.defects = kept; ticketTouched = true; }
            }
          } else {
            defs.forEach((d) => {
              if (normalizeDefectKey(d.name) !== oldKey) return;
              const changes = [];
              if (newName && newName !== String(d.name || "").trim()) { changes.push(`Tên: '${d.name}'->'${newName}'`); d.name = newName; }
              if (partMode === "CLEAR" && d.partNumber) { changes.push(`Xóa Part '${d.partNumber}'`); d.partNumber = ""; }
              else if (partMode === "SET" && newPart !== String(d.partNumber || "").trim()) { changes.push(`Part->'${newPart}'`); d.partNumber = newPart; }
              if (changes.length > 0) {
                d.logs = d.logs || [];
                d.logs.push({ user: actor, qty: 0, time: nowStr, mode: "AdminEdit", note: `Admin sửa hàng loạt (${changes.join(", ")})` });
                updatedDefects++;
                ticketTouched = true;
              }
            });
            const mergedDups = deduplicatePalletDefects_(p);
            if (mergedDups > 0) { mergedDupDefects += mergedDups; ticketTouched = true; }
          }
        });

        if (ticketTouched) {
          const st = calcTicketState(t);
          t.partNumber = st.partByDefect.some((x) => x.length > 0) ? st.partByDefect.join("\n") : "";
          if (st.isDone && !t.dateFinish) { t.dateFinish = todayStr; t.ipqcFollowClose = actor; }
          else if (!st.isDone) t.dateFinish = "";
          t.updatedAt = new Date().toISOString();
          t.updatedBy = actor;
          updatedTickets++;
          changedList.push(t);
        }
      }

      const summaryText = mode === "DELETE"
        ? `Đã xóa lỗi '${oldName}' trên ${updatedTickets} hồ sơ (${updatedDefects} dòng lỗi)`
        : `Đã sửa '${oldName}'${newName ? ` -> '${newName}'` : ""}${partMode === "CLEAR" ? " [Xóa Part]" : (partMode === "SET" ? ` [Part: ${newPart}]` : "")} trên ${updatedTickets} hồ sơ (${updatedDefects} dòng lỗi${mergedDupDefects > 0 ? `, tự gộp ${mergedDupDefects} dòng trùng` : ""})`;

      if (changedList.length > 0) {
        await saveMultipleTicketsD1(db, changedList);
        await appendAuditLogD1(db, "ADMIN_BULK_UPDATE_DEFECTS", "BULK", actor, summaryText, null);
      }

      const tickets = await loadTicketsFromD1(db);
      return jsonResp({
        ok: true,
        action: "ADMIN_BULK_UPDATE_DEFECTS",
        backend: "CLOUDFLARE_D1",
        updatedTickets,
        updatedDefects,
        skippedEmptyPallets,
        summary: updatedTickets > 0 ? summaryText : "Không có dòng lỗi nào cần thay đổi.",
        count: tickets.length,
        tickets,
        autoBackupEnabled: true,
        serverTime: new Date().toISOString()
      });
    }

    if (actionName === "ADMIN_MERGE_DUPLICATE_JOBS") {
      if (!(await isAdminEmpIdD1(db, data.empId))) return jsonResp({ ok: false, error: "Chỉ tài khoản Admin mới có quyền gộp hồ sơ trùng Model + Job." });
      const actor = data.actor || ("Admin " + data.empId);
      const allTickets = await loadTicketsFromD1(db);
      const openTickets = allTickets.filter((t) => !calcTicketState(t).isDone);
      openTickets.sort((a, b) => ((b.pallets || []).length - (a.pallets || []).length) || (scoreTicketCompleteness_(b) - scoreTicketCompleteness_(a)));

      const groupMap = {};
      const updatedTargets = new Map();
      const idsToDelete = [];
      let mergedGroups = 0;
      const touchedGroups = {};

      for (const t of openTickets) {
        const mKey = normalizeModelCode(t.model);
        const jKey = normalizeJobKey(cleanJobCode(t.job));
        if (!mKey || !jKey) continue;
        const gKey = `${mKey}__${jKey}`;
        if (!groupMap[gKey]) {
          groupMap[gKey] = t;
        } else {
          mergeTicketIntoTarget_(groupMap[gKey], t, actor);
          updatedTargets.set(String(groupMap[gKey].id), groupMap[gKey]);
          idsToDelete.push(String(t.id));
          if (!touchedGroups[gKey]) { touchedGroups[gKey] = true; mergedGroups++; }
        }
      }

      if (idsToDelete.length > 0) {
        await saveMultipleTicketsD1(db, Array.from(updatedTargets.values()));
        for (const delId of idsToDelete) await deleteTicketD1(db, delId);
        await appendAuditLogD1(db, "MERGE_DUP_OPEN_JOBS", "ALL", actor, `Gộp ${idsToDelete.length} phiếu trùng vào ${mergedGroups} nhóm`, null);
      }

      const tickets = await loadTicketsFromD1(db);
      return jsonResp({
        ok: true,
        action: "ADMIN_MERGE_DUPLICATE_JOBS",
        backend: "CLOUDFLARE_D1",
        mergedGroups,
        mergedTickets: idsToDelete.length,
        count: tickets.length,
        tickets,
        autoBackupEnabled: true,
        serverTime: new Date().toISOString()
      });
    }

    if (actionName === "ADD_MODEL") {
      const modelCode = normalizeModelCode(data.model);
      const productVal = String(data.flatform || data.product || "").trim();
      const buVal = String(data.bu || "").trim().toUpperCase();
      if (!modelCode || !productVal || !buVal) return jsonResp({ ok: false, error: "Vui lòng nhập đủ Model, Product và BU." });

      const ex = await db.prepare("SELECT model FROM master_models WHERE model = ?").bind(modelCode).first();
      await db.prepare("INSERT OR REPLACE INTO master_models (model, product, bu, updated_at) VALUES (?, ?, ?, ?)")
        .bind(modelCode, productVal, buVal, new Date().toISOString()).run();
      await appendAuditLogD1(db, "ADD_MODEL", modelCode, data.actor || "Admin", `${ex ? "Cập nhật" : "Thêm"} Model: ${modelCode} | ${productVal} | ${buVal}`, null);

      const masterModels = await readMasterModelsD1(db);
      return jsonResp({
        ok: true,
        action: "ADD_MODEL",
        backend: "CLOUDFLARE_D1",
        updated: Boolean(ex),
        model: modelCode,
        product: productVal,
        bu: buVal,
        modelsCount: Object.keys(masterModels).length,
        masterModels
      });
    }

    // -------------------------------------------------------------------------
    // 7. DI TRÚ DỮ LIỆU TỪ GOOGLE SHEETS -> CLOUDFLARE D1 (1-CLICK MIGRATION)
    // -------------------------------------------------------------------------
    if (actionName === "SYNC_MASTER_FROM_SHEETS") {
      await syncMasterTablesD1(db, data);
      await appendAuditLogD1(db, "SYNC_MASTER_FROM_SHEETS", "MASTER", data.actor || "Sheets_Sync", "Đồng bộ Master_Users / Master_Models / Master_Dropdowns vào D1", null);
      const [masterModels, masterConfig] = await Promise.all([readMasterModelsD1(db), readMasterConfigD1(db)]);
      return jsonResp({
        ok: true,
        action: "SYNC_MASTER_FROM_SHEETS",
        modelsCount: Object.keys(masterModels).length,
        usersCount: Object.keys(masterConfig.usersDirectory || {}).length
      });
    }

    if (actionName === "IMPORT_SNAPSHOT" || actionName === "SYNC_DB") {
      if (data.clearExisting === true) {
        await db.batch([
          db.prepare("DELETE FROM action_logs"),
          db.prepare("DELETE FROM defect_sns"),
          db.prepare("DELETE FROM defects"),
          db.prepare("DELETE FROM pallets"),
          db.prepare("DELETE FROM tickets")
        ]);
      }

      if (data.masterModels || data.masterConfig || data.users) {
        await syncMasterTablesD1(db, data);
      }

      const incomingTickets = Array.isArray(data.tickets) ? data.tickets : [];
      for (const tk of incomingTickets) {
        if (!tk || !tk.id) continue;
        await saveTicketAtomicD1(db, tk);
      }

      const cntRow = await db.prepare("SELECT COUNT(*) AS cnt FROM tickets").first();
      if (!data.skipAudit) {
        await appendAuditLogD1(db, actionName, "MIGRATE", data.actor || "Migration", `Import ${incomingTickets.length} phiếu (tổng D1: ${(cntRow && cntRow.cnt) || 0})`, null);
      }

      return jsonResp({
        ok: true,
        action: actionName,
        backend: "CLOUDFLARE_D1",
        importedBatch: incomingTickets.length,
        totalInD1: Number((cntRow && cntRow.cnt) || 0),
        serverTime: new Date().toISOString()
      });
    }

    return jsonResp({ ok: false, error: `Action không được hỗ trợ trên Cloudflare D1: ${actionName}` }, 400);
  } catch (err) {
    console.error(`D1 API Error [${actionName}]:`, err);
    return jsonResp({ ok: false, error: (err && err.message) ? err.message : String(err) }, 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // CORS Preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    // Health check & Export GET endpoint
    if (url.pathname === "/api/health" || (url.pathname === "/api" && request.method === "GET")) {
      try {
        const db = env.DB;
        const [tCnt, pCnt, dCnt, uCnt, mCnt] = await db.batch([
          db.prepare("SELECT COUNT(*) AS c FROM tickets"),
          db.prepare("SELECT COUNT(*) AS c FROM pallets"),
          db.prepare("SELECT COUNT(*) AS c FROM defects"),
          db.prepare("SELECT COUNT(*) AS c FROM users"),
          db.prepare("SELECT COUNT(*) AS c FROM master_models")
        ]);
        return jsonResp({
          ok: true,
          service: "IPQC FGs Onhold & Rework — Cloudflare D1 SQL API (v1.0)",
          counts: {
            tickets: tCnt.results[0].c,
            pallets: pCnt.results[0].c,
            defects: dCnt.results[0].c,
            users: uCnt.results[0].c,
            models: mCnt.results[0].c
          },
          serverTime: new Date().toISOString()
        });
      } catch (err) {
        return jsonResp({ ok: false, error: err.message }, 500);
      }
    }

    // API POST endpoint
    if (url.pathname === "/api" && request.method === "POST") {
      return handleApiPost(request, env);
    }

    // Phục vụ toàn bộ file tĩnh Frontend (index.html, app.js, api.js, photo_uploader.js, user_guide.html)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("IPQC Worker active. Attach static assets or call POST /api.", { status: 200 });
  }
};

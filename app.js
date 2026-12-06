/**
 * =============================================================================
 * IPQC FGs ONHOLD & REWORK — CORE APP LOGIC (v11.7 FINAL)
 * =============================================================================
 * Tích hợp đồng bộ 100% với api.js + Google Apps Script Bridge v9.4 (Mã.gs):
 *   1. Đăng nhập riêng từng IPQC (AUTH_LOGIN + Master_Users) & phân quyền Admin.
 *   2. Đồng bộ trực tiếp qua IPQC_API (LOAD_DB, UPSERT_TICKET, MERGE_ONHOLD,
 *      SPLIT_PALLET, COMPENSATE_OK, TEST, BACKUP_NOW, ADD_MODEL, ADMIN_*).
 *   3. Upload ảnh song song qua vùng tạm (_TEMP -> COMMIT_FILES) bằng IPQC_API.
 *   4. Quy trình 1 (Lỗi chất lượng): Sorting (OK/NG + ràng buộc đủ SN + Bằng
 *      chứng Rework) -> Rework NG (tick trực tiếp SN NG đã sửa xong).
 *   5. Quy trình 2 (Shortage material): đi thẳng Rework 100% (hoặc SL Thiếu lẻ).
 *   6. Phát sinh nhiều lỗi NG mới (+ Thêm lỗi phát sinh mới) trên Sorting & Rework.
 *   7. Release: Radio chọn 1 trong 2 (System / Physical), bỏ tick sẵn khi >= 2 lỗi.
 *   8. Tách chuyển NG & Bù hàng OK: Khóa Pallet Done & Pallet gom NG; Picker chỉ
 *      xổ khi gõ số Pallet (Cùng Job & Khác Job cùng Model); Logfile 2 chiều.
 */
(function () {
  "use strict";

  // ===========================================================================
  // 1. HẰNG SỐ, CẤU HÌNH & TRẠNG THÁI TOÀN CỤC
  // ===========================================================================
  const APP_VERSION = "11.7";
  const STORAGE_DATA_KEY = "ipqc_tickets_pa1_cache";
  const STORAGE_USER_KEY = "ipqc_current_user_v8";
  const STORAGE_META_KEY = "ipqc_master_meta_cache_v8";

  const DEFAULT_MODELS = [
    { model: "025790001", product: "SV061", bu: "FC" },
    { model: "025790002", product: "SV061", bu: "FC" },
    { model: "025790007", product: "SV061", bu: "FC" },
    { model: "025790009", product: "SV061", bu: "FC" },
    { model: "025790015", product: "SV061-CPT", bu: "CPT" },
    { model: "025810004", product: "BH536", bu: "FC" },
    { model: "025810012", product: "BH536", bu: "FC" },
    { model: "025920003", product: "CW102", bu: "FC" },
    { model: "026040008", product: "SV075", bu: "FC" },
    { model: "026110005", product: "HV380", bu: "FC" }
  ];

  const DEFAULT_DROPDOWNS = {
    lines: ["D4/5-01", "D4/5-02", "D4/5-03B", "D4/5-03C", "D4/5-06", "D4/5-11", "D4/5-12"],
    sups: ["TAI", "NAM", "GIAN", "BUU"],
    categories: ["Assembly", "Cosmetic", "Function", "Material", "Shortage material", "Packing", "Other"],
    pics: ["PDN", "SQE", "PIE", "PE", "ME", "WH", "IQC", "IPQC", "TBD"],
    actions: [
      "Sorting & Rework 100%",
      "Rework 100%",
      "Sorting 100%",
      "PDN need to check material and rework",
      "Replace component",
      "Repacking",
      "Return to Supplier",
      "Scrap",
      "TBD"
    ],
    admins: ["633203", "ADMIN"]
  };

  const state = {
    tickets: [],
    lastTicketsSnapshot: "",
    masterModels: DEFAULT_MODELS.slice(),
    dropdowns: JSON.parse(JSON.stringify(DEFAULT_DROPDOWNS)),
    usersDirectory: {},
    currentUser: null,
    activeFilter: "OPEN",
    searchQuery: "",
    activeTicketId: null,
    activePalletIdx: null,
    activePalletTab: "OPEN",
    palletSearchQuery: "",
    bulkRelMode: false,
    bulkRelSelected: {},
    isBusySaving: false,
    lastCreatedSnapshot: null,
    pendingCreatePayload: null,
    pendingMergeTargetId: null,
    createPalletQtyMap: {},
    totalQtyAutoSynced: false,
    // Upload arrays (quản lý trực tiếp bởi IPQC_API)
    lotPhotos: [],
    sortCtx: null,
    sortPhotos: [],
    sortNewDefClusters: [],
    rwCtx: null,
    rwPhotos: [],
    rwNewDefClusters: [],
    relCtx: null,
    relPhotos: [],
    splitCtx: null,
    compCtx: null,
    admTicketId: null,
    admOrigJobDefKeys: [],
    admPalletCtx: null,
    admBulkScopeIds: null
  };

  let toastTimer = null;
  let newDefClusterSeq = 1;

  // ===========================================================================
  // 2. TIỆN ÍCH CƠ BẢN (DOM, CHUỖI, NGÀY CA, SN, PALLET)
  // ===========================================================================
  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg, duration) {
    const el = $("toastEl");
    if (!el) return;
    el.textContent = String(msg || "");
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.remove("show");
    }, duration || 2800);
  }

  function nowDateIso() {
    if (window.IPQC_API && typeof window.IPQC_API.todayISO === "function") return window.IPQC_API.todayISO();
    const d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  function nowDateTimeIso() {
    if (window.IPQC_API && typeof window.IPQC_API.dateTimeNowISO === "function") return window.IPQC_API.dateTimeNowISO();
    const d = new Date();
    return nowDateIso() + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }

  function getCurrentProdShift(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const shifted = new Date(d.getTime() - 7 * 60 * 60 * 1000);
    const prodDate = shifted.getFullYear() + "-" + String(shifted.getMonth() + 1).padStart(2, "0") + "-" + String(shifted.getDate()).padStart(2, "0");
    const shift = shifted.getHours() < 12 ? "Day" : "Night";
    return { prodDate: prodDate, shift: shift };
  }

  function cleanJobStr(raw) {
    return String(raw || "").trim().replace(/^job[\s:\-#]*/i, "").trim().replace(/^0+(?=[1-9])/, "");
  }

  function normDefKey(raw) {
    return String(raw || "").trim().toLowerCase().replace(/\s+/g, " ");
  }

  function normPltKey(raw) {
    return String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
  }

  function genDefId(prefix) {
    return (prefix || "d") + "_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
  }

  function ensureTicketDefectIds(ticket) {
    if (!ticket || !Array.isArray(ticket.pallets)) return;
    ticket.pallets.forEach(function (p, pi) {
      if (!p || !Array.isArray(p.defects)) return;
      p.defects.forEach(function (d, di) {
        if (d && !d.id) d.id = "d_" + (ticket.id || "t") + "_" + pi + "_" + di;
      });
    });
  }

  function getActorLabel() {
    if (!state.currentUser) return "[000000] IPQC";
    const id = String(state.currentUser.empId || "").trim();
    const name = String(state.currentUser.empName || state.currentUser.name || "").trim();
    if (id && name) return "[" + id + "] " + name;
    return name || id || "IPQC";
  }

  function getCurrentEmpId() {
    return state.currentUser ? String(state.currentUser.empId || "").trim() : "";
  }

  function isCurrentUserAdmin() {
    if (!state.currentUser) return false;
    if (state.currentUser.isAdmin === true || String(state.currentUser.role || "").toUpperCase() === "ADMIN") return true;
    const empId = getCurrentEmpId().toUpperCase();
    const admins = (state.dropdowns && state.dropdowns.admins) || DEFAULT_DROPDOWNS.admins;
    return admins.some(function (a) { return String(a || "").trim().toUpperCase() === empId; });
  }

  function parseSnTokens(rawText) {
    const out = [];
    String(rawText || "").split(/[\r\n,;]+/).forEach(function (tok) {
      const clean = tok.trim();
      if (clean) out.push(clean);
    });
    return out;
  }

  function analyzeSnList(containerEl) {
    const unique = [];
    const duplicates = [];
    const seen = {};
    const dupSeen = {};
    if (!containerEl) return { unique: unique, duplicates: duplicates };
    const inputs = containerEl.querySelectorAll("input.sn-field");
    inputs.forEach(function (inp) {
      parseSnTokens(inp.value).forEach(function (tok) {
        const k = tok.toUpperCase();
        if (!seen[k]) {
          seen[k] = true;
          unique.push(tok);
        } else if (!dupSeen[k]) {
          dupSeen[k] = true;
          duplicates.push(tok);
        }
      });
    });
    return { unique: unique, duplicates: duplicates };
  }

  function removeVietnameseTones(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D");
  }

  function parsePalletRange(rawInput) {
    const raw = String(rawInput || "").trim();
    if (!raw) return { ok: false, pallets: [], formatted: "", error: "" };
    const parts = raw.split(/[,;]+/).map(function (s) { return s.trim(); }).filter(Boolean);
    const out = [];
    const formattedParts = [];
    const seen = {};

    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i].toUpperCase();
      if (seg.indexOf("-") !== -1) {
        const m = seg.match(/^([A-Z]*)(\d+)([A-Z]*)\s*-\s*([A-Z]*)(\d+)([A-Z]*)$/);
        if (!m) {
          // Cho phép mã Pallet đơn có dấu gạch ngang như NG-01
          const singleClean = seg.replace(/\s+/g, "");
          if (/^[A-Z]+-\d+[A-Z]*$/.test(singleClean)) {
            if (!seen[singleClean]) { seen[singleClean] = true; out.push(singleClean); }
            formattedParts.push(singleClean);
            continue;
          }
          return { ok: false, pallets: [], formatted: "", error: "Dải Pallet không hợp lệ: " + parts[i] + " (VD đúng: 1-3 hoặc 1A-3A)" };
        }
        const p1 = m[1], n1 = parseInt(m[2], 10);
        let s1 = m[3];
        const p2 = m[4], n2 = parseInt(m[5], 10);
        let s2 = m[6];

        if (n1 <= 0 || n2 <= 0) {
          return { ok: false, pallets: [], formatted: "", error: "Số Pallet phải lớn hơn 0: " + parts[i] };
        }
        // Tự động gắn hậu tố "A" nếu người dùng nhập số thuần (VD: 1-3 -> 1A-3A, hoặc 1-3A -> 1A-3A)
        if (!p1 && !p2) {
          if (!s1 && !s2) { s1 = "A"; s2 = "A"; }
          else if (!s1 && s2) { s1 = s2; }
          else if (s1 && !s2) { s2 = s1; }
        }
        if (p1 !== p2 || s1 !== s2) {
          return { ok: false, pallets: [], formatted: "", error: "Ký tự đầu/cuối dải Pallet không khớp: " + parts[i] };
        }
        if (n2 < n1) {
          return { ok: false, pallets: [], formatted: "", error: "Số cuối nhỏ hơn số đầu trong dải: " + parts[i] };
        }
        if (n2 - n1 > 200) {
          return { ok: false, pallets: [], formatted: "", error: "Dải Pallet quá lớn (> 200 pallet): " + parts[i] };
        }
        for (let n = n1; n <= n2; n++) {
          const code = p1 + String(n) + s1;
          if (!seen[code]) { seen[code] = true; out.push(code); }
        }
        formattedParts.push((p1 + String(n1) + s1) + "-" + (p2 + String(n2) + s2));
      } else {
        let clean = seg.replace(/\s+/g, "");
        if (!/^[A-Z0-9._/-]+$/.test(clean)) {
          return { ok: false, pallets: [], formatted: "", error: "Mã Pallet chứa ký tự không hợp lệ: " + parts[i] };
        }
        // Tự động gắn "A" khi chỉ nhập số (VD: 1 -> 1A, 05 -> 5A)
        if (/^\d+$/.test(clean)) {
          const num = parseInt(clean, 10);
          if (num <= 0) {
            return { ok: false, pallets: [], formatted: "", error: "Số Pallet phải lớn hơn 0: " + parts[i] };
          }
          clean = String(num) + "A";
        } else {
          const mAlphaNum = clean.match(/^0+([1-9]\d*)([A-Z]+)$/);
          if (mAlphaNum) clean = mAlphaNum[1] + mAlphaNum[2];
        }
        if (!seen[clean]) { seen[clean] = true; out.push(clean); }
        formattedParts.push(clean);
      }
    }
    return { ok: out.length > 0, pallets: out, formatted: formattedParts.join(", "), error: "" };
  }

  function validateSingleJob(rawJob) {
    const val = String(rawJob || "").trim();
    if (!val) return { ok: false, clean: "", display: "", error: "" };
    if (/[,;+&/]|\s+-\s+|\d+\s*-\s*\d+/.test(val)) {
      return { ok: false, clean: "", display: "", error: "⚠️ Chỉ được nhập 1 Job duy nhất (không nhập nhiều Job cùng lúc)." };
    }
    const core = val.replace(/^job[\s:\-#]*/i, "").trim();
    if (!core) {
      return { ok: false, clean: "", display: "", error: "⚠️ Vui lòng nhập số hoặc mã Job sau chữ Job (VD: Job 1, Job PP)." };
    }
    if (/^0+$/.test(core)) {
      return { ok: false, clean: "", display: "", error: "⚠️ Không được nhập Job 0. Vui lòng nhập từ 1 trở lên (VD: Job 1) hoặc mã chữ (VD: Job PP)." };
    }
    if (/^0\d+$/.test(core)) {
      const suggested = core.replace(/^0+/, "");
      return { ok: false, clean: "", display: "", error: "⚠️ Không được nhập số 0 ở đầu (VD: nhập " + suggested + " thay vì " + core + ") để tránh tạo trùng Job." };
    }
    return { ok: true, clean: core, display: "Job " + core, error: "" };
  }

  function nextTicketId() {
    let maxId = 1527;
    (state.tickets || []).forEach(function (t) {
      const n = parseInt(t.id, 10);
      if (!isNaN(n) && n > maxId) maxId = n;
    });
    return String(maxId + 1);
  }

  // Nút X xóa nhanh tự động ở cuối mỗi ô nhập dữ liệu
  function enhanceClearableInput(inp) {
    if (!inp || inp.dataset.clearEnhanced === "1") return;
    if (inp.readOnly || inp.type === "file" || inp.type === "checkbox" || inp.type === "radio" || inp.type === "date" || inp.type === "password") return;
    if (inp.classList.contains("search-input")) return;

    let wrap = inp.closest(".input-wrap-clear");
    let btn = null;

    if (wrap) {
      btn = wrap.querySelector(".clear-input-btn");
    } else {
      wrap = document.createElement("div");
      wrap.className = "input-wrap-clear";
      if (inp.parentNode) {
        inp.parentNode.insertBefore(wrap, inp);
        wrap.appendChild(inp);
      }
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "clear-input-btn";
      btn.setAttribute("aria-label", "Xóa nhanh");
      btn.innerHTML = "&#10005;";
      wrap.appendChild(btn);
    }

    if (!btn) return;
    inp.dataset.clearEnhanced = "1";

    const syncBtn = function () {
      btn.classList.toggle("show", String(inp.value || "").length > 0);
    };

    inp.addEventListener("input", syncBtn);
    inp.addEventListener("change", syncBtn);
    btn.addEventListener("click", function () {
      inp.value = "";
      syncBtn();
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
      inp.focus();
    });
    syncBtn();
  }

  function enhanceAllClearableInputs(root) {
    const scope = root || document;
    scope.querySelectorAll("input.input-ctrl").forEach(enhanceClearableInput);
  }

  function syncClearButtonFor(inp) {
    if (!inp) return;
    const wrap = inp.closest(".input-wrap-clear");
    const btn = wrap ? wrap.querySelector(".clear-input-btn") : null;
    if (btn) btn.classList.toggle("show", String(inp.value || "").length > 0);
  }

  // ===========================================================================
  // 3. QUY TRÌNH TTI: PHÂN LUỒNG SORTING / REWORK NG / SHORTAGE / TÁCH & BÙ
  // ===========================================================================
  function isShortageDefect(ticket, defect) {
    if (!defect) return false;
    if (defect.isNew || defect.isSplit) return false;
    if (defect.isPartialShortage) return true;
    const wf = String(defect.workflowType || "").toUpperCase();
    if (wf === "SHORTAGE") return true;
    if (wf === "QUALITY" || wf === "NG_ONLY") return false;
    const cat = String(defect.issueCategory || defect.category || (ticket && ticket.category) || "").trim().toLowerCase();
    return cat === "shortage material" || cat.indexOf("shortage") !== -1;
  }

  function isNgOnlyDefect(ticket, defect) {
    if (!defect) return false;
    if (defect.isNew || defect.isSplit) return true;
    return String(defect.workflowType || "").toUpperCase() === "NG_ONLY";
  }

  function isNgRecordPending(rec) {
    if (!rec) return false;
    const st = String(rec.status || "PENDING").toUpperCase();
    return st === "PENDING" || st === "NG" || st === "";
  }

  function normalizeNgSnRecords(defect) {
    if (!defect) return [];
    if (Array.isArray(defect.ngSnRecords) && defect.ngSnRecords.length > 0) {
      return defect.ngSnRecords;
    }
    if ((defect.isNew || defect.isSplit || defect.isPartialShortage) && Array.isArray(defect.snList) && defect.snList.length > 0) {
      const okCount = Math.max(0, Number(defect.okQty || 0));
      const recs = defect.snList.map(function (sn, idx) {
        return {
          sn: String(sn || "").trim(),
          status: idx < okCount ? "REWORKED" : "PENDING"
        };
      }).filter(function (r) { return r.sn; });
      defect.ngSnRecords = recs;
      return recs;
    }
    defect.ngSnRecords = Array.isArray(defect.ngSnRecords) ? defect.ngSnRecords : [];
    return defect.ngSnRecords;
  }

  function getDefectMetrics(ticket, defect) {
    const initQty = Math.max(0, Number((defect && defect.initialQty) || 0));
    const okQty = Math.min(initQty, Math.max(0, Number((defect && defect.okQty) || 0)));
    const remQty = Math.max(0, initQty - okQty);

    const isShortage = isShortageDefect(ticket, defect);
    const isNgOnly = isNgOnlyDefect(ticket, defect);
    const recs = normalizeNgSnRecords(defect);
    const openNgRecs = recs.filter(isNgRecordPending);

    let unsortedQty = 0;
    let ngPendingQty = 0;
    const sortOkQty = Math.max(0, Number((defect && defect.sortOkQty) || 0));

    if (isShortage) {
      unsortedQty = 0;
      ngPendingQty = 0;
    } else if (isNgOnly) {
      unsortedQty = 0;
      ngPendingQty = remQty;
    } else {
      const ngByCounter = Math.max(
        0,
        Number(defect.ngFoundQty || 0) -
        Number(defect.ngReworkedQty || 0) -
        Number(defect.ngSplitOutQty || 0) -
        Number(defect.ngReleasedQty || 0)
      );
      ngPendingQty = Math.min(remQty, Math.max(openNgRecs.length, ngByCounter));
      unsortedQty = Math.max(0, remQty - ngPendingQty);
    }

    const logs = Array.isArray(defect.logs) ? defect.logs : [];
    const hasReworkLog = logs.some(function (lg) {
      const m = String((lg && lg.mode) || "");
      return m === "Single" || m === "Bulk" || m === "Sort_OK" || m === "Rework_NG" || m === "Shortage_RW";
    });
    const isPureRelease = remQty === 0 && !hasReworkLog && (
      String(defect.status || "").toLowerCase() === "release" ||
      logs.some(function (lg) { return lg && lg.mode === "Release"; })
    );

    return {
      initQty: initQty,
      okQty: okQty,
      remQty: remQty,
      sortOkQty: sortOkQty,
      unsortedQty: unsortedQty,
      ngPendingQty: ngPendingQty,
      openNgRecs: openNgRecs,
      isShortage: isShortage,
      isNgOnly: isNgOnly,
      isDone: remQty === 0,
      isPureRelease: isPureRelease
    };
  }

  function isPalletDone(ticket, pallet) {
    const defs = (pallet && pallet.defects) || [];
    if (defs.length === 0) return true;
    return defs.every(function (d) { return getDefectMetrics(ticket, d).remQty === 0; });
  }

  function isPalletConsolidatedNg(pallet) {
    if (!pallet) return false;
    return pallet.palletRole === "NG_CONSOLIDATED" || pallet.isSplitNewPallet === true;
  }

  function getPalletActiveNgEntries(ticket, pallet) {
    const out = [];
    if (!pallet || !Array.isArray(pallet.defects)) return out;
    ensureTicketDefectIds(ticket);
    pallet.defects.forEach(function (d, dIdx) {
      const m = getDefectMetrics(ticket, d);
      if (m.ngPendingQty <= 0) return;
      if (m.openNgRecs.length > 0) {
        m.openNgRecs.forEach(function (rec) {
          out.push({
            defIdx: dIdx,
            defId: d.id,
            defectName: d.name || "",
            sn: rec.sn,
            isNew: Boolean(d.isNew),
            partNumber: d.partNumber || ""
          });
        });
      }
    });
    return out;
  }

  function canSplitPallet(ticket, pallet) {
    if (!pallet) return false;
    if (isPalletDone(ticket, pallet)) return false;
    if (isPalletConsolidatedNg(pallet)) return false;
    return getPalletActiveNgEntries(ticket, pallet).length > 0;
  }

  function getPalletAvailableOkCount(ticket, pallet) {
    if (!pallet) return 0;
    // Pallet tách tạo mới (VD: NG-01) chỉ chứa 100% hàng NG -> không thể rút hàng OK
    if (pallet.isSplitNewPallet === true) return 0;
    const totalQty = Math.max(0, Number(pallet.totalQty || 0));
    if (totalQty <= 0) return 0;

    // Đếm tổng số máy NG đang mở trên Pallet (khử trùng SN nếu 1 máy dính nhiều lỗi)
    const ngSnSet = {};
    let maxNgPending = 0;
    (pallet.defects || []).forEach(function (d) {
      const m = getDefectMetrics(ticket, d);
      if (m.ngPendingQty > maxNgPending) maxNgPending = m.ngPendingQty;
      (m.openNgRecs || []).forEach(function (r) {
        if (r && r.sn) ngSnSet[String(r.sn).trim().toUpperCase()] = true;
      });
    });
    const activeNgCount = Math.max(Object.keys(ngSnSet).length, maxNgPending);
    return Math.max(0, totalQty - activeNgCount);
  }

  function deduplicatePalletDefects(pallet) {
    if (!pallet || !Array.isArray(pallet.defects) || pallet.defects.length <= 1) return;
    const map = {};
    const merged = [];
    pallet.defects.forEach(function (d) {
      if (!d || !String(d.name || "").trim()) return;
      const isOpenState = Math.max(0, Number(d.initialQty || 0) - Number(d.okQty || 0)) > 0 ? "OPEN" : "DONE";
      const key = normDefKey(d.name) + "||" + normDefKey(d.partNumber || "") + "||" + (d.isNew ? "1" : "0") + "||" + isOpenState;
      if (!map[key]) {
        map[key] = d;
        merged.push(d);
      } else {
        const tgt = map[key];
        const tInit = Number(tgt.initialQty || 0);
        const dInit = Number(d.initialQty || 0);
        tgt.initialQty = d.isNew ? (tInit + dInit) : Math.max(tInit, dInit);
        tgt.okQty = Math.min(tgt.initialQty, Math.max(Number(tgt.okQty || 0), Number(d.okQty || 0)));
        tgt.sortOkQty = Math.max(Number(tgt.sortOkQty || 0), Number(d.sortOkQty || 0));
        tgt.ngFoundQty = Math.max(Number(tgt.ngFoundQty || 0), Number(d.ngFoundQty || 0));
        tgt.ngReworkedQty = Math.max(Number(tgt.ngReworkedQty || 0), Number(d.ngReworkedQty || 0));
        tgt.ngSplitOutQty = Math.max(Number(tgt.ngSplitOutQty || 0), Number(d.ngSplitOutQty || 0));

        // Gộp SN không trùng
        const snSeen = {};
        const snRecs = [];
        normalizeNgSnRecords(tgt).concat(normalizeNgSnRecords(d)).forEach(function (r) {
          if (!r || !r.sn) return;
          const k = String(r.sn).trim().toUpperCase();
          if (!snSeen[k]) { snSeen[k] = true; snRecs.push(r); }
        });
        if (snRecs.length > 0) {
          tgt.ngSnRecords = snRecs;
          tgt.snList = snRecs.map(function (r) { return r.sn; });
        } else {
          const sSeen = {};
          const sList = [];
          (tgt.snList || []).concat(d.snList || []).forEach(function (s) {
            const clean = String(s || "").trim();
            const k = clean.toUpperCase();
            if (clean && !sSeen[k]) { sSeen[k] = true; sList.push(clean); }
          });
          tgt.snList = sList;
        }

        // Gộp logs không trùng (tránh nhân đôi AdminEdit log y hệt nhau)
        const logSeen = {};
        const logsOut = [];
        (tgt.logs || []).concat(d.logs || []).forEach(function (lg) {
          if (!lg) return;
          const sig = [lg.mode || "", lg.qty || 0, lg.time || "", lg.user || "", lg.note || ""].join("|");
          if (!logSeen[sig]) { logSeen[sig] = true; logsOut.push(lg); }
        });
        tgt.logs = logsOut;
      }
    });
    pallet.defects = merged;
  }

  function getPalletStats(ticket, pallet) {
    const defs = (pallet && pallet.defects) || [];
    let openDefs = 0, doneDefs = 0, maxRem = 0, maxDefInit = 0;
    let pureRelAll = defs.length > 0;
    let allPartialShortage = defs.length > 0;
    defs.forEach(function (d) {
      const m = getDefectMetrics(ticket, d);
      if (m.initQty > maxDefInit) maxDefInit = m.initQty;
      if (!d.isPartialShortage) allPartialShortage = false;
      if (m.remQty > 0) {
        openDefs++;
        if (m.remQty > maxRem) maxRem = m.remQty;
        pureRelAll = false;
      } else {
        doneDefs++;
        if (!m.isPureRelease) pureRelAll = false;
      }
    });
    const done = openDefs === 0;
    const shortfall = Math.max(0, Number((pallet && pallet.shortfallQty) || 0));
    const totalQty = Math.max(0, Number((pallet && pallet.totalQty) || 0));
    const effectiveInitQty = (allPartialShortage && maxDefInit > 0) ? maxDefInit : (totalQty > 0 ? totalQty : maxDefInit);
    return {
      totalDefs: defs.length,
      openDefs: openDefs,
      doneDefs: doneDefs,
      maxRem: maxRem,
      isDone: done,
      isPureRelease: done && pureRelAll,
      shortfallQty: shortfall,
      totalQty: totalQty,
      effectiveInitQty: effectiveInitQty,
      targetFullQty: totalQty + shortfall
    };
  }

  function getTicketSummary(ticket) {
    const plts = (ticket && ticket.pallets) || [];
    let totalPlts = plts.length, openPlts = 0, donePlts = 0;
    let initQty = 0, remQty = 0, shortfallTotal = 0;
    let hasNewDef = false;
    const openPltNames = [], allPltNames = [];

    plts.forEach(function (p) {
      const ps = getPalletStats(ticket, p);
      allPltNames.push(p.palletNo);
      initQty += ps.effectiveInitQty;
      shortfallTotal += ps.shortfallQty;
      if (ps.isDone) {
        donePlts++;
      } else {
        openPlts++;
        remQty += ps.maxRem;
        openPltNames.push(p.palletNo);
      }
      (p.defects || []).forEach(function (d) {
        if (d.isNew) hasNewDef = true;
      });
    });

    const isDone = totalPlts > 0 && openPlts === 0;
    const okQty = Math.max(0, initQty - remQty);
    const pct = initQty > 0 ? Math.round((okQty / initQty) * 100) : (isDone ? 100 : 0);

    return {
      totalPlts: totalPlts,
      openPlts: openPlts,
      donePlts: donePlts,
      initQty: initQty,
      remQty: remQty,
      okQty: okQty,
      pct: pct,
      isDone: isDone,
      shortfallTotal: shortfallTotal,
      hasNewDef: hasNewDef,
      openPltNames: openPltNames,
      allPltNames: allPltNames
    };
  }

  // ===========================================================================
  // 4. LỚP LƯU TRỮ & KẾT NỐI NATIVE QUA IPQC_API (api.js + Mã.gs v9.4)
  // ===========================================================================
  function setTicketsAndPersist(newList) {
    state.tickets = Array.isArray(newList) ? newList : [];
    state.tickets.forEach(ensureTicketDefectIds);
    try {
      const json = JSON.stringify(state.tickets);
      state.lastTicketsSnapshot = json;
      localStorage.setItem(STORAGE_DATA_KEY, json);
    } catch (e) {
      console.error("Save local cache error:", e);
    }
  }

  function persistLocalCache() {
    try {
      const json = JSON.stringify(state.tickets);
      state.lastTicketsSnapshot = json;
      localStorage.setItem(STORAGE_DATA_KEY, json);
    } catch (e) {}
  }

  function loadTicketsLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_DATA_KEY);
      const arr = JSON.parse(raw || "[]");
      if (Array.isArray(arr)) {
        state.tickets = arr;
        state.tickets.forEach(ensureTicketDefectIds);
        state.lastTicketsSnapshot = raw || "";
      }
    } catch (e) {
      state.tickets = [];
    }
  }

  function saveMetaLocal() {
    try {
      localStorage.setItem(STORAGE_META_KEY, JSON.stringify({
        masterModels: state.masterModels,
        dropdowns: state.dropdowns,
        usersDirectory: state.usersDirectory
      }));
    } catch (e) {}
  }

  function loadMetaLocal() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_META_KEY) || "null");
      if (saved) {
        if (Array.isArray(saved.masterModels) && saved.masterModels.length > 0) state.masterModels = saved.masterModels;
        if (saved.dropdowns) state.dropdowns = Object.assign({}, DEFAULT_DROPDOWNS, saved.dropdowns);
        if (saved.usersDirectory && typeof saved.usersDirectory === "object") state.usersDirectory = saved.usersDirectory;
      }
    } catch (e) {}
  }

  function applyMasterModels(rawModels) {
    if (!rawModels) return;
    let arr = [];
    if (Array.isArray(rawModels)) {
      arr = rawModels.map(function (m) {
        if (Array.isArray(m)) return { model: String(m[0] || "").trim(), product: String(m[1] || "").trim(), bu: String(m[2] || "").trim() };
        return { model: String(m.model || "").trim(), product: String(m.product || "").trim(), bu: String(m.bu || "").trim() };
      }).filter(function (m) { return m.model; });
    } else if (typeof rawModels === "object") {
      arr = Object.keys(rawModels).map(function (code) {
        const info = rawModels[code] || {};
        return { model: String(code || "").trim(), product: String(info.product || "").trim(), bu: String(info.bu || "FC").trim() };
      }).filter(function (m) { return m.model; });
    }
    if (arr.length > 0) {
      state.masterModels = arr;
      saveMetaLocal();
    }
  }

  function applyMasterConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    state.dropdowns = {
      lines: (cfg.lines && cfg.lines.length) ? cfg.lines : DEFAULT_DROPDOWNS.lines,
      sups: (cfg.supervisors && cfg.supervisors.length) ? cfg.supervisors : ((cfg.sups && cfg.sups.length) ? cfg.sups : DEFAULT_DROPDOWNS.sups),
      categories: (cfg.categories && cfg.categories.length) ? cfg.categories : DEFAULT_DROPDOWNS.categories,
      pics: (cfg.pics && cfg.pics.length) ? cfg.pics : DEFAULT_DROPDOWNS.pics,
      actions: (cfg.actions && cfg.actions.length) ? cfg.actions : DEFAULT_DROPDOWNS.actions,
      admins: (cfg.admins && cfg.admins.length) ? cfg.admins : DEFAULT_DROPDOWNS.admins
    };
    if (cfg.usersDirectory && typeof cfg.usersDirectory === "object") {
      state.usersDirectory = cfg.usersDirectory;
    }
    saveMetaLocal();
    populateAllFormDropdowns();
    if (state.currentUser) {
      applyUserHeaderUI();
      renderAll();
    }
    if ($("loginEmpId") && $("loginEmpId").value) {
      lookupEmployeeById($("loginEmpId").value);
    }
  }

  function setSyncVisualState(syncing, labelText) {
    const btnQuick = $("btnQuickPullDb");
    const chip = $("autoSyncChip");
    const chipTxt = $("autoSyncChipText");
    if (btnQuick) btnQuick.classList.toggle("syncing", !!syncing);
    if (chip) chip.classList.toggle("syncing", !!syncing);
    if (chipTxt) chipTxt.textContent = syncing ? "Đang tải..." : (labelText || "Auto");
  }

  function renderPendingSyncBar() {
    const bar = $("pendingSyncBar");
    const txt = $("pendingSyncText");
    if (!bar || !txt || !window.IPQC_API) return;
    const q = window.IPQC_API.getPendingQueue();
    bar.classList.toggle("show", q.length > 0);
    if (q.length > 0) {
      txt.textContent = "Có " + q.length + " thao tác chờ lưu lên Database";
    }
  }

  function refreshDbUiState() {
    if (!window.IPQC_API) return;
    const cfg = window.IPQC_API.getBridgeConfig();
    if ($("bridgeUrlInput") && document.activeElement !== $("bridgeUrlInput")) {
      $("bridgeUrlInput").value = cfg.url || "";
    }
    if ($("bridgeApiKeyInput") && document.activeElement !== $("bridgeApiKeyInput")) {
      $("bridgeApiKeyInput").value = cfg.apiKey || "IPQC2026";
    }
    if ($("openSheetLink")) {
      if (cfg.sheetUrl) {
        $("openSheetLink").href = cfg.sheetUrl;
        $("openSheetLink").style.display = "inline-block";
      } else {
        $("openSheetLink").style.display = "none";
      }
    }
    if ($("bridgeStatusText") && cfg.lastSync) {
      $("bridgeStatusText").textContent = "Đồng bộ gần nhất: " + cfg.lastSync + (cfg.autoBackupEnabled ? " • Auto-Backup ĐANG BẬT" : "");
    }
  }

  function canRunBackgroundAutoSync() {
    if (!state.currentUser || state.isBusySaving) return false;
    // Không tự refresh khi người dùng đang mở modal nhập liệu
    const blockingModals = ["sortingModal", "reworkModal", "releaseModal", "splitPalletModal", "compensateOkModal", "adminEditTicketModal", "adminEditPalletModal", "adminBulkDefectModal"];
    for (let i = 0; i < blockingModals.length; i++) {
      const el = $(blockingModals[i]);
      if (el && el.classList.contains("open")) return false;
    }
    return true;
  }

  function configureApiHooks() {
    if (!window.IPQC_API || typeof window.IPQC_API.configure !== "function") return;
    window.IPQC_API.configure({
      getTickets: function () { return state.tickets; },
      setTickets: setTicketsAndPersist,
      getLastTicketsSnapshot: function () { return state.lastTicketsSnapshot; },
      persistLocalCache: persistLocalCache,
      getCurrentUser: function () { return state.currentUser; },
      formatUserTag: getActorLabel,
      isBusySaving: function () { return state.isBusySaving; },
      getModelCount: function () { return state.masterModels.length; },
      applyMasterModels: applyMasterModels,
      applyMasterConfig: applyMasterConfig,
      renderAll: renderAll,
      refreshDbUiState: refreshDbUiState,
      renderPendingQueueBar: renderPendingSyncBar,
      setSyncVisualState: setSyncVisualState,
      showToast: showToast,
      canRunBackgroundAutoSync: canRunBackgroundAutoSync
    });
  }

  // Render danh sách ảnh upload song song của IPQC_API
  function renderUploadList(listEl, photoArr, onValidate) {
    if (!listEl) return;
    if (!photoArr || photoArr.length === 0) {
      listEl.innerHTML = "";
      return;
    }
    listEl.innerHTML = photoArr.map(function (p, idx) {
      const isDone = p.status === "DONE" || p.status === "UPLOADED";
      const isErr = p.status === "ERROR";
      const cls = isDone ? " done" : (isErr ? " error" : "");
      const pctText = isDone ? "100%" : (isErr ? (p.errorMsg || "Lỗi") : ((p.progress || 0) + "%"));
      return (
        '<div class="upload-item-card' + cls + '">' +
          '<div class="up-top-row">' +
            '<span class="up-name" title="' + escapeHtml(p.originalName || p.name) + '">' + escapeHtml(p.originalName || p.name) + '</span>' +
            '<div class="up-right-ctrls">' +
              '<span class="up-pct">' + escapeHtml(pctText) + '</span>' +
              (isErr ? '<button type="button" class="up-retry-btn" data-up-retry="' + idx + '">Thử lại</button>' : '') +
              '<button type="button" class="file-pill-rm" data-up-rm="' + idx + '" aria-label="Xóa ảnh">&#10005;</button>' +
            '</div>' +
          '</div>' +
          '<div class="up-bar-track"><div class="up-bar-fill" style="width:' + (isDone ? 100 : (p.progress || 0)) + '%;"></div></div>' +
        '</div>'
      );
    }).join("");

    listEl.querySelectorAll("[data-up-rm]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        const idx = parseInt(btn.dataset.upRm, 10);
        if (!isNaN(idx) && photoArr[idx]) {
          const item = photoArr[idx];
          item.cancelled = true;
          if (window.IPQC_API) window.IPQC_API.abortUploadItem(item, true);
          photoArr.splice(idx, 1);
          renderUploadList(listEl, photoArr, onValidate);
          if (typeof onValidate === "function") onValidate();
        }
      });
    });

    listEl.querySelectorAll("[data-up-retry]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        const idx = parseInt(btn.dataset.upRetry, 10);
        const item = photoArr[idx];
        if (item && window.IPQC_API) {
          window.IPQC_API.startInstantFileUpload(item, function () { renderUploadList(listEl, photoArr, onValidate); }, onValidate);
        }
      });
    });
  }

  function handlePhotoFilesSelected(fileList, listEl, photoArr, groupFolder, kind, onValidate) {
    if (!fileList || fileList.length === 0) return;
    const renderFn = function () { renderUploadList(listEl, photoArr, onValidate); };
    const valFn = typeof onValidate === "function" ? onValidate : function () {};
    if (window.IPQC_API && typeof window.IPQC_API.handleInstantFileSelection === "function") {
      window.IPQC_API.handleInstantFileSelection(fileList, photoArr, kind, groupFolder, kind, {}, renderFn, valFn);
    }
  }

  function arePhotosReady(photoArr) {
    if (!photoArr || photoArr.length === 0) return false;
    if (window.IPQC_API && typeof window.IPQC_API.areAllUploadsComplete === "function") {
      return window.IPQC_API.areAllUploadsComplete(photoArr);
    }
    return photoArr.every(function (p) { return p.status === "DONE" || p.status === "UPLOADED"; });
  }

  // ===========================================================================
  // 5. ĐĂNG NHẬP RIÊNG TỪNG IPQC (AUTH_LOGIN) & PHÂN QUYỀN ADMIN
  // ===========================================================================
  function loadSavedUser() {
    try {
      const u = JSON.parse(localStorage.getItem(STORAGE_USER_KEY) || "null");
      if (u && u.empId) state.currentUser = u;
    } catch (e) {
      state.currentUser = null;
    }
  }

  function applyUserHeaderUI() {
    const lbl = $("headerUserLabel");
    const badge = $("adminRoleBadge");
    const nav = $("bottomNav");
    const btnAdmEdit = $("btnAdminEditTicket");
    const isAdmin = isCurrentUserAdmin();

    if (lbl) lbl.textContent = state.currentUser ? getActorLabel() : "Chưa đăng nhập";
    if (badge) badge.classList.toggle("show", isAdmin);
    if (nav) nav.classList.toggle("has-admin", isAdmin);
    if (btnAdmEdit) btnAdmEdit.classList.toggle("show", isAdmin);
    if ($("btnDetailAdminRenameDef")) $("btnDetailAdminRenameDef").classList.toggle("show", isAdmin);

    if (!state.currentUser) {
      openLoginModal();
    } else if ($("loginModal")) {
      $("loginModal").classList.remove("open");
    }
  }

  function openLoginModal() {
    const modal = $("loginModal");
    if (!modal) return;
    if ($("loginErrMsg")) { $("loginErrMsg").textContent = ""; $("loginErrMsg").classList.remove("show"); }
    if ($("loginPassword")) $("loginPassword").value = "";
    modal.classList.add("open");
    if ($("loginEmpId")) $("loginEmpId").focus();
  }

  function lookupEmployeeById(rawId) {
    const id = String(rawId || "").trim().toUpperCase();
    const nameInp = $("loginEmpName");
    const stEl = $("loginEmpStatus");
    if (!nameInp || !stEl) return null;

    if (!id) {
      nameInp.value = "";
      nameInp.classList.remove("valid", "invalid");
      stEl.textContent = "";
      stEl.className = "login-emp-status";
      return null;
    }

    const dir = state.usersDirectory || {};
    const found = dir[id] || null;
    const hasDir = Object.keys(dir).length > 0;

    if (found) {
      nameInp.value = found.name || found.empName || id;
      if (found.active === false) {
        nameInp.classList.add("invalid");
        nameInp.classList.remove("valid");
        stEl.textContent = "Tài khoản này đang bị tạm khóa (LOCK)";
        stEl.className = "login-emp-status err";
      } else {
        nameInp.classList.add("valid");
        nameInp.classList.remove("invalid");
        stEl.textContent = found.isAdmin ? "Tài khoản Quản trị (ADMIN)" : "Đã khớp tài khoản Master_Users";
        stEl.className = "login-emp-status ok";
      }
      return found;
    }

    if (hasDir) {
      nameInp.value = "";
      nameInp.classList.add("invalid");
      nameInp.classList.remove("valid");
      stEl.textContent = "Không tìm thấy MSNV trong Master_Users";
      stEl.className = "login-emp-status err";
    } else {
      nameInp.value = "";
      nameInp.classList.remove("valid", "invalid");
      stEl.textContent = "Sẽ xác thực trực tiếp trên máy chủ";
      stEl.className = "login-emp-status";
    }
    return null;
  }

  async function handleLoginSubmit() {
    const empId = String(($("loginEmpId") && $("loginEmpId").value) || "").trim();
    const pass = String(($("loginPassword") && $("loginPassword").value) || "").trim();
    const errEl = $("loginErrMsg");
    const btn = $("btnLoginSubmit");

    const showErr = function (msg) {
      if (errEl) { errEl.textContent = msg; errEl.classList.add("show"); }
    };

    if (!empId) return showErr("Vui lòng nhập MSNV.");
    if (!pass) return showErr("Vui lòng nhập Mật khẩu.");
    if (errEl) errEl.classList.remove("show");

    if (btn) { btn.disabled = true; btn.textContent = "Đang xác thực..."; }

    try {
      if (!window.IPQC_API) {
        showErr("Không nạp được tệp api.js.");
        return;
      }
      const res = await window.IPQC_API.postBridge({
        action: "AUTH_LOGIN",
        empId: empId,
        password: pass
      });

      if (res && res.ok && res.user) {
        state.currentUser = {
          empId: String(res.user.empId || empId).trim(),
          empName: String(res.user.empName || res.user.name || empId).trim(),
          name: String(res.user.empName || res.user.name || empId).trim(),
          role: res.user.role || (res.user.isAdmin ? "ADMIN" : "USER"),
          isAdmin: Boolean(res.user.isAdmin || String(res.user.role || "").toUpperCase() === "ADMIN")
        };
        localStorage.setItem(STORAGE_USER_KEY, JSON.stringify(state.currentUser));
        if (res.masterModels) applyMasterModels(res.masterModels);
        if (res.masterConfig) applyMasterConfig(res.masterConfig);
        window.IPQC_API.saveBridgeConfig({
          sheetUrl: res.sheetUrl || window.IPQC_API.getBridgeConfig().sheetUrl,
          autoBackupEnabled: res.autoBackupEnabled
        });
        applyUserHeaderUI();
        showToast("Xin chào " + state.currentUser.empName + "!");
        window.IPQC_API.pullDatabaseFromSheets(true);
        return;
      }

      showErr((res && res.error) || "Sai MSNV hoặc Mật khẩu.");
    } catch (err) {
      showErr((err && err.message) ? err.message : "Lỗi kết nối máy chủ khi đăng nhập.");
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "Đăng nhập"; }
    }
  }

  function handleLogout() {
    state.currentUser = null;
    localStorage.removeItem(STORAGE_USER_KEY);
    applyUserHeaderUI();
    showToast("Đã đăng xuất.");
  }

  // ===========================================================================
  // 6. ĐIỀU HƯỚNG TAB & RENDER MÀN HÌNH CHÍNH (TAB 1: REWORK)
  // ===========================================================================
  function switchTab(tabId) {
    document.querySelectorAll(".view-panel").forEach(function (panel) {
      panel.classList.toggle("active", panel.id === tabId);
    });
    document.querySelectorAll("#bottomNav .nav-btn").forEach(function (btn) {
      btn.classList.toggle("active", btn.dataset.tab === tabId);
    });
    const isDash = tabId === "viewDashboard";
    if ($("appShell")) $("appShell").classList.toggle("dashboard-wide", isDash);
    if ($("bottomNav")) $("bottomNav").classList.toggle("dashboard-wide", isDash);
    if (tabId === "viewData") refreshDbUiState();
  }

  function populateSelectOptions(selEl, arr, currentVal, placeholderText) {
    if (!selEl) return;
    const list = Array.isArray(arr) ? arr : [];
    const placeholderHtml = placeholderText
      ? '<option value="">' + escapeHtml(placeholderText) + '</option>'
      : '';
    selEl.innerHTML = placeholderHtml + list.map(function (v) {
      return '<option value="' + escapeHtml(v) + '">' + escapeHtml(v) + '</option>';
    }).join("");
    if (currentVal && list.indexOf(currentVal) !== -1) {
      selEl.value = currentVal;
    } else if (placeholderText) {
      selEl.value = "";
    }
  }

  function ensureSelectHasValue(selEl, val) {
    if (!selEl) return;
    const v = String(val || "").trim();
    if (!v) return;
    const hasOpt = Array.from(selEl.options).some(function (o) { return o.value === v; });
    if (!hasOpt) {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = v;
      selEl.appendChild(opt);
    }
    selEl.value = v;
  }

  function populateAllFormDropdowns() {
    const dd = state.dropdowns || DEFAULT_DROPDOWNS;
    const curShift = $("fShift") && $("fShift").dataset.userInit === "1" ? $("fShift").value : "";
    populateSelectOptions($("fLine"), dd.lines, $("fLine") && $("fLine").value, "-- Chọn Line --");
    populateSelectOptions($("fShift"), ["Day", "Night"], curShift, "-- Chọn Ca --");
    if ($("fShift")) $("fShift").dataset.userInit = "1";
    populateSelectOptions($("fSup"), dd.sups, $("fSup") && $("fSup").value, "-- Chọn Supervisor --");
    populateSelectOptions($("fCategory"), dd.categories, $("fCategory") && $("fCategory").value, "-- Chọn Category --");
    populateSelectOptions($("fPic"), dd.pics, $("fPic") && $("fPic").value, "-- Chọn PIC --");
    populateSelectOptions($("fAction"), dd.actions, $("fAction") && $("fAction").value, "-- Chọn Action --");

    populateSelectOptions($("admEdLine"), dd.lines);
    populateSelectOptions($("admEdSup"), dd.sups);
    populateSelectOptions($("admEdCategory"), dd.categories);
    populateSelectOptions($("admEdPic"), dd.pics);
    populateSelectOptions($("admEdAction"), dd.actions);
  }

  function ticketMatchesSearch(ticket, query) {
    const tokens = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    const jobClean = cleanJobStr(ticket.job);
    const parts = [
      ticket.id, ticket.model, ticket.product, ticket.bu, ticket.line,
      ticket.shift, ticket.sup, ticket.category, ticket.pic, ticket.action,
      jobClean, "job" + jobClean, "job " + jobClean
    ];
    (ticket.pallets || []).forEach(function (p) {
      parts.push(p.palletNo, "pallet " + p.palletNo);
      (p.defects || []).forEach(function (d) {
        parts.push(d.name, d.partNumber);
        if (Array.isArray(d.snList)) parts.push(d.snList.join(" "));
        if (Array.isArray(d.ngSnRecords)) parts.push(d.ngSnRecords.map(function (r) { return r.sn; }).join(" "));
      });
    });
    const haystack = parts.filter(Boolean).join(" ").toLowerCase();
    return tokens.every(function (tok) { return haystack.indexOf(tok) !== -1; });
  }

  function getFilteredTickets() {
    const q = state.searchQuery;
    return (state.tickets || []).filter(function (t) {
      const sum = getTicketSummary(t);
      if (state.activeFilter === "OPEN" && sum.isDone) return false;
      if (state.activeFilter === "DONE" && !sum.isDone) return false;
      if (state.activeFilter === "NEWDEF" && !sum.hasNewDef) return false;
      return ticketMatchesSearch(t, q);
    });
  }

  function renderMasterOverview() {
    const box = $("masterOverviewBox");
    const tbody = $("masterTableBody");
    const countLbl = $("masterCountLabel");
    if (!box || !tbody) return;

    const showOverview = state.activeFilter === "OPEN" && !String(state.searchQuery || "").trim();
    box.style.display = showOverview ? "block" : "none";
    if (!showOverview) return;

    const openTickets = (state.tickets || []).filter(function (t) { return !getTicketSummary(t).isDone; });
    const modelSet = {};
    openTickets.forEach(function (t) { if (t.model) modelSet[t.model] = true; });
    if (countLbl) countLbl.textContent = Object.keys(modelSet).length + " MODEL • " + openTickets.length + " HỒ SƠ";

    if (openTickets.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:22px;color:#64748b;font-weight:600;">Không có hồ sơ đang Onhold / Rework.</td></tr>';
      return;
    }

    tbody.innerHTML = openTickets.map(function (t) {
      const sum = getTicketSummary(t);
      return (
        '<tr data-open-ticket="' + escapeHtml(t.id) + '" style="cursor:pointer;">' +
          '<td class="col-model"><span class="tbl-model-txt">' + escapeHtml(t.model) + '</span></td>' +
          '<td class="col-job"><span class="job-pill-sm">' + escapeHtml(cleanJobStr(t.job) || "-") + '</span></td>' +
          '<td class="col-plt"><span class="tbl-plt-txt">' + escapeHtml(sum.openPltNames.join(", ") || "Xong") + '</span></td>' +
          '<td class="col-onhold"><span class="tbl-qty-txt">' + sum.initQty + '</span></td>' +
          '<td class="col-rem"><span class="' + (sum.remQty > 0 ? "tbl-rem-pos" : "tbl-rem-zero") + '">' + sum.remQty + '</span></td>' +
        '</tr>'
      );
    }).join("");
  }

  function renderTicketList() {
    const listEl = $("ticketList");
    const admBar = $("adminSearchToolsBar");
    const admTxt = $("adminSearchToolsText");
    if (!listEl) return;

    const hasSearch = String(state.searchQuery || "").trim().length > 0;
    const showCards = hasSearch || state.activeFilter !== "OPEN";
    listEl.style.display = showCards ? "flex" : "none";

    const filtered = getFilteredTickets();

    if (admBar && admTxt) {
      const showAdmBar = isCurrentUserAdmin() && showCards && filtered.length > 0;
      admBar.classList.toggle("show", showAdmBar);
      if (showAdmBar) admTxt.textContent = "Admin: " + filtered.length + " hồ sơ đang hiển thị";
    }

    if (!showCards) return;

    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="empty-state">Không tìm thấy hồ sơ nào phù hợp.</div>';
      return;
    }

    const isAdm = isCurrentUserAdmin();

    listEl.innerHTML = filtered.map(function (t) {
      const sum = getTicketSummary(t);
      const badgeCls = sum.isDone ? "badge-done" : (sum.okQty > 0 ? "badge-rw" : "badge-onhold");
      const badgeTxt = sum.isDone ? "DONE" : (sum.okQty > 0 ? "REWORK" : "ONHOLD");
      const progColor = sum.isDone ? "#16a34a" : (sum.pct >= 50 ? "#0284c7" : "#d97706");

      const defMap = {};
      const defLines = [];
      (t.pallets || []).forEach(function (p) {
        (p.defects || []).forEach(function (d) {
          const dk = normDefKey(d.name);
          if (!dk) return;
          const m = getDefectMetrics(t, d);
          if (!defMap[dk]) {
            defMap[dk] = { name: d.name, isNew: !!d.isNew, partNumber: d.partNumber || "", hasOpen: m.remQty > 0 };
            defLines.push(defMap[dk]);
          } else {
            if (m.remQty > 0) defMap[dk].hasOpen = true;
            if (d.isNew) defMap[dk].isNew = true;
          }
        });
      });

      const issuesHtml = defLines.slice(0, 4).map(function (item) {
        return (
          '<div class="issue-line">' +
            '<span class="status-dot ' + (item.hasOpen ? "dot-red" : "dot-green") + '"></span>' +
            '<span>' + escapeHtml(item.name) + '</span>' +
            (item.isNew ? '<span class="new-tag">PHÁT SINH</span>' : '') +
            (item.partNumber ? '<span class="part-tag">' + escapeHtml(item.partNumber) + '</span>' : '') +
          '</div>'
        );
      }).join("") + (defLines.length > 4 ? '<div style="font-size:11.5px;color:var(--text-sub);font-weight:600;">+ ' + (defLines.length - 4) + ' lỗi khác</div>' : '');

      const footerLeft = sum.isDone
        ? ('<span class="rem-green">Hoàn tất ' + sum.totalPlts + ' pallet</span>' + (sum.shortfallTotal > 0 ? ' <span class="shortage-tag">Chờ bù ' + sum.shortfallTotal + ' pcs</span>' : ''))
        : ('<span class="rem-red">Còn (' + sum.openPlts + ' plt): ' + escapeHtml(sum.openPltNames.join(", ")) + '</span>' + (sum.shortfallTotal > 0 ? ' <span class="shortage-tag">Chờ bù ' + sum.shortfallTotal + '</span>' : ''));

      return (
        '<div class="ticket-card" data-open-ticket="' + escapeHtml(t.id) + '">' +
          '<div class="tc-top">' +
            '<div class="tc-title">' +
              '<span class="tc-model">' + escapeHtml(t.model) + '</span>' +
              '<span class="job-badge">Job ' + escapeHtml(cleanJobStr(t.job) || "-") + '</span>' +
              '<span class="tc-prod">' + escapeHtml(t.product || "") + (t.bu ? " • " + escapeHtml(t.bu) : "") + '</span>' +
            '</div>' +
            '<div class="tc-top-right">' +
              (isAdm ? '<button type="button" class="tc-admin-edit-btn" data-adm-quick-edit="' + escapeHtml(t.id) + '">&#9998; Sửa</button>' : '') +
              '<span class="badge ' + badgeCls + '">' + badgeTxt + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="tc-meta">' +
            '<span>' + escapeHtml(t.line || "-") + '</span> &bull; ' +
            '<span>' + escapeHtml(t.shift || "Day") + '</span> &bull; ' +
            '<span>' + escapeHtml(t.sup || "-") + '</span> &bull; ' +
            '<span>' + escapeHtml(String(t.onholdDate || "").slice(0, 10)) + '</span>' +
            (t.category ? ' &bull; <span>' + escapeHtml(t.category) + '</span>' : '') +
          '</div>' +
          '<div class="tc-issues">' + issuesHtml + '</div>' +
          '<div class="tc-divider"></div>' +
          '<div class="tc-footer">' +
            '<div class="tc-rem-wrap">' + footerLeft + '</div>' +
            '<div class="qty-meta">' + sum.okQty + '/' + sum.initQty + ' pcs &rsaquo;</div>' +
          '</div>' +
          '<div class="progress-track"><div class="progress-fill" style="width:' + sum.pct + '%;background:' + progColor + ';"></div></div>' +
        '</div>'
      );
    }).join("");
  }

  function renderAll() {
    renderPendingSyncBar();
    renderMasterOverview();
    renderTicketList();
    if ($("ticketDetailModal") && $("ticketDetailModal").classList.contains("open") && state.activeTicketId) {
      renderTicketDetailModal();
    }
  }

  // ===========================================================================
  // 7. TAB 2: TẠO MỚI ONHOLD (MODEL, JOB, PALLET, THIẾU LẺ, GỘP & TRÙNG)
  // ===========================================================================
  function findMasterModel(code) {
    const clean = String(code || "").trim().toUpperCase();
    if (!clean) return null;
    return (state.masterModels || []).find(function (m) {
      return String(m.model || "").trim().toUpperCase() === clean;
    }) || null;
  }

  function updateCreateModelUI() {
    const inp = $("fModel");
    const fb = $("modelFeedback");
    const hint = $("openJobsHint");
    if (!inp || !fb) return;

    const val = String(inp.value || "").trim();
    if (!val) {
      inp.classList.remove("valid", "invalid");
      fb.textContent = "";
      fb.className = "model-feedback";
      if (hint) { hint.innerHTML = ""; hint.classList.remove("show"); }
      validateCreateForm();
      return;
    }

    const found = findMasterModel(val);
    if (found) {
      inp.classList.add("valid");
      inp.classList.remove("invalid");
      fb.textContent = "✓ " + found.product + (found.bu ? (" • BU: " + found.bu) : "");
      fb.className = "model-feedback ok";

      if (hint) {
        const openJobs = [];
        const seenJ = {};
        (state.tickets || []).forEach(function (t) {
          if (String(t.model || "").trim().toUpperCase() !== found.model.toUpperCase()) return;
          if (getTicketSummary(t).isDone) return;
          const jc = cleanJobStr(t.job);
          if (jc && !seenJ[jc]) { seenJ[jc] = true; openJobs.push(jc); }
        });
        if (openJobs.length > 0) {
          hint.innerHTML = '<span>Job đang mở:</span>' + openJobs.map(function (j) {
            return '<button type="button" class="job-suggest-chip" data-suggest-job="' + escapeHtml(j) + '">Job ' + escapeHtml(j) + '</button>';
          }).join("");
          hint.classList.add("show");
        } else {
          hint.innerHTML = "";
          hint.classList.remove("show");
        }
      }
    } else {
      inp.classList.add("invalid");
      inp.classList.remove("valid");
      fb.textContent = "✗ Không có mã Model này trong Master_Models";
      fb.className = "model-feedback err";
      if (hint) { hint.innerHTML = ""; hint.classList.remove("show"); }
    }
    validateCreateForm();
  }

  function distributeQtyToList(totalToDistribute, count, fullPltQty) {
    const res = [];
    if (count <= 0) return res;
    if (!isNaN(totalToDistribute) && totalToDistribute > 0) {
      if (!isNaN(fullPltQty) && fullPltQty > 0 && count > 1) {
        let rem = totalToDistribute;
        for (let i = 0; i < count; i++) {
          if (i < count - 1) {
            const q = Math.min(fullPltQty, Math.max(1, rem - (count - 1 - i)));
            res.push(q);
            rem -= q;
          } else {
            res.push(Math.max(1, rem));
          }
        }
      } else {
        const base = Math.floor(totalToDistribute / count);
        let extra = totalToDistribute - base * count;
        for (let i = 0; i < count; i++) {
          res.push(base + (extra > 0 ? 1 : 0));
          if (extra > 0) extra--;
        }
      }
    } else {
      for (let i = 0; i < count; i++) res.push("");
    }
    return res;
  }

  function renderCreatePalletChipsDom(pallets) {
    const wrap = $("palletChipsWrap");
    if (!wrap) return;

    wrap.innerHTML = pallets.map(function (pNo) {
      const entry = state.createPalletQtyMap[pNo];
      const val = (entry && entry.qty !== "" && entry.qty != null) ? entry.qty : "";
      const isMan = Boolean(entry && entry.manual);
      return (
        '<div class="pallet-chip' + (isMan ? ' manual-qty' : '') + '">' +
          '<span>' + escapeHtml(pNo) + '</span>' +
          '<input type="number" inputmode="numeric" min="1" class="plt-chip-qty" data-plt-no="' + escapeHtml(pNo) + '" value="' + escapeHtml(val) + '" placeholder="SL" />' +
        '</div>'
      );
    }).join("");

    wrap.querySelectorAll(".plt-chip-qty").forEach(function (inp) {
      inp.addEventListener("input", function () {
        handlePalletChipManualInput(inp);
      });
    });
  }

  function handlePalletChipManualInput(inp) {
    const pNo = String(inp.dataset.pltNo || "").trim();
    const raw = String(inp.value || "").trim();
    const q = parseInt(raw, 10);

    if (raw === "") {
      state.createPalletQtyMap[pNo] = { qty: "", manual: false };
    } else if (!isNaN(q) && q > 0) {
      state.createPalletQtyMap[pNo] = { qty: q, manual: true };
    } else {
      state.createPalletQtyMap[pNo] = { qty: raw, manual: true };
    }

    const chipEl = inp.closest(".pallet-chip");
    if (chipEl) chipEl.classList.toggle("manual-qty", Boolean(state.createPalletQtyMap[pNo] && state.createPalletQtyMap[pNo].manual));

    // Tự động cộng tổng SL tất cả các ô Pallet lên ô Tổng SL (pcs)
    const inputs = Array.from(document.querySelectorAll("#palletChipsWrap .plt-chip-qty"));
    let sum = 0;
    inputs.forEach(function (el) {
      const v = parseInt(el.value, 10);
      if (!isNaN(v) && v > 0) sum += v;
    });

    if ($("fTotalQty")) {
      $("fTotalQty").value = sum > 0 ? String(sum) : "";
      state.totalQtyAutoSynced = true;
      syncClearButtonFor($("fTotalQty"));
    }
    checkCreateQtyMismatch();
  }

  function rebuildPalletQtyChips(source) {
    const src = source || "PALLETS";
    const wrap = $("palletChipsWrap");
    const errEl = $("palletRangeError");
    const warnEl = $("qtyMismatchWarn");
    if (!wrap) return;

    const rawRange = String(($("fPallets") && $("fPallets").value) || "").trim();
    const parsed = parsePalletRange(rawRange);

    if (errEl) {
      if (rawRange && !parsed.ok) {
        errEl.textContent = parsed.error || "Dải Pallet không hợp lệ.";
        errEl.classList.add("show");
      } else {
        errEl.textContent = "";
        errEl.classList.remove("show");
      }
    }

    if (!parsed.ok || parsed.pallets.length === 0) {
      wrap.innerHTML = "";
      if (warnEl) warnEl.classList.remove("show");
      validateCreateForm();
      return;
    }

    const pallets = parsed.pallets;
    const totalRaw = String(($("fTotalQty") && $("fTotalQty").value) || "").trim();
    const totalQty = parseInt(totalRaw, 10);
    const hasTotal = !isNaN(totalQty) && totalQty > 0;
    const fullRaw = String(($("fFullPltQty") && $("fFullPltQty").value) || "").trim();
    const fullPltQty = parseInt(fullRaw, 10);
    const hasFull = !isNaN(fullPltQty) && fullPltQty > 0;

    // Bảo toàn giá trị nhập tay ở các Pallet đã tồn tại
    const nextMap = {};
    pallets.forEach(function (pNo) {
      if (state.createPalletQtyMap[pNo]) {
        nextMap[pNo] = Object.assign({}, state.createPalletQtyMap[pNo]);
      } else {
        nextMap[pNo] = { qty: "", manual: false };
      }
    });
    state.createPalletQtyMap = nextMap;

    const getManualStats = function () {
      let manSum = 0;
      const manPlts = [];
      const autoPlts = [];
      pallets.forEach(function (pNo) {
        const e = state.createPalletQtyMap[pNo];
        const v = parseInt(e && e.qty, 10);
        if (e && e.manual && !isNaN(v) && v > 0) {
          manSum += v;
          manPlts.push(pNo);
        } else {
          autoPlts.push(pNo);
        }
      });
      return { manSum: manSum, manPlts: manPlts, autoPlts: autoPlts };
    };

    if (src === "TOTAL_QTY") {
      state.totalQtyAutoSynced = false;
      if (!totalRaw) {
        // Người dùng xóa trắng Tổng SL -> xóa SL các ô để nhập lại từ đầu
        pallets.forEach(function (pNo) {
          state.createPalletQtyMap[pNo] = { qty: "", manual: false };
        });
      } else if (hasTotal) {
        let st = getManualStats();
        // Nếu tất cả đều từng nhập tay hoặc tổng phần nhập tay >= Tổng SL mới -> chia lại toàn bộ
        if (st.autoPlts.length === 0 || st.manSum >= totalQty) {
          pallets.forEach(function (pNo) {
            state.createPalletQtyMap[pNo] = { qty: "", manual: false };
          });
          st = getManualStats();
        }
        const rem = totalQty - st.manSum;
        const dist = distributeQtyToList(rem, st.autoPlts.length, hasFull ? fullPltQty : NaN);
        st.autoPlts.forEach(function (pNo, i) {
          state.createPalletQtyMap[pNo] = { qty: dist[i], manual: false };
        });
      }
    } else if (src === "FULL_PLT_QTY") {
      const st = getManualStats();
      if (st.autoPlts.length > 0) {
        if (hasFull) {
          if (hasTotal && !state.totalQtyAutoSynced && totalQty > st.manSum) {
            const dist = distributeQtyToList(totalQty - st.manSum, st.autoPlts.length, fullPltQty);
            st.autoPlts.forEach(function (pNo, i) {
              state.createPalletQtyMap[pNo] = { qty: dist[i], manual: false };
            });
          } else {
            // Chưa nhập Tổng SL (hoặc Tổng SL đang tự cộng) -> điền đều fullPltQty cho các Pallet chưa nhập tay & tự cộng Tổng SL
            st.autoPlts.forEach(function (pNo) {
              state.createPalletQtyMap[pNo] = { qty: fullPltQty, manual: false };
            });
            const newSum = st.manSum + st.autoPlts.length * fullPltQty;
            if ($("fTotalQty")) {
              $("fTotalQty").value = String(newSum);
              state.totalQtyAutoSynced = true;
              syncClearButtonFor($("fTotalQty"));
            }
          }
        } else if (hasTotal && totalQty > st.manSum) {
          // Xóa SL/Pallet chẵn -> tự chia đều lại phần còn lại
          const dist = distributeQtyToList(totalQty - st.manSum, st.autoPlts.length, NaN);
          st.autoPlts.forEach(function (pNo, i) {
            state.createPalletQtyMap[pNo] = { qty: dist[i], manual: false };
          });
        }
      }
    } else {
      // src === "PALLETS": người dùng thêm/sửa dải Pallet -> GIỮ NGUYÊN mọi ô đã nhập tay
      const st = getManualStats();
      if (st.autoPlts.length > 0) {
        if (hasFull && (!hasTotal || state.totalQtyAutoSynced)) {
          st.autoPlts.forEach(function (pNo) {
            state.createPalletQtyMap[pNo] = { qty: fullPltQty, manual: false };
          });
          const newSum = st.manSum + st.autoPlts.length * fullPltQty;
          if ($("fTotalQty")) {
            $("fTotalQty").value = String(newSum);
            state.totalQtyAutoSynced = true;
            syncClearButtonFor($("fTotalQty"));
          }
        } else if (hasTotal && !state.totalQtyAutoSynced && totalQty > st.manSum) {
          const dist = distributeQtyToList(totalQty - st.manSum, st.autoPlts.length, hasFull ? fullPltQty : NaN);
          st.autoPlts.forEach(function (pNo, i) {
            state.createPalletQtyMap[pNo] = { qty: dist[i], manual: false };
          });
        }
      } else if (state.totalQtyAutoSynced && $("fTotalQty")) {
        $("fTotalQty").value = st.manSum > 0 ? String(st.manSum) : "";
        syncClearButtonFor($("fTotalQty"));
      }
    }

    renderCreatePalletChipsDom(pallets);
    checkCreateQtyMismatch();
  }

  function checkCreateQtyMismatch() {
    const wrap = $("palletChipsWrap");
    const warnEl = $("qtyMismatchWarn");
    const totalQty = parseInt(($("fTotalQty") && $("fTotalQty").value) || "", 10);
    if (!wrap || !warnEl) return;

    const inputs = Array.from(wrap.querySelectorAll(".plt-chip-qty"));
    if (inputs.length === 0) {
      warnEl.classList.remove("show");
      validateCreateForm();
      return;
    }
    let sum = 0;
    let missingAny = false;
    let invalidChip = false;
    inputs.forEach(function (inp) {
      const raw = String(inp.value || "").trim();
      if (!raw) { missingAny = true; return; }
      const v = parseInt(raw, 10);
      if (isNaN(v) || v <= 0) invalidChip = true;
      else sum += v;
    });

    if (invalidChip) {
      warnEl.textContent = "Mỗi Pallet cần nhập SL lớn hơn 0.";
      warnEl.classList.add("show");
    } else if (!missingAny && !isNaN(totalQty) && totalQty > 0 && sum !== totalQty) {
      warnEl.textContent = "Tổng SL trên các Pallet (" + sum + " pcs) chưa khớp Tổng SL (" + totalQty + " pcs).";
      warnEl.classList.add("show");
    } else {
      warnEl.textContent = "";
      warnEl.classList.remove("show");
    }
    validateCreateForm();
  }

  function isCreateCategoryShortage() {
    const cat = String(($("fCategory") && $("fCategory").value) || "").trim().toLowerCase();
    return cat === "shortage material" || cat.indexOf("shortage") !== -1;
  }

  function attachDefectAutocomplete(inpEl, acListEl, minChars, onSelectCb) {
    if (!inpEl || !acListEl) return;
    const minLen = typeof minChars === "number" ? minChars : 3;

    function closeAc() {
      acListEl.classList.remove("open");
    }

    function renderAc() {
      const rawQ = String(inpEl.value || "").trim();
      if (rawQ.length < minLen) {
        closeAc();
        return;
      }
      const qLower = rawQ.toLowerCase();
      const qNoTone = removeVietnameseTones(qLower);
      const allDefs = getAllUniqueDefectNames();

      const starts = [];
      const contains = [];
      allDefs.forEach(function (name) {
        const nLower = name.toLowerCase();
        const nNoTone = removeVietnameseTones(nLower);
        if (nLower.indexOf(qLower) === 0 || nNoTone.indexOf(qNoTone) === 0) {
          starts.push(name);
        } else if (nLower.indexOf(qLower) !== -1 || nNoTone.indexOf(qNoTone) !== -1) {
          contains.push(name);
        }
      });

      const matches = starts.concat(contains).slice(0, 12);
      if (matches.length === 0) {
        closeAc();
        return;
      }

      acListEl.innerHTML = matches.map(function (n) {
        return '<div class="adm-ac-item">' + escapeHtml(n) + '</div>';
      }).join("");

      acListEl.querySelectorAll(".adm-ac-item").forEach(function (el) {
        el.addEventListener("mousedown", function (ev) {
          ev.preventDefault();
          inpEl.value = el.textContent;
          syncClearButtonFor(inpEl);
          closeAc();
          if (typeof onSelectCb === "function") onSelectCb(el.textContent);
        });
      });
      acListEl.classList.add("open");
    }

    inpEl.addEventListener("input", renderAc);
    inpEl.addEventListener("focus", renderAc);
    inpEl.addEventListener("blur", function () { setTimeout(closeAc, 160); });
  }

  function createDefectRowEl(initialData) {
    const d = initialData || {};
    const isShortage = isCreateCategoryShortage();
    const card = document.createElement("div");
    card.className = "defect-pair-card";

    card.innerHTML =
      '<div class="defect-input-row">' +
        '<div class="defect-ac-wrap">' +
          '<input type="text" class="input-ctrl def-name-inp" placeholder="' + (isShortage ? 'VD: Thiếu sạc / Thiếu pin... (gõ >= 3 ký tự để gợi ý)' : 'Nhập tên lỗi / Issue... (gõ >= 3 ký tự để gợi ý)') + '" value="' + escapeHtml(d.name || "") + '" autocomplete="off" />' +
          '<div class="defect-ac-list"></div>' +
        '</div>' +
        '<button type="button" class="icon-rm-btn def-rm-btn" aria-label="Xóa lỗi">&#10005;</button>' +
      '</div>' +
      (isShortage
        ? (
          '<div>' +
            '<label class="pair-sub-label">Part Number <span class="req">*</span></label>' +
            '<input type="text" class="input-ctrl def-part-inp" placeholder="Bắt buộc nhập Part Number (VD: 140457007)" value="' + escapeHtml(d.partNumber || "") + '" autocomplete="off" />' +
          '</div>' +
          '<label class="partial-toggle-row">' +
            '<input type="checkbox" class="def-partial-chk"' + (d.isPartialShortage ? " checked" : "") + ' />' +
            '<span>Thiếu lẻ (chỉ thiếu 1 số máy trên Pallet)</span>' +
          '</label>' +
          '<div class="partial-detail-box' + (d.isPartialShortage ? " open" : "") + '">' +
            '<div>' +
              '<label class="pair-sub-label">SL thiếu lẻ (pcs) <span class="req">*</span></label>' +
              '<input type="number" inputmode="numeric" min="1" class="input-ctrl def-partial-qty" placeholder="VD: 5" value="' + escapeHtml(d.partialQty || "") + '" />' +
            '</div>' +
            '<div>' +
              '<label class="pair-sub-label">SN thiếu lẻ <span class="req">*</span> (VD: 234, 235)</label>' +
              '<input type="text" class="input-ctrl def-partial-sn" placeholder="Bắt buộc nhập đủ SN theo SL thiếu lẻ (VD: 234, 235)" value="' + escapeHtml((d.snList || []).join(", ")) + '" autocomplete="off" />' +
              '<div class="err-box def-partial-sn-err"></div>' +
            '</div>' +
          '</div>'
        )
        : '');

    const nameInp = card.querySelector(".def-name-inp");
    const acListEl = card.querySelector(".defect-ac-list");

    const rmBtn = card.querySelector(".def-rm-btn");
    if (rmBtn) {
      rmBtn.addEventListener("click", function () {
        const list = $("defectInputList");
        if (list && list.children.length > 1) {
          card.remove();
          validateCreateForm();
        } else if (nameInp) {
          nameInp.value = "";
          syncClearButtonFor(nameInp);
          validateCreateForm();
        }
      });
    }

    const partChk = card.querySelector(".def-partial-chk");
    const partBox = card.querySelector(".partial-detail-box");
    if (partChk && partBox) {
      partChk.addEventListener("change", function () {
        partBox.classList.toggle("open", partChk.checked);
        validateCreateForm();
      });
    }

    card.querySelectorAll("input").forEach(function (inp) {
      inp.addEventListener("input", validateCreateForm);
      enhanceClearableInput(inp);
    });

    attachDefectAutocomplete(nameInp, acListEl, 3, validateCreateForm);
    return card;
  }

  function rebuildCreateDefectRows(preserveData) {
    const list = $("defectInputList");
    if (!list) return;
    let items = [];
    if (preserveData) {
      Array.from(list.querySelectorAll(".defect-pair-card")).forEach(function (card) {
        const name = (card.querySelector(".def-name-inp") && card.querySelector(".def-name-inp").value) || "";
        const partNumber = (card.querySelector(".def-part-inp") && card.querySelector(".def-part-inp").value) || "";
        const isPartialShortage = Boolean(card.querySelector(".def-partial-chk") && card.querySelector(".def-partial-chk").checked);
        const partialQty = (card.querySelector(".def-partial-qty") && card.querySelector(".def-partial-qty").value) || "";
        const snRaw = (card.querySelector(".def-partial-sn") && card.querySelector(".def-partial-sn").value) || "";
        items.push({ name: name, partNumber: partNumber, isPartialShortage: isPartialShortage, partialQty: partialQty, snList: parseSnTokens(snRaw) });
      });
    }
    if (items.length === 0) items.push({});
    list.innerHTML = "";
    items.forEach(function (d) { list.appendChild(createDefectRowEl(d)); });
    if ($("defectSectionLabel")) {
      $("defectSectionLabel").innerHTML = isCreateCategoryShortage()
        ? 'Tên linh kiện thiếu &amp; Part Number <span class="req">*</span>'
        : 'Tên lỗi / Issue <span class="req">*</span>';
    }
    validateCreateForm();
  }

  function collectCreateFormData() {
    const modelCode = String(($("fModel") && $("fModel").value) || "").trim();
    const modelObj = findMasterModel(modelCode);
    const jobCheck = validateSingleJob(($("fJob") && $("fJob").value) || "");
    const line = ($("fLine") && $("fLine").value) || "";
    const shift = ($("fShift") && $("fShift").value) || "";
    const sup = ($("fSup") && $("fSup").value) || "";
    const category = ($("fCategory") && $("fCategory").value) || "";
    const pic = ($("fPic") && $("fPic").value) || "";
    const action = ($("fAction") && $("fAction").value) || "";
    const totalQty = parseInt(($("fTotalQty") && $("fTotalQty").value) || "", 10);
    const onholdSystem = Boolean($("chkOnholdSystem") && $("chkOnholdSystem").checked);

    const pallets = [];
    let pltSum = 0;
    let pltValid = true;
    document.querySelectorAll("#palletChipsWrap .plt-chip-qty").forEach(function (inp) {
      const pNo = String(inp.dataset.pltNo || "").trim();
      const q = parseInt(inp.value, 10);
      if (!pNo || isNaN(q) || q <= 0) pltValid = false;
      else { pltSum += q; pallets.push({ palletNo: pNo, totalQty: q }); }
    });

    const defects = [];
    let defValid = true;
    const isShortage = isCreateCategoryShortage();
    const maxPltQty = pallets.reduce(function (m, p) { return Math.max(m, Number(p.totalQty || 0)); }, 0);

    document.querySelectorAll("#defectInputList .defect-pair-card").forEach(function (card) {
      const name = String((card.querySelector(".def-name-inp") && card.querySelector(".def-name-inp").value) || "").trim();
      const partInp = card.querySelector(".def-part-inp");
      const partNumber = String((partInp && partInp.value) || "").trim();
      const isPartial = isShortage && Boolean(card.querySelector(".def-partial-chk") && card.querySelector(".def-partial-chk").checked);
      const qtyInp = card.querySelector(".def-partial-qty");
      const partialQty = parseInt((qtyInp && qtyInp.value) || "", 10);
      const snInp = card.querySelector(".def-partial-sn");
      const snErrEl = card.querySelector(".def-partial-sn-err");
      const rawSnTokens = parseSnTokens((snInp && snInp.value) || "");

      // Phân tích trùng lặp SN thiếu lẻ
      const snUnique = [];
      const snDups = [];
      const snSeen = {};
      const snDupSeen = {};
      rawSnTokens.forEach(function (tok) {
        const k = tok.toUpperCase();
        if (!snSeen[k]) { snSeen[k] = true; snUnique.push(tok); }
        else if (!snDupSeen[k]) { snDupSeen[k] = true; snDups.push(tok); }
      });

      if (partInp) {
        const missingPart = isShortage && name.length > 0 && !partNumber;
        partInp.classList.toggle("invalid", missingPart);
      }

      let partialErrMsg = "";
      if (isPartial) {
        const hasValidPartialQty = !isNaN(partialQty) && partialQty >= 1;
        const multiPltPartial = pallets.length > 1;
        const singlePltQty = pallets.length === 1 ? Number(pallets[0].totalQty || 0) : maxPltQty;
        const overPlt = hasValidPartialQty && singlePltQty > 0 && partialQty > singlePltQty;
        if (qtyInp) qtyInp.classList.toggle("invalid", overPlt);

        if (multiPltPartial) {
          defValid = false;
          partialErrMsg = "⚠️ Chế độ Thiếu lẻ gắn SN cụ thể chỉ áp dụng cho từng Pallet một (hiện đang nhập " + pallets.length + " Pallet). Vui lòng chỉ nhập 1 Pallet.";
        } else if (overPlt) {
          defValid = false;
          partialErrMsg = "❌ SL thiếu lẻ (" + partialQty + " pcs) vượt quá SL Pallet (" + maxPltQty + " pcs).";
        } else if (snDups.length > 0) {
          defValid = false;
          partialErrMsg = "⚠️ Phát hiện SN thiếu lẻ bị trùng: " + snDups.join(", ");
        } else if (!hasValidPartialQty) {
          defValid = false;
          if (snUnique.length > 0) partialErrMsg = "⚠️ Vui lòng nhập SL thiếu lẻ (> 0).";
        } else if (snUnique.length === 0) {
          defValid = false;
          partialErrMsg = "⚠️ Bắt buộc nhập đủ " + partialQty + " SN thiếu lẻ (cách nhau dấu phẩy, VD: 234, 235).";
        } else if (snUnique.length < partialQty) {
          defValid = false;
          partialErrMsg = "⚠️ Đã nhập " + snUnique.length + "/" + partialQty + " SN (còn thiếu " + (partialQty - snUnique.length) + " SN).";
        } else if (snUnique.length > partialQty) {
          defValid = false;
          partialErrMsg = "❌ Đã nhập " + snUnique.length + "/" + partialQty + " SN (dư " + (snUnique.length - partialQty) + " SN so với SL thiếu lẻ).";
        }
        if (snInp) snInp.classList.toggle("invalid", Boolean(partialErrMsg));
      } else {
        if (qtyInp) qtyInp.classList.remove("invalid");
        if (snInp) snInp.classList.remove("invalid");
      }

      if (snErrEl) {
        snErrEl.textContent = partialErrMsg;
        snErrEl.classList.toggle("show", Boolean(partialErrMsg));
      }

      if (!name) return;
      if (isShortage && !partNumber) defValid = false;
      defects.push({
        name: name,
        partNumber: partNumber,
        isPartialShortage: isPartial,
        partialQty: isPartial ? partialQty : 0,
        snList: snUnique,
        category: category,
        workflowType: isShortage ? "SHORTAGE" : "QUALITY"
      });
    });

    return {
      modelObj: modelObj,
      model: modelObj ? modelObj.model : modelCode,
      product: modelObj ? modelObj.product : "",
      bu: modelObj ? modelObj.bu : "FC",
      jobCheck: jobCheck,
      job: jobCheck.clean,
      line: line,
      shift: shift,
      sup: sup,
      category: category,
      pic: pic,
      action: action,
      totalQty: totalQty,
      pallets: pallets,
      pltSum: pltSum,
      pltValid: pltValid && pallets.length > 0 && !isNaN(totalQty) && totalQty > 0 && pltSum === totalQty,
      defects: defects,
      defValid: defValid && defects.length > 0,
      onholdSystem: onholdSystem
    };
  }

  function validateCreateForm() {
    const btn = $("btnCreateTicket");
    const jobInp = $("fJob");
    const jobErr = $("jobErrorMsg");
    if (!btn) return false;

    const rawJob = String((jobInp && jobInp.value) || "").trim();
    const d = collectCreateFormData();
    const hasJobErr = rawJob.length > 0 && !d.jobCheck.ok;
    if (jobErr) {
      if (hasJobErr) {
        jobErr.textContent = d.jobCheck.error || "⚠️ Chỉ được nhập 1 Job duy nhất.";
        jobErr.classList.add("show");
      } else {
        jobErr.classList.remove("show");
      }
    }
    if (jobInp) {
      jobInp.classList.toggle("invalid", hasJobErr);
      jobInp.classList.toggle("valid", rawJob.length > 0 && d.jobCheck.ok);
    }

    const photoStar = $("lotPhotoReqStar");
    if (photoStar) photoStar.style.display = d.onholdSystem ? "none" : "inline";

    const photoOk = d.onholdSystem || arePhotosReady(state.lotPhotos);
    const ok = Boolean(d.modelObj && d.jobCheck.ok && d.line && d.shift && d.sup && d.category && d.pic && d.action && d.pltValid && d.defValid && photoOk);
    btn.disabled = !ok;
    return ok;
  }

  function buildDefectObjectsForPallet(form, palletQty, isAdded) {
    const ps = getCurrentProdShift();
    const nowStr = nowDateTimeIso();
    const actor = getActorLabel();
    const isShortage = String(form.category || "").toLowerCase().indexOf("shortage") !== -1;

    return form.defects.map(function (def) {
      const initQ = def.isPartialShortage ? Math.min(palletQty, def.partialQty) : palletQty;
      return {
        id: genDefId("d"),
        name: def.name,
        partNumber: def.partNumber || "",
        issueCategory: def.category || form.category,
        issueLine: form.line,
        issueSup: form.sup,
        issuePic: form.pic,
        issueAction: form.action,
        workflowType: def.workflowType || (isShortage ? "SHORTAGE" : "QUALITY"),
        isPartialShortage: Boolean(def.isPartialShortage),
        shortageQty: def.isPartialShortage ? initQ : 0,
        isNew: false,
        isAdded: Boolean(isAdded),
        isSplit: false,
        initialQty: initQ,
        okQty: 0,
        sortOkQty: 0,
        ngFoundQty: 0,
        ngReworkedQty: 0,
        ngSplitOutQty: 0,
        ngSnRecords: (def.isPartialShortage && Array.isArray(def.snList) && def.snList.length > 0)
          ? def.snList.map(function (sn) { return { sn: sn, status: "PENDING", foundAt: nowStr, foundBy: actor }; })
          : [],
        snList: def.snList ? def.snList.slice() : [],
        status: "",
        addedDate: nowStr,
        addedBy: actor,
        issueDate: ps.prodDate,
        issueShift: form.shift,
        logs: []
      };
    });
  }

  function buildNewTicketObject(form) {
    const ps = getCurrentProdShift();
    const nowStr = nowDateTimeIso();
    const actor = getActorLabel();
    const newId = nextTicketId();

    const pallets = form.pallets.map(function (p) {
      return {
        palletNo: p.palletNo,
        job: form.job,
        totalQty: p.totalQty,
        palletRole: "NORMAL",
        isSplitNewPallet: false,
        shortfallQty: 0,
        splitLogs: [],
        defects: buildDefectObjectsForPallet(form, p.totalQty, false)
      };
    });

    return {
      id: newId,
      onholdDate: ps.prodDate,
      createdAt: nowStr,
      updatedAt: new Date().toISOString(),
      line: form.line,
      shift: form.shift,
      sup: form.sup,
      model: form.model,
      product: form.product,
      bu: form.bu,
      job: form.job,
      category: form.category,
      pic: form.pic,
      action: form.action,
      onholdSystem: form.onholdSystem,
      lotFileName: "",
      lotSpFileName: "",
      evidenceFolderUrl: "",
      createdBy: actor,
      updatedBy: actor,
      ipqcFollowClose: "",
      dateFinish: "",
      pallets: pallets
    };
  }

  async function executeCreateTicket(forceNew) {
    if (!validateCreateForm()) return;
    const form = collectCreateFormData();

    if (!forceNew) {
      const openSame = (state.tickets || []).find(function (t) {
        return String(t.model || "").trim().toUpperCase() === form.model.toUpperCase() &&
          cleanJobStr(t.job).toUpperCase() === form.job.toUpperCase() &&
          !getTicketSummary(t).isDone;
      });

      if (openSame) {
        state.pendingCreatePayload = form;
        state.pendingMergeTargetId = openSame.id;
        if ($("mergeModalSub")) $("mergeModalSub").textContent = form.model + " • Job " + form.job;
        if ($("mergeModalSummary")) {
          $("mergeModalSummary").innerHTML =
            "Hồ sơ <strong>" + escapeHtml(form.model) + " • Job " + escapeHtml(form.job) + "</strong> đang mở (ID: " + escapeHtml(openSame.id) + ").<br/>" +
            "Bấm <strong>Xác nhận gộp</strong> để thêm Pallet/Lỗi mới vào chung hồ sơ này, tránh tạo 2 dòng trùng Job.";
        }
        $("mergeConfirmModal").classList.add("open");
        return;
      }

      const samePlts = form.pallets.map(function (p) { return normPltKey(p.palletNo); });
      const dupTicket = (state.tickets || []).find(function (t) {
        if (String(t.model || "").trim().toUpperCase() !== form.model.toUpperCase()) return false;
        if (cleanJobStr(t.job).toUpperCase() !== form.job.toUpperCase()) return false;
        return (t.pallets || []).some(function (p) { return samePlts.indexOf(normPltKey(p.palletNo)) !== -1; });
      });
      if (dupTicket) {
        state.pendingCreatePayload = form;
        if ($("dupWarnSub")) $("dupWarnSub").textContent = form.model + " • Job " + form.job;
        if ($("dupWarnSummary")) {
          $("dupWarnSummary").innerHTML =
            "Phát hiện Pallet trùng trên hồ sơ <strong>" + escapeHtml(dupTicket.model) + " • Job " + escapeHtml(dupTicket.job) + "</strong> (Ngày " + escapeHtml(String(dupTicket.onholdDate || "").slice(0, 10)) + "). Bạn có chắc muốn tạo hồ sơ mới không?";
        }
        $("dupWarnModal").classList.add("open");
        return;
      }
    }

    const btn = $("btnCreateTicket");
    state.isBusySaving = true;
    if (btn) { btn.disabled = true; btn.textContent = "Đang lưu Onhold..."; }

    try {
      const newTicket = buildNewTicketObject(form);

      // Commit ảnh tờ Lot từ _TEMP sang thư mục chính thức nếu có
      if (state.lotPhotos.length > 0 && window.IPQC_API) {
        const upRes = await window.IPQC_API.uploadPreparedFilesToDrive(
          state.lotPhotos,
          newTicket,
          "Lot_Onhold",
          "LOT",
          {},
          function () { renderUploadList($("lotFilesList"), state.lotPhotos, validateCreateForm); },
          function (txt) { if (btn) btn.textContent = txt; }
        );
        newTicket.lotFileName = upRes.origNamesJoined || "";
        newTicket.lotSpFileName = upRes.stdNamesJoined || "";
        newTicket.evidenceFolderUrl = upRes.evidenceFolderUrl || "";
      }

      state.tickets.unshift(newTicket);
      state.lastCreatedSnapshot = {
        line: form.line, shift: form.shift, sup: form.sup, model: form.model,
        category: form.category, pic: form.pic, action: form.action
      };
      if ($("btnCloneSimilar")) $("btnCloneSimilar").classList.add("show");

      const saveRes = await window.IPQC_API.saveTicketToDatabase(
        newTicket,
        "CREATE_TICKET",
        "Tạo Onhold " + newTicket.model + " • Job " + newTicket.job
      );
      resetCreateForm(false);
      renderAll();
      showToast(saveRes.synced ? ("Đã tạo hồ sơ Onhold " + newTicket.model + " • Job " + newTicket.job) : "Đã lưu tạm hồ sơ (chờ đồng bộ)");
      switchTab("viewRework");
    } catch (err) {
      showToast("Lỗi tạo hồ sơ: " + (err && err.message ? err.message : err), 3500);
    } finally {
      state.isBusySaving = false;
      if (btn) btn.textContent = "Xác Nhận Tạo Onhold";
      validateCreateForm();
    }
  }

  async function confirmMergeIntoExistingTicket() {
    const form = state.pendingCreatePayload;
    const target = state.tickets.find(function (t) { return String(t.id) === String(state.pendingMergeTargetId); });
    $("mergeConfirmModal").classList.remove("open");
    if (!form || !target) return;

    const btn = $("btnCreateTicket");
    state.isBusySaving = true;
    if (btn) { btn.disabled = true; btn.textContent = "Đang gộp hồ sơ..."; }

    try {
      let lotOrig = "", lotSp = "", evUrl = target.evidenceFolderUrl || "";
      if (state.lotPhotos.length > 0 && window.IPQC_API) {
        const upRes = await window.IPQC_API.uploadPreparedFilesToDrive(
          state.lotPhotos,
          target,
          "Lot_Onhold",
          "LOT",
          {},
          function () { renderUploadList($("lotFilesList"), state.lotPhotos, validateCreateForm); },
          function (txt) { if (btn) btn.textContent = txt; }
        );
        lotOrig = upRes.origNamesJoined || "";
        lotSp = upRes.stdNamesJoined || "";
        if (upRes.evidenceFolderUrl) evUrl = upRes.evidenceFolderUrl;
      }

      const palletsPatch = form.pallets.map(function (np) {
        return {
          palletNo: np.palletNo,
          qty: np.totalQty,
          defects: buildDefectObjectsForPallet(form, np.totalQty, true)
        };
      });

      const res = await window.IPQC_API.postBridge({
        action: "MERGE_ONHOLD",
        actor: getActorLabel(),
        auditSummary: "Gộp vào " + form.model + " • Job " + form.job,
        payload: {
          model: form.model,
          job: form.job,
          line: form.line,
          shift: form.shift,
          sup: form.sup,
          product: form.product,
          bu: form.bu,
          category: form.category,
          pic: form.pic,
          action: form.action,
          onholdSystem: form.onholdSystem,
          lotFileName: lotOrig,
          lotSpFileName: lotSp,
          evidenceFolderUrl: evUrl,
          createdAt: nowDateTimeIso(),
          palletsPatch: palletsPatch
        }
      });

      if (res && Array.isArray(res.tickets)) {
        setTicketsAndPersist(res.tickets);
      }
      state.lastCreatedSnapshot = {
        line: form.line, shift: form.shift, sup: form.sup, model: form.model,
        category: form.category, pic: form.pic, action: form.action
      };
      if ($("btnCloneSimilar")) $("btnCloneSimilar").classList.add("show");
      resetCreateForm(false);
      renderAll();
      showToast("Đã gộp vào " + form.model + " • Job " + form.job);
      switchTab("viewRework");
    } catch (err) {
      showToast("Lỗi gộp hồ sơ: " + (err && err.message ? err.message : err), 3500);
    } finally {
      state.isBusySaving = false;
      if (btn) btn.textContent = "Xác Nhận Tạo Onhold";
      validateCreateForm();
    }
  }

  function resetCreateForm(keepMeta) {
    const snap = keepMeta ? state.lastCreatedSnapshot : null;
    state.createPalletQtyMap = {};
    state.totalQtyAutoSynced = false;

    if ($("fModel")) { $("fModel").value = snap ? snap.model : ""; syncClearButtonFor($("fModel")); }
    if ($("fJob")) { $("fJob").value = ""; $("fJob").classList.remove("valid", "invalid"); syncClearButtonFor($("fJob")); }
    if ($("fPallets")) { $("fPallets").value = ""; syncClearButtonFor($("fPallets")); }
    if ($("fTotalQty")) { $("fTotalQty").value = ""; syncClearButtonFor($("fTotalQty")); }
    if ($("fFullPltQty")) { $("fFullPltQty").value = ""; syncClearButtonFor($("fFullPltQty")); }
    if ($("chkOnholdSystem")) $("chkOnholdSystem").checked = false;

    if (snap) {
      if ($("fLine")) $("fLine").value = snap.line || "";
      if ($("fShift")) $("fShift").value = snap.shift || "";
      if ($("fSup")) $("fSup").value = snap.sup || "";
      if ($("fCategory")) $("fCategory").value = snap.category || "";
      if ($("fPic")) $("fPic").value = snap.pic || "";
      if ($("fAction")) $("fAction").value = snap.action || "";
    } else {
      if ($("fLine")) $("fLine").value = "";
      if ($("fShift")) $("fShift").value = "";
      if ($("fSup")) $("fSup").value = "";
      if ($("fCategory")) $("fCategory").value = "";
      if ($("fPic")) $("fPic").value = "";
      if ($("fAction")) $("fAction").value = "";
    }

    if (window.IPQC_API) window.IPQC_API.clearUploadArray(state.lotPhotos, false);
    else state.lotPhotos = [];
    renderUploadList($("lotFilesList"), state.lotPhotos, validateCreateForm);
    rebuildPalletQtyChips("PALLETS");
    rebuildCreateDefectRows(false);
    updateCreateModelUI();
    enhanceAllClearableInputs($("viewCreate"));
  }

  // ===========================================================================
  // 8. MODAL 1: CHI TIẾT HỒ SƠ (CẤP 1: DANH SÁCH PALLET -> CẤP 2: CHI TIẾT)
  // ===========================================================================
  function openTicketDetailModal(ticketId) {
    const ticket = state.tickets.find(function (t) { return String(t.id) === String(ticketId); });
    if (!ticket) return;
    ensureTicketDefectIds(ticket);
    state.activeTicketId = ticket.id;
    state.activePalletIdx = null;
    state.palletSearchQuery = "";
    state.bulkRelMode = false;
    state.bulkRelSelected = {};

    const sum = getTicketSummary(ticket);
    state.activePalletTab = sum.openPlts > 0 ? "OPEN" : "DONE";

    if ($("palletSearchInput")) $("palletSearchInput").value = "";
    if ($("btnClearPalletSearch")) $("btnClearPalletSearch").classList.remove("show");
    if ($("chkBulkRelMode")) $("chkBulkRelMode").checked = false;
    if ($("chkBulkSelectAll")) $("chkBulkSelectAll").checked = false;

    renderTicketDetailModal();
    $("ticketDetailModal").classList.add("open");
  }

  function renderTicketDetailModal() {
    const ticket = state.tickets.find(function (t) { return String(t.id) === String(state.activeTicketId); });
    if (!ticket) {
      $("ticketDetailModal").classList.remove("open");
      return;
    }

    const sum = getTicketSummary(ticket);
    if ($("detailModalTitle")) $("detailModalTitle").textContent = (ticket.model || "-") + " • Job " + (cleanJobStr(ticket.job) || "-");
    if ($("detailModalSub")) {
      const subParts = [ticket.line || "-", ticket.product || "", "Còn " + sum.openPlts + "/" + sum.totalPlts + " pallet"].filter(Boolean);
      if (sum.shortfallTotal > 0) subParts.push("Chờ bù " + sum.shortfallTotal + " pcs");
      $("detailModalSub").textContent = subParts.join(" • ");
    }

    const isAdm = isCurrentUserAdmin();
    if ($("btnAdminEditTicket")) $("btnAdminEditTicket").classList.toggle("show", isAdm);
    if ($("btnDetailAdminRenameDef")) $("btnDetailAdminRenameDef").classList.toggle("show", isAdm);

    const subbar = $("detailSubbar");
    if (state.activePalletIdx === null) {
      if (subbar) subbar.classList.add("show");
      renderDetailPalletList(ticket);
    } else {
      if (subbar) subbar.classList.remove("show");
      renderDetailSinglePallet(ticket, state.activePalletIdx);
    }
  }

  // Chỉ cho phép Release nhiều Pallet khi người dùng đang tìm kiếm theo TÊN LỖI (không cho khi tìm theo số Pallet, Job hoặc để trống)
  function getDefectMatchedBulkScope(ticket) {
    if (!ticket || state.activePalletTab !== "OPEN") {
      return { allowed: false, matchedPallets: [], matchedDefKeys: [], reason: "NOT_OPEN" };
    }
    const q = String(state.palletSearchQuery || "").trim().toLowerCase();
    if (!q) {
      return { allowed: false, matchedPallets: [], matchedDefKeys: [], reason: "EMPTY" };
    }

    const matchedPallets = [];
    const defKeySet = {};
    const matchedDefKeys = [];

    (ticket.pallets || []).forEach(function (p, idx) {
      if (isPalletDone(ticket, p)) return;
      let pltHasMatchingDef = false;
      (p.defects || []).forEach(function (d) {
        const m = getDefectMetrics(ticket, d);
        if (m.remQty <= 0) return;
        const nameLower = String(d.name || "").trim().toLowerCase();
        if (nameLower && nameLower.indexOf(q) !== -1) {
          pltHasMatchingDef = true;
          const dk = normDefKey(d.name);
          if (dk && !defKeySet[dk]) {
            defKeySet[dk] = true;
            matchedDefKeys.push(dk);
          }
        }
      });
      if (pltHasMatchingDef) matchedPallets.push(idx);
    });

    if (matchedPallets.length === 0) {
      return { allowed: false, matchedPallets: [], matchedDefKeys: [], reason: "NOT_DEFECT" };
    }
    return { allowed: true, matchedPallets: matchedPallets, matchedDefKeys: matchedDefKeys, reason: "OK" };
  }

  function renderDetailPalletList(ticket) {
    const body = $("detailModalBody");
    if (!body) return;

    const plts = ticket.pallets || [];
    let openCount = 0, doneCount = 0;
    plts.forEach(function (p) {
      if (isPalletDone(ticket, p)) doneCount++;
      else openCount++;
    });

    if ($("pTabOpenBtn")) {
      $("pTabOpenBtn").textContent = "Onhold (" + openCount + ")";
      $("pTabOpenBtn").classList.toggle("active", state.activePalletTab === "OPEN");
    }
    if ($("pTabDoneBtn")) {
      $("pTabDoneBtn").textContent = "Done (" + doneCount + ")";
      $("pTabDoneBtn").classList.toggle("active", state.activePalletTab === "DONE");
    }

    const bulkScope = getDefectMatchedBulkScope(ticket);
    const isAdm = isCurrentUserAdmin();

    if (!bulkScope.allowed) {
      state.bulkRelMode = false;
      state.bulkRelSelected = {};
      if ($("chkBulkRelMode")) $("chkBulkRelMode").checked = false;
      if ($("chkBulkSelectAll")) $("chkBulkSelectAll").checked = false;
    } else {
      const allowedSet = {};
      bulkScope.matchedPallets.forEach(function (i) { allowedSet[i] = true; });
      Object.keys(state.bulkRelSelected).forEach(function (k) {
        if (!allowedSet[k]) delete state.bulkRelSelected[k];
      });
    }

    const showHint = state.activePalletTab === "OPEN" && openCount >= 2 && !bulkScope.allowed;
    const bulkToggleLbl = $("lblBulkRelToggle") || ($("chkBulkRelMode") ? $("chkBulkRelMode").closest("label") : null);
    if (bulkToggleLbl) bulkToggleLbl.style.display = bulkScope.allowed ? "inline-flex" : "none";
    if ($("bulkRelHint")) {
      $("bulkRelHint").style.display = showHint ? "inline-block" : "none";
      $("bulkRelHint").textContent = bulkScope.reason === "NOT_DEFECT"
        ? "Chỉ Release nhiều Pallet khi tìm theo tên lỗi"
        : "Gõ tên lỗi để Release nhiều Pallet";
    }
    if ($("bulkRelBar")) $("bulkRelBar").classList.toggle("show", bulkScope.allowed || showHint || isAdm);
    if ($("bulkRelActions")) $("bulkRelActions").style.display = (bulkScope.allowed && state.bulkRelMode) ? "inline-flex" : "none";

    const q = String(state.palletSearchQuery || "").trim().toLowerCase();
    const visible = [];
    const allowedBulkSet = {};
    bulkScope.matchedPallets.forEach(function (i) { allowedBulkSet[i] = true; });

    plts.forEach(function (p, idx) {
      const done = isPalletDone(ticket, p);
      if (state.activePalletTab === "OPEN" && done) return;
      if (state.activePalletTab === "DONE" && !done) return;
      if (q) {
        const hay = [p.palletNo, p.job || ticket.job].concat((p.defects || []).map(function (d) { return d.name + " " + (d.partNumber || ""); })).join(" ").toLowerCase();
        if (hay.indexOf(q) === -1) return;
      }
      visible.push({ pallet: p, idx: idx });
    });

    const selectedKeys = Object.keys(state.bulkRelSelected).filter(function (k) { return state.bulkRelSelected[k]; });
    if ($("btnExecBulkRel")) {
      $("btnExecBulkRel").textContent = "Release (" + selectedKeys.length + ")";
      $("btnExecBulkRel").disabled = selectedKeys.length === 0;
    }
    if ($("chkBulkSelectAll") && bulkScope.allowed && bulkScope.matchedPallets.length > 0) {
      $("chkBulkSelectAll").checked = selectedKeys.length === bulkScope.matchedPallets.length;
    }

    if (visible.length === 0) {
      body.innerHTML = '<div class="empty-state">Không có Pallet nào trong mục này.</div>';
      return;
    }

    body.innerHTML = visible.map(function (item) {
      const p = item.pallet;
      const idx = item.idx;
      const ps = getPalletStats(ticket, p);
      const canBulkTick = bulkScope.allowed && state.bulkRelMode && !ps.isDone && Boolean(allowedBulkSet[idx]);
      const checked = canBulkTick && Boolean(state.bulkRelSelected[idx]);
      const badgeHtml = ps.isDone
        ? (ps.isPureRelease ? '<span class="badge badge-release">RELEASE</span>' : '<span class="badge badge-done">DONE</span>')
        : (ps.doneDefs > 0 || (p.defects || []).some(function (d) { return Number(d.okQty || 0) > 0; })
          ? '<span class="badge badge-rw">REWORK (' + ps.doneDefs + '/' + ps.totalDefs + ')</span>'
          : '<span class="badge badge-onhold">ONHOLD</span>');

      const issuesHtml = (p.defects || []).map(function (d) {
        const m = getDefectMetrics(ticket, d);
        return (
          '<div class="plc-issue-row">' +
            '<div class="plc-issue-left">' +
              '<span class="status-dot ' + (m.remQty > 0 ? "dot-red" : "dot-green") + '"></span>' +
              '<span class="plc-issue-name">' + escapeHtml(d.name) + '</span>' +
              (d.isNew ? '<span class="new-tag">PHÁT SINH</span>' : '') +
            '</div>' +
            '<span class="plc-rem-txt" style="color:' + (m.remQty > 0 ? "var(--red-text)" : "var(--green-text)") + ';">' +
              (m.remQty > 0 ? ("Còn " + m.remQty + "/" + m.initQty) : ("OK " + m.initQty)) +
            '</span>' +
          '</div>'
        );
      }).join("");

      const compBadgeHtml = ps.shortfallQty > 0
        ? '<div class="meta-pill-row" style="margin-top:5px;"><span class="shortage-tag">Thiếu bù ' + ps.shortfallQty + ' pcs (' + ps.totalQty + '/' + ps.targetFullQty + ')</span></div>'
        : '';

      return (
        '<div class="pallet-list-card' + (checked ? " bulk-checked" : "") + '" data-open-pallet="' + idx + '">' +
          '<div class="plc-row-wrap">' +
            (canBulkTick
              ? '<div class="plc-chk-col"><input type="checkbox" class="plc-card-chk" data-bulk-plt="' + idx + '"' + (checked ? " checked" : "") + ' /></div>'
              : '') +
            '<div class="plc-main-col">' +
              '<div class="plc-head">' +
                '<div class="plc-head-left">' +
                  '<span class="plc-name">Pallet ' + escapeHtml(p.palletNo) + '</span>' +
                  '<span class="job-badge">Job ' + escapeHtml(cleanJobStr(p.job || ticket.job) || "-") + '</span>' +
                  '<span class="plc-qty">' + ps.totalQty + ' pcs</span>' +
                  (isPalletConsolidatedNg(p) ? '<span class="ng-role-tag">Pallet gom NG</span>' : '') +
                '</div>' +
                '<div class="plc-head-right">' +
                  (isAdm ? '<button type="button" class="tc-admin-edit-btn" data-adm-edit-plt="' + idx + '" title="Admin sửa chi tiết Pallet">&#9998;</button>' : '') +
                  badgeHtml +
                  '<span class="plc-chevron">&rsaquo;</span>' +
                '</div>' +
              '</div>' +
              issuesHtml +
              compBadgeHtml +
            '</div>' +
          '</div>' +
        '</div>'
      );
    }).join("");
  }

  function renderDetailSinglePallet(ticket, pltIdx) {
    const body = $("detailModalBody");
    const p = (ticket.pallets || [])[pltIdx];
    if (!body || !p) {
      state.activePalletIdx = null;
      renderTicketDetailModal();
      return;
    }

    const ps = getPalletStats(ticket, p);
    const ngEntries = getPalletActiveNgEntries(ticket, p);
    const canSplit = canSplitPallet(ticket, p);

    const openDefs = (p.defects || []).map(function (d, i) { return { d: d, i: i, m: getDefectMetrics(ticket, d) }; })
      .filter(function (x) { return x.m.remQty > 0; });

    let bulkBarHtml = "";
    if (openDefs.length >= 2) {
      const hasSort = openDefs.some(function (x) { return x.m.unsortedQty > 0; });
      const hasRw = openDefs.some(function (x) { return x.m.isShortage || x.m.ngPendingQty > 0; });
      const bulkLbl = (hasSort && !hasRw) ? "Sorting tất cả" : ((!hasSort && hasRw) ? "Rework tất cả" : "Sorting / RW tất cả");
      const bulkAction = (hasSort && !hasRw) ? "BULK_SORT" : "BULK_RW";
      bulkBarHtml =
        '<div class="pdc-bulk-row">' +
          '<button type="button" class="btn btn-release-outline btn-sm" style="width:100%;" data-plt-action="RELEASE_PALLET">Release</button>' +
          '<button type="button" class="btn ' + (bulkAction === "BULK_SORT" ? "btn-sky" : "btn-primary") + ' btn-sm" style="width:100%;" data-plt-action="' + bulkAction + '">' + bulkLbl + '</button>' +
        '</div>';
    }

    const splitBtnHtml = canSplit
      ? '<button type="button" class="btn btn-split-outline btn-sm" style="width:100%;margin-top:9px;" data-plt-action="OPEN_SPLIT">Tách chuyển NG (' + ngEntries.length + ' pcs NG)</button>'
      : '';

    const compBtnHtml = ps.shortfallQty > 0
      ? '<button type="button" class="btn btn-release-outline btn-sm" style="width:100%;margin-top:8px;" data-plt-action="OPEN_COMP">+ Bù hàng OK (Thiếu ' + ps.shortfallQty + ' pcs)</button>'
      : '';

    const adminPltBtnHtml = isCurrentUserAdmin()
      ? '<button type="button" class="btn-admin-edit-sm" data-plt-action="ADMIN_EDIT_PALLET">&#9998; Sửa chi tiết Pallet</button>'
      : '';

    const badgeHtml = ps.isDone
      ? (ps.isPureRelease ? '<span class="badge badge-release">RELEASE</span>' : '<span class="badge badge-done">DONE</span>')
      : (ps.doneDefs > 0 ? '<span class="badge badge-rw">REWORK (' + ps.doneDefs + '/' + ps.totalDefs + ' xong)</span>' : '<span class="badge badge-onhold">ONHOLD (' + ps.openDefs + ' lỗi)</span>');

    const defectsHtml = (p.defects || []).map(function (d, dIdx) {
      const m = getDefectMetrics(ticket, d);

      let actionHtml = "";
      if (m.remQty === 0) {
        actionHtml = m.isPureRelease
          ? '<span class="rw-release-badge">RELEASE</span>'
          : '<span class="rw-done-badge">DONE</span>';
      } else {
        let primaryBtn = "";
        if (m.isShortage) {
          primaryBtn = '<button type="button" class="rw-action-btn" data-def-action="REWORK_SHORTAGE" data-def-idx="' + dIdx + '">Rework</button>';
        } else if (m.unsortedQty > 0 && m.ngPendingQty === 0) {
          primaryBtn = '<button type="button" class="rw-action-btn sort-action-btn" data-def-action="SORTING" data-def-idx="' + dIdx + '">Sorting</button>';
        } else if (m.unsortedQty === 0 && m.ngPendingQty > 0) {
          primaryBtn = '<button type="button" class="rw-action-btn rw-ng-action-btn" data-def-action="REWORK_NG" data-def-idx="' + dIdx + '">Rework NG</button>';
        } else {
          primaryBtn =
            '<button type="button" class="rw-action-btn sort-action-btn" data-def-action="SORTING" data-def-idx="' + dIdx + '">Sorting</button>' +
            '<button type="button" class="rw-action-btn rw-ng-action-btn" data-def-action="REWORK_NG" data-def-idx="' + dIdx + '">Rework NG</button>';
        }
        actionHtml =
          '<div class="pdc-action-group">' +
            '<button type="button" class="rel-action-btn" data-def-action="RELEASE_DEF" data-def-idx="' + dIdx + '">Release</button>' +
            primaryBtn +
          '</div>';
      }

      const snRecs = normalizeNgSnRecords(d);
      let snHtml = "";
      if (snRecs.length > 0) {
        const pendLbl = d.isPartialShortage ? "Thiếu" : "NG";
        const okLbl = d.isPartialShortage ? "Đã bù" : "OK";
        const snParts = snRecs.map(function (r) {
          const st = String(r.status || "PENDING").toUpperCase();
          if (st === "PENDING" || st === "NG") return '<strong style="color:var(--red-text);">' + escapeHtml(r.sn) + ' (' + pendLbl + ')</strong>';
          if (st === "REWORKED" || st === "OK") return '<span style="color:var(--green-text);">' + escapeHtml(r.sn) + ' (' + okLbl + ')</span>';
          if (st === "SPLIT_OUT" || st === "SPLITOUT") return '<span style="color:var(--amber-text);">' + escapeHtml(r.sn) + ' (Đã tách)</span>';
          return '<span>' + escapeHtml(r.sn) + ' (' + escapeHtml(r.status) + ')</span>';
        });
        snHtml = '<div class="sn-badge-box"><strong>SN (' + snRecs.length + '):</strong> ' + snParts.join(", ") + '</div>';
      } else if (Array.isArray(d.snList) && d.snList.length > 0) {
        snHtml = '<div class="sn-badge-box"><strong>SN (' + d.snList.length + '):</strong> ' + escapeHtml(d.snList.join(", ")) + '</div>';
      }

      const logs = Array.isArray(d.logs) ? d.logs : [];
      const logsHtml = logs.length > 0
        ? '<div class="audit-log-box">' + logs.map(function (lg, lIdx) {
            const qNum = Number(lg.qty || 0);
            const qtyTxt = qNum !== 0 ? ('<span class="audit-qty">' + (qNum > 0 ? "+" : "") + qNum + ' pcs</span>') : '';
            return (
              '<div class="audit-log-line">' +
                '<span class="audit-pass">L' + (lIdx + 1) + ' (' + escapeHtml(lg.mode || "RW") + '):</span> ' +
                qtyTxt +
                (lg.time ? ' &bull; ' + escapeHtml(lg.time) : '') +
                (lg.user ? ' &bull; ' + escapeHtml(lg.user) : '') +
                (lg.note ? ' &bull; <span class="audit-note">' + escapeHtml(lg.note) + '</span>' : '') +
              '</div>'
            );
          }).join("") + '</div>'
        : '';

      return (
        '<div class="pdc-issue">' +
          '<div class="pdc-issue-main">' +
            '<div class="pdc-issue-info">' +
              '<div class="pdc-issue-title">' +
                '<span>' + escapeHtml(d.name) + '</span>' +
                (d.isNew ? '<span class="new-tag">PHÁT SINH</span>' : '') +
                (d.partNumber ? '<span class="part-tag">Part: ' + escapeHtml(d.partNumber) + '</span>' : '') +
                (d.isPartialShortage ? '<span class="shortage-tag">Thiếu lẻ</span>' : '') +
              '</div>' +
              '<div class="pdc-issue-sub">Còn <strong style="color:' + (m.remQty > 0 ? "var(--red-text)" : "var(--green-text)") + ';">' + m.remQty + '</strong> / ' + m.initQty + ' pcs</div>' +
            '</div>' +
            actionHtml +
          '</div>' +
          snHtml +
          logsHtml +
        '</div>'
      );
    }).join("");

    const pltSplitLogs = Array.isArray(p.splitLogs) ? p.splitLogs : [];
    const pltLogsFooterHtml = pltSplitLogs.length > 0
      ? '<div class="pdc-issue" style="background:var(--surface-subtle);">' +
          '<div style="font-size:11.5px;font-weight:800;color:var(--text-sub);margin-bottom:5px;">Lịch sử Tách / Bù Pallet ' + escapeHtml(p.palletNo) + '</div>' +
          '<div class="audit-log-box" style="margin-top:0;">' +
            pltSplitLogs.map(function (lg, i) {
              const txt = typeof lg === "string" ? lg : ((lg.time ? "[" + lg.time + "] " : "") + (lg.detail || lg.text || ""));
              return '<div class="audit-log-line"><span class="audit-pass">#' + (i + 1) + ':</span> ' + escapeHtml(txt) + '</div>';
            }).join("") +
          '</div>' +
        '</div>'
      : '';

    body.innerHTML =
      '<button type="button" class="back-bar-btn" id="btnBackToPalletList">&larr; Danh sách Pallet</button>' +
      '<div class="pallet-detail-card">' +
        '<div class="pdc-top">' +
          '<div class="pdc-head-row">' +
            '<div class="plc-head-left">' +
              '<span class="plc-name">Pallet ' + escapeHtml(p.palletNo) + '</span>' +
              '<span class="job-badge">Job ' + escapeHtml(cleanJobStr(p.job || ticket.job) || "-") + '</span>' +
              '<span class="plc-qty">' + ps.totalQty + ' pcs</span>' +
              (isPalletConsolidatedNg(p) ? '<span class="ng-role-tag">Pallet gom NG</span>' : '') +
              (ps.shortfallQty > 0 ? '<span class="shortage-tag">Thiếu bù ' + ps.shortfallQty + ' pcs (' + ps.totalQty + '/' + ps.targetFullQty + ')</span>' : '') +
            '</div>' +
            badgeHtml +
          '</div>' +
          bulkBarHtml +
          splitBtnHtml +
          compBtnHtml +
          adminPltBtnHtml +
        '</div>' +
        defectsHtml +
        pltLogsFooterHtml +
      '</div>';
  }

  // ===========================================================================
  // 9. TIỆN ÍCH CHUNG: DANH SÁCH SN + CỤM NHIỀU LỖI PHÁT SINH NG MỚI
  // ===========================================================================
  function addSnInputRow(listEl, initialValue, onInputCb) {
    if (!listEl) return;
    const row = document.createElement("div");
    row.className = "sn-input-row";
    row.innerHTML =
      '<input type="text" class="input-ctrl sn-field" placeholder="VD: 234 hoặc gõ liền: 234, 235" value="' + escapeHtml(initialValue || "") + '" autocomplete="off" />' +
      '<button type="button" class="icon-rm-btn sn-rm-btn" aria-label="Xóa dòng SN">&#10005;</button>';

    const inp = row.querySelector(".sn-field");
    const rmBtn = row.querySelector(".sn-rm-btn");
    if (inp) {
      inp.addEventListener("input", function () { if (typeof onInputCb === "function") onInputCb(); });
      enhanceClearableInput(inp);
    }
    if (rmBtn) {
      rmBtn.addEventListener("click", function () {
        if (listEl.children.length > 1) row.remove();
        else if (inp) { inp.value = ""; syncClearButtonFor(inp); }
        if (typeof onInputCb === "function") onInputCb();
      });
    }
    listEl.appendChild(row);
    return row;
  }

  function addNewDefectCluster(containerEl, clustersArr, onValidate) {
    if (!containerEl) return;
    const cid = "NDC_" + (newDefClusterSeq++);
    const clusterObj = { id: cid, photos: [] };
    clustersArr.push(clusterObj);

    const card = document.createElement("div");
    card.className = "newdef-cluster-card";
    card.dataset.clusterId = cid;

    card.innerHTML =
      '<div class="cluster-head">' +
        '<span class="cluster-title">Lỗi phát sinh #' + clustersArr.length + '</span>' +
        '<button type="button" class="icon-rm-btn nd-rm-cluster-btn" style="width:28px;height:28px;font-size:11px;" aria-label="Xóa lỗi phát sinh">&#10005;</button>' +
      '</div>' +
      '<div class="form-group" style="margin-bottom:0;">' +
        '<label class="form-label">Tên lỗi mới phát sinh <span class="req">*</span></label>' +
        '<div class="defect-ac-wrap">' +
          '<input type="text" class="input-ctrl nd-name-field" placeholder="VD: Broken clip (gõ >= 3 ký tự để gợi ý)" autocomplete="off" />' +
          '<div class="defect-ac-list nd-ac-list"></div>' +
        '</div>' +
      '</div>' +
      '<div class="form-group" style="margin-bottom:0;">' +
        '<label class="form-label">Số lượng lỗi phát sinh <span class="req">*</span></label>' +
        '<input type="number" inputmode="numeric" min="1" class="input-ctrl nd-qty-field" placeholder="VD: 1" />' +
      '</div>' +
      '<div class="form-group" style="margin-bottom:0;">' +
        '<label class="form-label">Số SN lỗi phát sinh <span class="req">*</span></label>' +
        '<div class="sn-input-list nd-sn-list"></div>' +
        '<button type="button" class="link-add-sn-btn nd-add-sn-btn">+ Thêm SN</button>' +
        '<div class="nd-sn-feedback"></div>' +
      '</div>' +
      '<div class="form-group" style="margin-bottom:0;">' +
        '<label class="form-label">Đính kèm bằng chứng Rework <span class="req">*</span></label>' +
        '<input type="file" class="file-hidden nd-file-input" accept="image/*" multiple />' +
        '<button type="button" class="upload-trigger-btn nd-pick-btn">Đính kèm bằng chứng Rework</button>' +
        '<div class="file-pill-list nd-files-list"></div>' +
      '</div>';

    const snList = card.querySelector(".nd-sn-list");
    addSnInputRow(snList, "", onValidate);

    card.querySelector(".nd-add-sn-btn").addEventListener("click", function () {
      addSnInputRow(snList, "", onValidate);
      if (typeof onValidate === "function") onValidate();
    });

    const fileInp = card.querySelector(".nd-file-input");
    const filesList = card.querySelector(".nd-files-list");
    card.querySelector(".nd-pick-btn").addEventListener("click", function () { fileInp.click(); });
    fileInp.addEventListener("change", function () {
      handlePhotoFilesSelected(fileInp.files, filesList, clusterObj.photos, "New_Defect", "NEWDEF", onValidate);
      fileInp.value = "";
    });

    card.querySelector(".nd-rm-cluster-btn").addEventListener("click", function () {
      const idx = clustersArr.findIndex(function (c) { return c.id === cid; });
      if (idx >= 0) {
        if (window.IPQC_API) window.IPQC_API.clearUploadArray(clustersArr[idx].photos, true);
        clustersArr.splice(idx, 1);
      }
      card.remove();
      renumberNewDefectClusters(containerEl);
      if (typeof onValidate === "function") onValidate();
    });

    card.querySelectorAll(".nd-name-field, .nd-qty-field").forEach(function (inp) {
      inp.addEventListener("input", function () { if (typeof onValidate === "function") onValidate(); });
      enhanceClearableInput(inp);
    });
    attachDefectAutocomplete(card.querySelector(".nd-name-field"), card.querySelector(".nd-ac-list"), 3, onValidate);

    containerEl.appendChild(card);
    renumberNewDefectClusters(containerEl);
    if (typeof onValidate === "function") onValidate();
  }

  function renumberNewDefectClusters(containerEl) {
    if (!containerEl) return;
    Array.from(containerEl.querySelectorAll(".newdef-cluster-card")).forEach(function (card, idx) {
      const t = card.querySelector(".cluster-title");
      if (t) t.textContent = "Lỗi phát sinh #" + (idx + 1);
    });
  }

  function clearNewDefectClusters(clustersArr, deleteTemp) {
    (clustersArr || []).forEach(function (c) {
      if (window.IPQC_API && c.photos) window.IPQC_API.clearUploadArray(c.photos, !!deleteTemp);
    });
    if (Array.isArray(clustersArr)) clustersArr.length = 0;
  }

  function validateNewDefectClusters(containerEl, clustersArr, maxPalletQty) {
    const cards = Array.from(containerEl.querySelectorAll(".newdef-cluster-card"));
    if (cards.length === 0) return { ok: false, items: [] };
    let allOk = true;
    const items = [];

    cards.forEach(function (card) {
      const cid = card.dataset.clusterId;
      const cObj = clustersArr.find(function (c) { return c.id === cid; }) || { photos: [] };
      const name = String((card.querySelector(".nd-name-field") && card.querySelector(".nd-name-field").value) || "").trim();
      const qtyInp = card.querySelector(".nd-qty-field");
      const qty = parseInt((qtyInp && qtyInp.value) || "", 10);
      const snList = card.querySelector(".nd-sn-list");
      const fb = card.querySelector(".nd-sn-feedback");
      const snInfo = analyzeSnList(snList);

      const hasValidQty = !isNaN(qty) && qty >= 1;
      const overPallet = hasValidQty && maxPalletQty > 0 && qty > maxPalletQty;
      if (qtyInp) qtyInp.classList.toggle("invalid", overPallet);

      let snOk = false;
      if (overPallet) {
        if (fb) { fb.className = "nd-sn-feedback err"; fb.textContent = "SL lỗi phát sinh (" + qty + ") vượt quá tổng SL Pallet (" + maxPalletQty + ")."; }
      } else if (snInfo.duplicates.length > 0) {
        if (fb) { fb.className = "nd-sn-feedback err"; fb.textContent = "Phát hiện SN bị trùng: " + snInfo.duplicates.join(", "); }
      } else if (!hasValidQty) {
        if (fb) { fb.className = "nd-sn-feedback"; fb.textContent = ""; }
      } else if (snInfo.unique.length < qty) {
        if (fb) { fb.className = "nd-sn-feedback err"; fb.textContent = "Đã nhập " + snInfo.unique.length + "/" + qty + " SN (còn thiếu " + (qty - snInfo.unique.length) + " SN)."; }
      } else if (snInfo.unique.length > qty) {
        if (fb) { fb.className = "nd-sn-feedback err"; fb.textContent = "Đã nhập " + snInfo.unique.length + "/" + qty + " SN (dư " + (snInfo.unique.length - qty) + " SN)."; }
      } else {
        if (fb) { fb.className = "nd-sn-feedback"; fb.textContent = ""; }
        snOk = true;
      }

      const photoOk = arePhotosReady(cObj.photos);
      if (!name || !hasValidQty || overPallet || !snOk || !photoOk) {
        allOk = false;
      } else {
        items.push({ name: name, qty: qty, snList: snInfo.unique, photoArray: cObj.photos, filesListEl: card.querySelector(".nd-files-list") });
      }
    });

    return { ok: allOk && items.length > 0, items: items };
  }

  async function commitAndAppendNewDefectItems(ticket, pallet, items) {
    const ps = getCurrentProdShift();
    const nowStr = nowDateTimeIso();
    const actor = getActorLabel();

    for (let i = 0; i < (items || []).length; i++) {
      const it = items[i];
      let origName = "", spName = "";
      if (it.photoArray && it.photoArray.length > 0 && window.IPQC_API) {
        const up = await window.IPQC_API.uploadPreparedFilesToDrive(
          it.photoArray,
          ticket,
          "New_Defect",
          "NEWDEF",
          { palletNo: pallet.palletNo, defectName: it.name },
          function () { renderUploadList(it.filesListEl, it.photoArray); }
        );
        origName = up.origNamesJoined || "";
        spName = up.stdNamesJoined || "";
        if (up.evidenceFolderUrl && !ticket.evidenceFolderUrl) ticket.evidenceFolderUrl = up.evidenceFolderUrl;
      }

      pallet.defects.push({
        id: genDefId("dnew"),
        name: it.name,
        partNumber: "",
        issueCategory: ticket.category || "Other",
        workflowType: "NG_ONLY",
        isNew: true,
        isAdded: true,
        isSplit: false,
        initialQty: it.qty,
        okQty: 0,
        sortOkQty: 0,
        ngFoundQty: it.qty,
        ngReworkedQty: 0,
        ngSplitOutQty: 0,
        ngSnRecords: it.snList.map(function (sn) { return { sn: sn, status: "PENDING", foundAt: nowStr, foundBy: actor }; }),
        snList: it.snList.slice(),
        defectPhotoName: origName,
        defectSpFileName: spName,
        status: "",
        addedDate: nowStr,
        addedBy: actor,
        issueDate: ps.prodDate,
        issueShift: ps.shift,
        logs: [{
          mode: "NewDefect",
          qty: it.qty,
          time: nowStr,
          prodDate: ps.prodDate,
          shift: ps.shift,
          user: actor,
          snList: it.snList.slice(),
          note: "Phát sinh lỗi NG [SN: " + it.snList.join(", ") + "]"
        }]
      });
    }
  }

  // ===========================================================================
  // 10. MODAL 2B: SORTING (QUY TRÌNH 1 — BƯỚC 1)
  // ===========================================================================
  function openSortingModal(ticketId, pltIdx, defIdx, isBulk) {
    const ticket = state.tickets.find(function (t) { return String(t.id) === String(ticketId); });
    const pallet = ticket && (ticket.pallets || [])[pltIdx];
    if (!ticket || !pallet) return;

    const bulkDefs = isBulk
      ? (pallet.defects || []).map(function (d, i) { return { d: d, i: i, m: getDefectMetrics(ticket, d) }; }).filter(function (x) { return x.m.unsortedQty > 0; })
      : [];
    const singleDef = !isBulk ? (pallet.defects || [])[defIdx] : null;
    const singleMetrics = singleDef ? getDefectMetrics(ticket, singleDef) : null;

    if (!isBulk && (!singleDef || singleMetrics.unsortedQty <= 0)) {
      showToast("Không còn hàng chưa Sorting trên lỗi này.");
      return;
    }

    if (window.IPQC_API) window.IPQC_API.clearUploadArray(state.sortPhotos, true);
    clearNewDefectClusters(state.sortNewDefClusters, true);

    state.sortCtx = {
      ticketId: ticket.id,
      pltIdx: pltIdx,
      defIdx: defIdx,
      isBulk: Boolean(isBulk),
      maxUnsorted: isBulk ? 0 : singleMetrics.unsortedQty,
      palletQty: Number(pallet.totalQty || 0),
      bulkDefIdxs: bulkDefs.map(function (x) { return x.i; })
    };

    if ($("sortModalTitle")) $("sortModalTitle").textContent = (isBulk ? "Sorting tất cả" : "Sorting") + " • Pallet " + pallet.palletNo;
    if ($("sortModalSub")) {
      $("sortModalSub").textContent = isBulk
        ? (ticket.model + " • Job " + cleanJobStr(ticket.job) + " • " + bulkDefs.length + " lỗi")
        : (singleDef.name + " (Còn " + singleMetrics.unsortedQty + " pcs)");
    }

    if ($("sortBulkListBox")) {
      if (isBulk) {
        $("sortBulkListBox").style.display = "block";
        $("sortBulkListBox").innerHTML = bulkDefs.map(function (x) {
          return '<div class="bulk-list-item"><span>' + escapeHtml(x.d.name) + '</span><strong style="color:var(--green-text);">Sort OK ' + x.m.unsortedQty + ' pcs</strong></div>';
        }).join("");
      } else {
        $("sortBulkListBox").style.display = "none";
        $("sortBulkListBox").innerHTML = "";
      }
    }

    if ($("sortSingleFields")) $("sortSingleFields").style.display = isBulk ? "none" : "block";
    if ($("sortOkQtyInput")) { $("sortOkQtyInput").value = ""; syncClearButtonFor($("sortOkQtyInput")); }
    if ($("sortNgQtyInput")) { $("sortNgQtyInput").value = ""; syncClearButtonFor($("sortNgQtyInput")); }
    if ($("sortQtyFeedback")) { $("sortQtyFeedback").textContent = ""; $("sortQtyFeedback").classList.remove("show"); }
    if ($("sortNgSnSection")) $("sortNgSnSection").style.display = "none";
    if ($("sortNgSnList")) {
      $("sortNgSnList").innerHTML = "";
      addSnInputRow($("sortNgSnList"), "", validateSortingModal);
    }
    if ($("sortNgSnFeedback")) { $("sortNgSnFeedback").textContent = ""; $("sortNgSnFeedback").classList.remove("show"); }

    renderUploadList($("sortFilesList"), state.sortPhotos, validateSortingModal);
    if ($("chkSortNewDefect")) $("chkSortNewDefect").checked = false;
    if ($("sortNewDefPanel")) $("sortNewDefPanel").classList.remove("open");
    if ($("sortNewDefClustersList")) $("sortNewDefClustersList").innerHTML = "";

    enhanceAllClearableInputs($("sortingModal"));
    validateSortingModal();
    $("sortingModal").classList.add("open");
  }

  function closeSortingModal(deleteTemp) {
    if (deleteTemp) {
      if (window.IPQC_API) window.IPQC_API.clearUploadArray(state.sortPhotos, true);
      clearNewDefectClusters(state.sortNewDefClusters, true);
    }
    $("sortingModal").classList.remove("open");
  }

  function validateSortingModal() {
    const ctx = state.sortCtx;
    const btn = $("btnConfirmSort");
    if (!ctx || !btn) return false;

    const ticket = state.tickets.find(function (t) { return String(t.id) === String(ctx.ticketId); });
    const pallet = ticket && (ticket.pallets || [])[ctx.pltIdx];
    if (!ticket || !pallet) return false;

    let qtyOk = true;
    let snOk = true;

    if (!ctx.isBulk) {
      const okRaw = String(($("sortOkQtyInput") && $("sortOkQtyInput").value) || "").trim();
      const ngRaw = String(($("sortNgQtyInput") && $("sortNgQtyInput").value) || "").trim();
      const okVal = okRaw === "" ? 0 : parseInt(okRaw, 10);
      const ngVal = ngRaw === "" ? 0 : parseInt(ngRaw, 10);

      const qtyFb = $("sortQtyFeedback");
      const snSection = $("sortNgSnSection");
      const snFb = $("sortNgSnFeedback");

      const badNum = isNaN(okVal) || isNaN(ngVal) || okVal < 0 || ngVal < 0;
      const sum = okVal + ngVal;
      const overMax = !badNum && sum > ctx.maxUnsorted;

      if (badNum) {
        qtyOk = false;
        if (qtyFb) { qtyFb.textContent = "Số lượng nhập không hợp lệ."; qtyFb.classList.add("show"); }
      } else if (overMax) {
        qtyOk = false;
        if (qtyFb) { qtyFb.textContent = "Tổng SL OK + NG (" + sum + ") vượt quá SL còn lại (" + ctx.maxUnsorted + ")."; qtyFb.classList.add("show"); }
      } else if (sum <= 0) {
        qtyOk = false;
        if (qtyFb) { qtyFb.textContent = ""; qtyFb.classList.remove("show"); }
      } else {
        if (qtyFb) { qtyFb.textContent = ""; qtyFb.classList.remove("show"); }
      }

      if (snSection) snSection.style.display = (!badNum && ngVal >= 1) ? "block" : "none";

      if (!badNum && ngVal >= 1) {
        if (overMax) {
          snOk = false;
          if (snFb) { snFb.textContent = ""; snFb.classList.remove("show"); }
        } else {
          const def = (pallet.defects || [])[ctx.defIdx];
          const existingSnSet = {};
          normalizeNgSnRecords(def).forEach(function (r) { existingSnSet[r.sn.toUpperCase()] = true; });

          const snInfo = analyzeSnList($("sortNgSnList"));
          const dupExisting = snInfo.unique.filter(function (s) { return existingSnSet[s.toUpperCase()]; });

          if (snInfo.duplicates.length > 0) {
            snOk = false;
            if (snFb) { snFb.textContent = "Phát hiện SN bị trùng: " + snInfo.duplicates.join(", "); snFb.classList.add("show"); }
          } else if (dupExisting.length > 0) {
            snOk = false;
            if (snFb) { snFb.textContent = "SN đã được ghi nhận trước đó: " + dupExisting.join(", "); snFb.classList.add("show"); }
          } else if (snInfo.unique.length < ngVal) {
            snOk = false;
            if (snFb) { snFb.textContent = "Đã nhập " + snInfo.unique.length + "/" + ngVal + " SN NG (còn thiếu " + (ngVal - snInfo.unique.length) + " SN)."; snFb.classList.add("show"); }
          } else if (snInfo.unique.length > ngVal) {
            snOk = false;
            if (snFb) { snFb.textContent = "Đã nhập " + snInfo.unique.length + "/" + ngVal + " SN NG (dư " + (snInfo.unique.length - ngVal) + " SN)."; snFb.classList.add("show"); }
          } else {
            if (snFb) { snFb.textContent = ""; snFb.classList.remove("show"); }
          }
        }
      } else if (snFb) {
        snFb.textContent = "";
        snFb.classList.remove("show");
      }
    }

    const photoOk = arePhotosReady(state.sortPhotos);
    let newDefOk = true;
    if ($("chkSortNewDefect") && $("chkSortNewDefect").checked) {
      newDefOk = validateNewDefectClusters($("sortNewDefClustersList"), state.sortNewDefClusters, ctx.palletQty).ok;
    }

    const ok = qtyOk && snOk && photoOk && newDefOk;
    btn.disabled = !ok;
    return ok;
  }

  async function confirmSortingSubmit() {
    if (!validateSortingModal()) return;
    const ctx = state.sortCtx;
    const ticket = state.tickets.find(function (t) { return String(t.id) === String(ctx.ticketId); });
    const pallet = ticket && (ticket.pallets || [])[ctx.pltIdx];
    if (!ticket || !pallet) return;

    const btn = $("btnConfirmSort");
    state.isBusySaving = true;
    if (btn) { btn.disabled = true; btn.textContent = "Đang lưu Sorting..."; }

    try {
      const ps = getCurrentProdShift();
      const nowStr = nowDateTimeIso();
      const actor = getActorLabel();

      let photoFileName = "";
      if (state.sortPhotos.length > 0 && window.IPQC_API) {
        const up = await window.IPQC_API.uploadPreparedFilesToDrive(
          state.sortPhotos,
          ticket,
          "Rework",
          ctx.isBulk ? "RW_BULK" : "RW_SINGLE",
          { palletNo: pallet.palletNo, passNo: 1 },
          function () { renderUploadList($("sortFilesList"), state.sortPhotos, validateSortingModal); },
          function (txt) { if (btn) btn.textContent = txt; }
        );
        photoFileName = up.stdNamesJoined || up.origNamesJoined || "";
        if (up.evidenceFolderUrl && !ticket.evidenceFolderUrl) ticket.evidenceFolderUrl = up.evidenceFolderUrl;
      }

      if (ctx.isBulk) {
        ctx.bulkDefIdxs.forEach(function (dIdx) {
          const def = pallet.defects[dIdx];
          if (!def) return;
          const m = getDefectMetrics(ticket, def);
          if (m.unsortedQty <= 0) return;
          const addOk = m.unsortedQty;
          def.sortOkQty = Number(def.sortOkQty || 0) + addOk;
          def.okQty = Math.min(Number(def.initialQty || 0), Number(def.okQty || 0) + addOk);
          def.logs = def.logs || [];
          def.logs.push({
            mode: "Sort_OK", qty: addOk, time: nowStr, prodDate: ps.prodDate, shift: ps.shift,
            user: actor, note: "Sorting tất cả đạt 100%" + (photoFileName ? (" • " + photoFileName) : "")
          });
        });
      } else {
        const def = pallet.defects[ctx.defIdx];
        const okVal = parseInt(($("sortOkQtyInput") && $("sortOkQtyInput").value) || "0", 10) || 0;
        const ngVal = parseInt(($("sortNgQtyInput") && $("sortNgQtyInput").value) || "0", 10) || 0;
        const snInfo = ngVal > 0 ? analyzeSnList($("sortNgSnList")) : { unique: [] };

        def.logs = def.logs || [];
        if (okVal > 0) {
          def.sortOkQty = Number(def.sortOkQty || 0) + okVal;
          def.okQty = Math.min(Number(def.initialQty || 0), Number(def.okQty || 0) + okVal);
          def.logs.push({
            mode: "Sort_OK", qty: okVal, time: nowStr, prodDate: ps.prodDate, shift: ps.shift,
            user: actor, note: "Sort OK" + (photoFileName ? (" • " + photoFileName) : "")
          });
        }
        if (ngVal > 0) {
          def.ngFoundQty = Number(def.ngFoundQty || 0) + ngVal;
          const recs = normalizeNgSnRecords(def);
          snInfo.unique.forEach(function (sn) {
            recs.push({ sn: sn, status: "PENDING", foundAt: nowStr, foundBy: actor });
          });
          def.ngSnRecords = recs;
          def.snList = recs.map(function (r) { return r.sn; });
          def.logs.push({
            mode: "Sort_NG", qty: ngVal, time: nowStr, prodDate: ps.prodDate, shift: ps.shift,
            user: actor, snList: snInfo.unique.slice(),
            note: "Phát hiện " + ngVal + " NG [SN: " + snInfo.unique.join(", ") + "]"
          });
        }
      }

      if ($("chkSortNewDefect") && $("chkSortNewDefect").checked) {
        const ndRes = validateNewDefectClusters($("sortNewDefClustersList"), state.sortNewDefClusters, ctx.palletQty);
        if (ndRes.ok) await commitAndAppendNewDefectItems(ticket, pallet, ndRes.items);
      }

      finalizeTicketCompletionMeta(ticket, actor, ps.prodDate);
      ticket.updatedAt = new Date().toISOString();
      ticket.updatedBy = actor;

      closeSortingModal(false);
      const saveRes = await window.IPQC_API.saveTicketToDatabase(
        ticket,
        "SORTING_UPDATE",
        "Sorting Pallet " + pallet.palletNo + " (" + ticket.model + ")"
      );
      renderAll();
      showToast(saveRes.synced ? ("Đã lưu kết quả Sorting Pallet " + pallet.palletNo) : "Đã lưu tạm Sorting (chờ đồng bộ)");
    } catch (err) {
      showToast("Lỗi lưu Sorting: " + (err && err.message ? err.message : err), 3500);
    } finally {
      state.isBusySaving = false;
      if (btn) btn.textContent = "Xác Nhận Sorting";
      validateSortingModal();
    }
  }

  // ===========================================================================
  // 11. MODAL 3: REWORK (REWORK NG CHỌN SN | SHORTAGE 100% | REWORK TẤT CẢ)
  // ===========================================================================
  function openReworkModal(ticketId, pltIdx, defIdx, mode) {
    const ticket = state.tickets.find(function (t) { return String(t.id) === String(ticketId); });
    const pallet = ticket && (ticket.pallets || [])[pltIdx];
    if (!ticket || !pallet) return;

    const isBulk = mode === "BULK";
    const isNgMode = mode === "REWORK_NG";
    const isShortageMode = mode === "SHORTAGE";
    const singleDef = !isBulk ? (pallet.defects || [])[defIdx] : null;
    const singleMetrics = singleDef ? getDefectMetrics(ticket, singleDef) : null;

    const bulkTargets = isBulk
      ? (pallet.defects || []).map(function (d, i) { return { d: d, i: i, m: getDefectMetrics(ticket, d) }; }).filter(function (x) { return x.m.remQty > 0; })
      : [];
    const isPartialShortageSnPick = Boolean(!isBulk && isShortageMode && singleDef && singleDef.isPartialShortage && singleMetrics && singleMetrics.openNgRecs.length > 0);
    const hasNgSnsToPick = Boolean((!isBulk && isNgMode && singleMetrics && singleMetrics.openNgRecs.length > 0) || isPartialShortageSnPick);

    if (window.IPQC_API) window.IPQC_API.clearUploadArray(state.rwPhotos, true);
    clearNewDefectClusters(state.rwNewDefClusters, true);

    state.rwCtx = {
      ticketId: ticket.id,
      pltIdx: pltIdx,
      defIdx: defIdx,
      mode: mode,
      isPartialShortageSnPick: isPartialShortageSnPick,
      hasNgSnsToPick: hasNgSnsToPick,
      maxQty: isBulk ? 0 : (isNgMode ? singleMetrics.ngPendingQty : singleMetrics.remQty),
      palletQty: Number(pallet.totalQty || 0),
      bulkDefIdxs: bulkTargets.map(function (x) { return x.i; })
    };

    if ($("rwModalTitle")) {
      const prefix = isBulk ? "Rework tất cả" : (isNgMode ? "Rework NG" : "Rework");
      $("rwModalTitle").textContent = prefix + " • Pallet " + pallet.palletNo;
    }
    if ($("rwModalSub")) {
      $("rwModalSub").textContent = isBulk
        ? (ticket.model + " • Job " + cleanJobStr(ticket.job) + " • " + bulkTargets.length + " lỗi")
        : (singleDef.name + " (Còn " + state.rwCtx.maxQty + "/" + singleMetrics.initQty + " pcs)");
    }

    if ($("rwBulkListBox")) {
      if (isBulk) {
        $("rwBulkListBox").style.display = "block";
        $("rwBulkListBox").innerHTML = bulkTargets.map(function (x) {
          return '<div class="bulk-list-item"><span>' + escapeHtml(x.d.name) + '</span><strong style="color:var(--green-text);">+' + x.m.remQty + ' pcs</strong></div>';
        }).join("");
      } else {
        $("rwBulkListBox").style.display = "none";
        $("rwBulkListBox").innerHTML = "";
      }
    }

    if ($("rwNgPickBox")) {
      $("rwNgPickBox").style.display = hasNgSnsToPick ? "block" : "none";
      const pickTitleEl = $("rwNgPickBox").querySelector(".section-title > span:first-child");
      if (pickTitleEl) pickTitleEl.textContent = isPartialShortageSnPick ? "Chọn SN thiếu lẻ đã lắp bù" : "Chọn SN NG đã sửa xong";
    }
    if (hasNgSnsToPick && $("rwNgSnCheckList")) {
      const snTagLbl = isPartialShortageSnPick ? "Thiếu" : "NG";
      $("rwNgSnCheckList").innerHTML = singleMetrics.openNgRecs.map(function (rec) {
        return (
          '<label class="rel-defect-check-row">' +
            '<span class="rel-defect-check-left">' +
              '<input type="checkbox" class="rw-ng-sn-chk" value="' + escapeHtml(rec.sn) + '" checked />' +
              '<strong>SN: ' + escapeHtml(rec.sn) + '</strong>' +
            '</span>' +
            '<span class="badge badge-onhold">' + snTagLbl + '</span>' +
          '</label>'
        );
      }).join("");
      $("rwNgSnCheckList").querySelectorAll(".rw-ng-sn-chk").forEach(function (chk) {
        chk.addEventListener("change", validateReworkModal);
      });
    }

    if ($("rwSingleQtyBox")) $("rwSingleQtyBox").style.display = (!isBulk && !hasNgSnsToPick) ? "block" : "none";
    if ($("rwQtyInput")) { $("rwQtyInput").value = ""; syncClearButtonFor($("rwQtyInput")); }
    if ($("rwQtyFeedback")) { $("rwQtyFeedback").textContent = ""; $("rwQtyFeedback").classList.remove("show"); }

    renderUploadList($("rwFilesList"), state.rwPhotos, validateReworkModal);
    if ($("chkNewDefect")) $("chkNewDefect").checked = false;
    if ($("newDefPanel")) $("newDefPanel").classList.remove("open");
    if ($("newDefClustersList")) $("newDefClustersList").innerHTML = "";

    enhanceAllClearableInputs($("reworkModal"));
    validateReworkModal();
    $("reworkModal").classList.add("open");
  }

  function closeReworkModal(deleteTemp) {
    if (deleteTemp) {
      if (window.IPQC_API) window.IPQC_API.clearUploadArray(state.rwPhotos, true);
      clearNewDefectClusters(state.rwNewDefClusters, true);
    }
    $("reworkModal").classList.remove("open");
  }

  function validateReworkModal() {
    const ctx = state.rwCtx;
    const btn = $("btnConfirmRework");
    if (!ctx || !btn) return false;

    let qtyOk = true;
    if (ctx.hasNgSnsToPick) {
      const checked = document.querySelectorAll("#rwNgSnCheckList .rw-ng-sn-chk:checked");
      if ($("rwNgPickedCount")) $("rwNgPickedCount").textContent = checked.length + " SN";
      qtyOk = checked.length > 0;
    } else if (ctx.mode !== "BULK") {
      const val = parseInt(($("rwQtyInput") && $("rwQtyInput").value) || "", 10);
      const fb = $("rwQtyFeedback");
      if (isNaN(val) || val <= 0) {
        qtyOk = false;
        if (fb) { fb.textContent = ""; fb.classList.remove("show"); }
      } else if (val > ctx.maxQty) {
        qtyOk = false;
        if (fb) { fb.textContent = "SL nhập (" + val + ") vượt quá SL còn lại (" + ctx.maxQty + ")."; fb.classList.add("show"); }
      } else {
        if (fb) { fb.textContent = ""; fb.classList.remove("show"); }
      }
    }

    const photoOk = arePhotosReady(state.rwPhotos);
    let newDefOk = true;
    if ($("chkNewDefect") && $("chkNewDefect").checked) {
      newDefOk = validateNewDefectClusters($("newDefClustersList"), state.rwNewDefClusters, ctx.palletQty).ok;
    }

    const ok = qtyOk && photoOk && newDefOk;
    btn.disabled = !ok;
    return ok;
  }

  async function confirmReworkSubmit() {
    if (!validateReworkModal()) return;
    const ctx = state.rwCtx;
    const ticket = state.tickets.find(function (t) { return String(t.id) === String(ctx.ticketId); });
    const pallet = ticket && (ticket.pallets || [])[ctx.pltIdx];
    if (!ticket || !pallet) return;

    const btn = $("btnConfirmRework");
    state.isBusySaving = true;
    if (btn) { btn.disabled = true; btn.textContent = "Đang lưu Rework..."; }

    try {
      const ps = getCurrentProdShift();
      const nowStr = nowDateTimeIso();
      const actor = getActorLabel();

      let photoFileName = "";
      if (state.rwPhotos.length > 0 && window.IPQC_API) {
        const passNo = ctx.mode === "BULK" ? 1 : (((pallet.defects[ctx.defIdx] && pallet.defects[ctx.defIdx].logs) || []).length + 1);
        const up = await window.IPQC_API.uploadPreparedFilesToDrive(
          state.rwPhotos,
          ticket,
          "Rework",
          ctx.mode === "BULK" ? "RW_BULK" : "RW_SINGLE",
          { palletNo: pallet.palletNo, passNo: passNo },
          function () { renderUploadList($("rwFilesList"), state.rwPhotos, validateReworkModal); },
          function (txt) { if (btn) btn.textContent = txt; }
        );
        photoFileName = up.stdNamesJoined || up.origNamesJoined || "";
        if (up.evidenceFolderUrl && !ticket.evidenceFolderUrl) ticket.evidenceFolderUrl = up.evidenceFolderUrl;
      }

      if (ctx.mode === "BULK") {
        ctx.bulkDefIdxs.forEach(function (dIdx) {
          const def = pallet.defects[dIdx];
          if (!def) return;
          const m = getDefectMetrics(ticket, def);
          if (m.remQty <= 0) return;

          if (m.isShortage) {
            normalizeNgSnRecords(def).forEach(function (r) { if (isNgRecordPending(r)) { r.status = "REWORKED"; r.resolvedAt = nowStr; } });
            def.okQty = m.initQty;
            def.logs = def.logs || [];
            def.logs.push({ mode: "Shortage_RW", qty: m.remQty, time: nowStr, prodDate: ps.prodDate, shift: ps.shift, user: actor, note: "Bù vật tư đủ" + (photoFileName ? (" • " + photoFileName) : "") });
          } else {
            if (m.unsortedQty > 0) def.sortOkQty = Number(def.sortOkQty || 0) + m.unsortedQty;
            if (m.ngPendingQty > 0) {
              def.ngReworkedQty = Number(def.ngReworkedQty || 0) + m.ngPendingQty;
              normalizeNgSnRecords(def).forEach(function (r) { if (isNgRecordPending(r)) { r.status = "REWORKED"; r.resolvedAt = nowStr; } });
            }
            def.okQty = m.initQty;
            def.logs = def.logs || [];
            def.logs.push({ mode: "Bulk", qty: m.remQty, time: nowStr, prodDate: ps.prodDate, shift: ps.shift, user: actor, note: "Hoàn tất tất cả" + (photoFileName ? (" • " + photoFileName) : "") });
          }
        });
      } else if (ctx.hasNgSnsToPick) {
        const def = pallet.defects[ctx.defIdx];
        const pickedSns = Array.from(document.querySelectorAll("#rwNgSnCheckList .rw-ng-sn-chk:checked")).map(function (c) { return c.value; });
        const pickedSet = {};
        pickedSns.forEach(function (s) { pickedSet[s.toUpperCase()] = true; });

        normalizeNgSnRecords(def).forEach(function (r) {
          if (isNgRecordPending(r) && pickedSet[r.sn.toUpperCase()]) {
            r.status = "REWORKED";
            r.resolvedAt = nowStr;
          }
        });
        const isShortPick = Boolean(ctx.isPartialShortageSnPick);
        if (!isShortPick) {
          def.ngReworkedQty = Number(def.ngReworkedQty || 0) + pickedSns.length;
        }
        def.okQty = Math.min(Number(def.initialQty || 0), Number(def.okQty || 0) + pickedSns.length);
        def.logs = def.logs || [];
        def.logs.push({
          mode: isShortPick ? "Shortage_RW" : "Rework_NG",
          qty: pickedSns.length,
          time: nowStr,
          prodDate: ps.prodDate,
          shift: ps.shift,
          user: actor,
          snList: pickedSns.slice(),
          note: (isShortPick ? "Lắp bù vật tư [SN: " : "Rework OK [SN: ") + pickedSns.join(", ") + "]" + (photoFileName ? (" • " + photoFileName) : "")
        });
      } else {
        const def = pallet.defects[ctx.defIdx];
        const qty = parseInt(($("rwQtyInput") && $("rwQtyInput").value) || "0", 10);
        const isShort = isShortageDefect(ticket, def);
        if (ctx.mode === "REWORK_NG") def.ngReworkedQty = Number(def.ngReworkedQty || 0) + qty;
        def.okQty = Math.min(Number(def.initialQty || 0), Number(def.okQty || 0) + qty);
        def.logs = def.logs || [];
        def.logs.push({
          mode: isShort ? "Shortage_RW" : (ctx.mode === "REWORK_NG" ? "Rework_NG" : "Single"),
          qty: qty, time: nowStr, prodDate: ps.prodDate, shift: ps.shift,
          user: actor, note: (isShort ? "Lắp bù vật tư" : "Rework OK") + (photoFileName ? (" • " + photoFileName) : "")
        });
      }

      if ($("chkNewDefect") && $("chkNewDefect").checked) {
        const ndRes = validateNewDefectClusters($("newDefClustersList"), state.rwNewDefClusters, ctx.palletQty);
        if (ndRes.ok) await commitAndAppendNewDefectItems(ticket, pallet, ndRes.items);
      }

      finalizeTicketCompletionMeta(ticket, actor, ps.prodDate);
      ticket.updatedAt = new Date().toISOString();
      ticket.updatedBy = actor;

      closeReworkModal(false);
      const saveRes = await window.IPQC_API.saveTicketToDatabase(
        ticket,
        "REWORK_UPDATE",
        "Rework Pallet " + pallet.palletNo + " (" + ticket.model + ")"
      );
      renderAll();
      showToast(saveRes.synced ? ("Đã cập nhật Rework Pallet " + pallet.palletNo) : "Đã lưu tạm Rework (chờ đồng bộ)");
    } catch (err) {
      showToast("Lỗi lưu Rework: " + (err && err.message ? err.message : err), 3500);
    } finally {
      state.isBusySaving = false;
      if (btn) btn.textContent = "Xác Nhận Rework";
      validateReworkModal();
    }
  }

  function finalizeTicketCompletionMeta(ticket, actor, prodDate) {
    const sum = getTicketSummary(ticket);
    if (sum.isDone) {
      ticket.dateFinish = ticket.dateFinish || prodDate || nowDateIso();
      ticket.ipqcFollowClose = actor || getActorLabel();
    } else {
      ticket.dateFinish = "";
    }
  }

  // ===========================================================================
  // 12. MODAL 4: RELEASE (RADIO CHỌN 1 TRONG 2 + BỎ TICK SẴN KHI >= 2 LỖI)
  // ===========================================================================
  function openReleaseModal(ticketId, palletIndices, singleDefIdx, restrictedDefKeys) {
    const ticket = state.tickets.find(function (t) { return String(t.id) === String(ticketId); });
    if (!ticket) return;

    const pltIdxs = Array.isArray(palletIndices) ? palletIndices : [palletIndices];
    const isDefectScopedBulk = Array.isArray(restrictedDefKeys) && restrictedDefKeys.length > 0;
    const isMultiPallet = pltIdxs.length > 1 || isDefectScopedBulk;
    const firstPlt = (ticket.pallets || [])[pltIdxs[0]];
    if (!firstPlt) return;

    if (window.IPQC_API) window.IPQC_API.clearUploadArray(state.relPhotos, true);
    state.relCtx = {
      ticketId: ticket.id,
      palletIndices: pltIdxs,
      singleDefIdx: typeof singleDefIdx === "number" ? singleDefIdx : null,
      isMultiPallet: isMultiPallet,
      restrictedDefKeys: isDefectScopedBulk ? restrictedDefKeys.slice() : null
    };

    if ($("relModalTitle")) {
      $("relModalTitle").textContent = pltIdxs.length > 1
        ? ("Release " + pltIdxs.length + " Pallet")
        : ("Release Pallet " + firstPlt.palletNo);
    }
    if ($("relModalSub")) {
      $("relModalSub").textContent = isDefectScopedBulk
        ? (ticket.model + " • Job " + cleanJobStr(ticket.job) + " • Theo tên lỗi đang tìm")
        : (pltIdxs.length > 1
          ? (ticket.model + " • Job " + cleanJobStr(ticket.job))
          : (ticket.model + " • Job " + cleanJobStr(ticket.job) + " • " + firstPlt.totalQty + " pcs"));
    }

    if ($("radRelSystem")) $("radRelSystem").checked = false;
    if ($("radRelPhysical")) $("radRelPhysical").checked = false;
    if ($("lblRelSystem")) $("lblRelSystem").classList.remove("checked");
    if ($("lblRelPhysical")) $("lblRelPhysical").classList.remove("checked");
    if ($("relPhotoSection")) $("relPhotoSection").style.display = "none";
    if ($("relNoteInput")) { $("relNoteInput").value = ""; syncClearButtonFor($("relNoteInput")); }
    renderUploadList($("relFilesList"), state.relPhotos, validateReleaseModal);

    const listBox = $("relDefectListBox");
    if (listBox) {
      if (isMultiPallet) {
        const defMap = {};
        const defNames = [];
        pltIdxs.forEach(function (pi) {
          const p = ticket.pallets[pi];
          if (!p) return;
          (p.defects || []).forEach(function (d) {
            const m = getDefectMetrics(ticket, d);
            if (m.remQty <= 0) return;
            const k = normDefKey(d.name);
            if (isDefectScopedBulk && restrictedDefKeys.indexOf(k) === -1) return;
            if (!defMap[k]) {
              defMap[k] = { key: k, name: d.name, totalRem: 0 };
              defNames.push(defMap[k]);
            }
            defMap[k].totalRem += m.remQty;
          });
        });
        const autoTick = defNames.length === 1;
        listBox.innerHTML = defNames.map(function (item) {
          return (
            '<label class="rel-defect-check-row">' +
              '<span class="rel-defect-check-left">' +
                '<input type="checkbox" class="rel-def-chk" data-def-key="' + escapeHtml(item.key) + '"' + (autoTick ? " checked" : "") + ' />' +
                '<span>' + escapeHtml(item.name) + '</span>' +
              '</span>' +
              '<strong style="color:#0f766e;">' + item.totalRem + ' pcs</strong>' +
            '</label>'
          );
        }).join("");
      } else {
        const openDefs = (firstPlt.defects || []).map(function (d, i) { return { d: d, i: i, m: getDefectMetrics(ticket, d) }; })
          .filter(function (x) { return x.m.remQty > 0; });
        const targetDefs = (state.relCtx.singleDefIdx !== null)
          ? openDefs.filter(function (x) { return x.i === state.relCtx.singleDefIdx; })
          : openDefs;
        const autoTick = targetDefs.length === 1;
        listBox.innerHTML = targetDefs.map(function (x) {
          return (
            '<label class="rel-defect-check-row">' +
              '<span class="rel-defect-check-left">' +
                '<input type="checkbox" class="rel-def-chk" data-def-idx="' + x.i + '"' + (autoTick ? " checked" : "") + ' />' +
                '<span>' + escapeHtml(x.d.name) + '</span>' +
              '</span>' +
              '<strong style="color:#0f766e;">' + x.m.remQty + ' pcs</strong>' +
            '</label>'
          );
        }).join("");
      }

      listBox.querySelectorAll(".rel-def-chk").forEach(function (chk) {
        chk.addEventListener("change", validateReleaseModal);
      });
    }

    enhanceAllClearableInputs($("releaseModal"));
    validateReleaseModal();
    $("releaseModal").classList.add("open");
  }

  function closeReleaseModal(deleteTemp) {
    if (deleteTemp && window.IPQC_API) window.IPQC_API.clearUploadArray(state.relPhotos, true);
    $("releaseModal").classList.remove("open");
  }

  function getSelectedReleaseMethod() {
    if ($("radRelSystem") && $("radRelSystem").checked) return "System";
    if ($("radRelPhysical") && $("radRelPhysical").checked) return "Physical";
    return "";
  }

  function validateReleaseModal() {
    const btn = $("btnConfirmRel");
    if (!btn) return false;
    const method = getSelectedReleaseMethod();

    if ($("lblRelSystem")) $("lblRelSystem").classList.toggle("checked", method === "System");
    if ($("lblRelPhysical")) $("lblRelPhysical").classList.toggle("checked", method === "Physical");
    if ($("relPhotoSection")) $("relPhotoSection").style.display = method === "Physical" ? "block" : "none";

    const pickedDefs = document.querySelectorAll("#relDefectListBox .rel-def-chk:checked");
    const photoOk = method === "System" || (method === "Physical" && arePhotosReady(state.relPhotos));

    const ok = Boolean(method && pickedDefs.length > 0 && photoOk);
    btn.disabled = !ok;
    return ok;
  }

  async function confirmReleaseSubmit() {
    if (!validateReleaseModal()) return;
    const ctx = state.relCtx;
    const ticket = state.tickets.find(function (t) { return String(t.id) === String(ctx.ticketId); });
    if (!ticket) return;

    const btn = $("btnConfirmRel");
    state.isBusySaving = true;
    if (btn) { btn.disabled = true; btn.textContent = "Đang Release..."; }

    try {
      const method = getSelectedReleaseMethod();
      const note = String(($("relNoteInput") && $("relNoteInput").value) || "").trim();
      const ps = getCurrentProdShift();
      const nowStr = nowDateTimeIso();
      const actor = getActorLabel();

      let photoFileName = "";
      if (method === "Physical" && state.relPhotos.length > 0 && window.IPQC_API) {
        const pltLabel = ctx.palletIndices.map(function (pi) { return (ticket.pallets[pi] && ticket.pallets[pi].palletNo) || ""; }).filter(Boolean).join("-");
        const up = await window.IPQC_API.uploadPreparedFilesToDrive(
          state.relPhotos,
          ticket,
          "Release",
          "RELEASE",
          { palletNo: pltLabel || "PLT" },
          function () { renderUploadList($("relFilesList"), state.relPhotos, validateReleaseModal); },
          function (txt) { if (btn) btn.textContent = txt; }
        );
        photoFileName = up.stdNamesJoined || up.origNamesJoined || "";
        if (up.evidenceFolderUrl && !ticket.evidenceFolderUrl) ticket.evidenceFolderUrl = up.evidenceFolderUrl;
      }

      const checkedEls = Array.from(document.querySelectorAll("#relDefectListBox .rel-def-chk:checked"));
      const pickedIdxs = checkedEls.map(function (c) { return parseInt(c.dataset.defIdx, 10); }).filter(function (n) { return !isNaN(n); });
      const pickedKeys = checkedEls.map(function (c) { return c.dataset.defKey || ""; }).filter(Boolean);

      ctx.palletIndices.forEach(function (pi) {
        const p = (ticket.pallets || [])[pi];
        if (!p) return;
        (p.defects || []).forEach(function (d, dIdx) {
          const match = ctx.isMultiPallet
            ? pickedKeys.indexOf(normDefKey(d.name)) !== -1
            : pickedIdxs.indexOf(dIdx) !== -1;
          if (!match) return;
          const m = getDefectMetrics(ticket, d);
          if (m.remQty <= 0) return;

          if (m.unsortedQty > 0) d.unsortedReleasedQty = Number(d.unsortedReleasedQty || 0) + m.unsortedQty;
          if (m.ngPendingQty > 0) d.ngReleasedQty = Number(d.ngReleasedQty || 0) + m.ngPendingQty;
          d.okQty = m.initQty;
          d.status = "Release";
          normalizeNgSnRecords(d).forEach(function (r) {
            if (isNgRecordPending(r)) r.status = "RELEASED";
          });
          d.logs = d.logs || [];
          d.logs.push({
            mode: "Release",
            method: method,
            qty: m.remQty,
            time: nowStr,
            prodDate: ps.prodDate,
            shift: ps.shift,
            user: actor,
            note: "Release " + method + (note ? (" • " + note) : "") + (photoFileName ? (" • " + photoFileName) : "")
          });
        });
      });

      finalizeTicketCompletionMeta(ticket, actor, ps.prodDate);
      ticket.updatedAt = new Date().toISOString();
      ticket.updatedBy = actor;

      state.bulkRelMode = false;
      state.bulkRelSelected = {};
      if ($("chkBulkRelMode")) $("chkBulkRelMode").checked = false;

      closeReleaseModal(false);
      const saveRes = await window.IPQC_API.saveTicketToDatabase(
        ticket,
        "RELEASE_PALLET",
        "Release " + method + " (" + ticket.model + ")"
      );
      renderAll();
      showToast(saveRes.synced ? ("Đã Release thành công (" + method + ")") : "Đã lưu tạm Release (chờ đồng bộ)");
    } catch (err) {
      showToast("Lỗi Release: " + (err && err.message ? err.message : err), 3500);
    } finally {
      state.isBusySaving = false;
      if (btn) btn.textContent = "Xác nhận Release";
      validateReleaseModal();
    }
  }

  // ===========================================================================
  // 13. PICKER CHỌN PALLET MƯỢT MÀ (CHỈ XỔ KHI GÕ SỐ PALLET)
  // ===========================================================================
  function findPalletCandidates(modelCode, sourceJob, sourcePltNo, mode) {
    const cleanModel = String(modelCode || "").trim().toUpperCase();
    const srcJobClean = cleanJobStr(sourceJob).toUpperCase();
    const srcPltKey = normPltKey(sourcePltNo);
    const sameJobList = [];
    const diffJobList = [];

    (state.tickets || []).forEach(function (t) {
      if (String(t.model || "").trim().toUpperCase() !== cleanModel) return;
      (t.pallets || []).forEach(function (p, pIdx) {
        const pKey = normPltKey(p.palletNo);
        const pJobClean = cleanJobStr(p.job || t.job);
        if (pKey === srcPltKey && pJobClean.toUpperCase() === srcJobClean) return;

        const done = isPalletDone(t, p);
        const isNgCons = isPalletConsolidatedNg(p);

        const availOk = getPalletAvailableOkCount(t, p);

        if (mode === "SPLIT_DEST") {
          if (done) return;
        } else if (mode === "COMP_SOURCE") {
          if (p.isSplitNewPallet === true || availOk <= 0) return;
          const hasOpenShortage = (p.defects || []).some(function (d) {
            return isShortageDefect(t, d) && getDefectMetrics(t, d).remQty > 0;
          });
          if (hasOpenShortage) return;
        }

        const isSameJob = pJobClean.toUpperCase() === srcJobClean;
        const entry = {
          ticketId: t.id,
          pltIdx: pIdx,
          palletNo: p.palletNo,
          job: pJobClean,
          totalQty: Number(p.totalQty || 0),
          availOk: availOk,
          isDone: done,
          isNgCons: isNgCons,
          isSameJob: isSameJob,
          statusText: isNgCons
            ? ("Pallet gom NG • còn " + availOk + " OK")
            : (done ? "Đã Done" : ("Đang Onhold" + (mode === "COMP_SOURCE" ? (" • còn " + availOk + " OK") : "")))
        };
        if (isSameJob) sameJobList.push(entry);
        else diffJobList.push(entry);
      });
    });

    return sameJobList.concat(diffJobList);
  }

  function findExactPalletInModel(modelCode, pltNo, jobStr) {
    const cleanModel = String(modelCode || "").trim().toUpperCase();
    const pltKey = normPltKey(pltNo);
    const jobClean = cleanJobStr(jobStr).toUpperCase();
    if (!cleanModel || !pltKey) return null;

    for (let i = 0; i < state.tickets.length; i++) {
      const t = state.tickets[i];
      if (String(t.model || "").trim().toUpperCase() !== cleanModel) continue;
      for (let j = 0; j < (t.pallets || []).length; j++) {
        const p = t.pallets[j];
        const pJob = cleanJobStr(p.job || t.job).toUpperCase();
        if (normPltKey(p.palletNo) === pltKey && (!jobClean || pJob === jobClean)) {
          return { ticket: t, pallet: p, pltIdx: j, job: cleanJobStr(p.job || t.job) };
        }
      }
    }
    return null;
  }

  function attachSmoothPicker(pltInp, jobInp, listEl, getContextFn, onPickedCb) {
    if (!pltInp || !listEl) return;

    function closeList() {
      listEl.classList.remove("open");
    }

    function renderList() {
      const q = String(pltInp.value || "").trim().toUpperCase();
      if (!q) {
        closeList();
        return;
      }
      const ctx = getContextFn();
      if (!ctx || !ctx.enabled) {
        closeList();
        return;
      }

      const candidates = findPalletCandidates(ctx.model, ctx.sourceJob, ctx.sourcePltNo, ctx.mode);
      const matched = candidates.filter(function (c) {
        return c.palletNo.toUpperCase().indexOf(q) !== -1 || c.job.toUpperCase().indexOf(q) !== -1;
      }).slice(0, 30);

      if (matched.length === 0) {
        listEl.innerHTML = '<div class="plt-picker-empty">Không có Pallet khớp "' + escapeHtml(q) + '"</div>';
      } else {
        listEl.innerHTML = matched.map(function (c, idx) {
          const tagCls = c.isSameJob ? "same-job" : "diff-job";
          const tagTxt = c.isSameJob ? "Cùng Job" : ("Khác Job (" + escapeHtml(c.job) + ")");
          return (
            '<div class="plt-picker-item" data-pick-idx="' + idx + '">' +
              '<div class="plt-picker-main">' +
                '<div class="plt-picker-title"><span>Pallet ' + escapeHtml(c.palletNo) + '</span><span class="job-badge">Job ' + escapeHtml(c.job) + '</span></div>' +
                '<div class="plt-picker-sub">' + c.totalQty + ' pcs &bull; ' + escapeHtml(c.statusText) + '</div>' +
              '</div>' +
              '<span class="plt-picker-tag ' + tagCls + '">' + tagTxt + '</span>' +
            '</div>'
          );
        }).join("");

        listEl.querySelectorAll(".plt-picker-item").forEach(function (el) {
          el.addEventListener("mousedown", function (ev) {
            ev.preventDefault();
            const item = matched[parseInt(el.dataset.pickIdx, 10)];
            if (!item) return;
            pltInp.value = item.palletNo;
            if (jobInp) jobInp.value = item.job;
            syncClearButtonFor(pltInp);
            syncClearButtonFor(jobInp);
            closeList();
            if (typeof onPickedCb === "function") onPickedCb(item);
          });
        });
      }
      listEl.classList.add("open");
    }

    pltInp.addEventListener("input", renderList);
    pltInp.addEventListener("blur", function () { setTimeout(closeList, 160); });
  }

  // ===========================================================================
  // 14. MODAL 6: TÁCH CHUYỂN NG (ACTION: SPLIT_PALLET KHỚP 100% MÃ.GS v9.4)
  // ===========================================================================
  function openSplitPalletModal(ticketId, pltIdx) {
    const ticket = state.tickets.find(function (t) { return String(t.id) === String(ticketId); });
    const pallet = ticket && (ticket.pallets || [])[pltIdx];
    if (!ticket || !pallet) return;

    if (!canSplitPallet(ticket, pallet)) {
      showToast("Pallet này không đủ điều kiện tách chuyển NG.");
      return;
    }

    const ngEntries = getPalletActiveNgEntries(ticket, pallet);
    state.splitCtx = {
      ticketId: ticket.id,
      pltIdx: pltIdx,
      model: ticket.model,
      sourceJob: cleanJobStr(pallet.job || ticket.job),
      sourcePltNo: pallet.palletNo,
      sourceTotalQty: Number(pallet.totalQty || 0),
      ngEntries: ngEntries
    };

    if ($("splitModalTitle")) $("splitModalTitle").textContent = "Tách Chuyển NG • Pallet " + pallet.palletNo;
    if ($("splitModalSub")) $("splitModalSub").textContent = ticket.model + " • Job " + state.splitCtx.sourceJob + " • Hiện có " + pallet.totalQty + " pcs";

    if ($("splitDestMode")) $("splitDestMode").value = "MERGE_EXISTING";
    if ($("splitTargetPallet")) { $("splitTargetPallet").value = ""; syncClearButtonFor($("splitTargetPallet")); }
    if ($("splitTargetJob")) { $("splitTargetJob").value = state.splitCtx.sourceJob; syncClearButtonFor($("splitTargetJob")); }
    if ($("splitDestOkHint")) { $("splitDestOkHint").textContent = ""; $("splitDestOkHint").classList.remove("show"); }
    if ($("splitDestWarn")) { $("splitDestWarn").textContent = ""; $("splitDestWarn").classList.remove("show"); }

    if ($("splitNgSnList")) {
      $("splitNgSnList").innerHTML = ngEntries.map(function (e, idx) {
        return (
          '<label class="rel-defect-check-row">' +
            '<span class="rel-defect-check-left">' +
              '<input type="checkbox" class="split-ng-chk" data-ng-idx="' + idx + '" checked />' +
              '<span><strong>SN ' + escapeHtml(e.sn) + '</strong> &bull; ' + escapeHtml(e.defectName) + '</span>' +
            '</span>' +
            '<span class="badge badge-onhold">NG</span>' +
          '</label>'
        );
      }).join("");
      $("splitNgSnList").querySelectorAll(".split-ng-chk").forEach(function (chk) {
        chk.addEventListener("change", validateSplitModal);
      });
    }

    if ($("chkSplitCompOk")) $("chkSplitCompOk").checked = false;
    if ($("splitCompPanel")) $("splitCompPanel").style.display = "none";
    if ($("splitCompSrcType")) $("splitCompSrcType").value = "ONHOLD_DB";
    if ($("splitCompPallet")) { $("splitCompPallet").value = ""; syncClearButtonFor($("splitCompPallet")); }
    if ($("splitCompJob")) { $("splitCompJob").value = state.splitCtx.sourceJob; syncClearButtonFor($("splitCompJob")); }
    if ($("splitCompOkHint")) { $("splitCompOkHint").textContent = ""; $("splitCompOkHint").classList.remove("show"); }
    if ($("splitCompSnWarn")) { $("splitCompSnWarn").textContent = ""; $("splitCompSnWarn").classList.remove("show"); }
    if ($("splitCompSnList")) {
      $("splitCompSnList").innerHTML = "";
      addSnInputRow($("splitCompSnList"), "", validateSplitModal);
    }
    if ($("splitCalcPreview")) $("splitCalcPreview").style.display = "none";

    enhanceAllClearableInputs($("splitPalletModal"));
    validateSplitModal();
    $("splitPalletModal").classList.add("open");
  }

  function validateSplitModal() {
    const ctx = state.splitCtx;
    const btn = $("btnConfirmSplit");
    if (!ctx || !btn) return false;

    const mode = ($("splitDestMode") && $("splitDestMode").value) || "MERGE_EXISTING";
    const destPlt = String(($("splitTargetPallet") && $("splitTargetPallet").value) || "").trim().toUpperCase();
    const destJob = cleanJobStr(($("splitTargetJob") && $("splitTargetJob").value) || "");
    const okHint = $("splitDestOkHint");
    const warnEl = $("splitDestWarn");

    const pickedNgIdxs = Array.from(document.querySelectorAll("#splitNgSnList .split-ng-chk:checked"))
      .map(function (c) { return parseInt(c.dataset.ngIdx, 10); })
      .filter(function (n) { return !isNaN(n); });
    const pickedNgEntries = pickedNgIdxs.map(function (i) { return ctx.ngEntries[i]; }).filter(Boolean);
    const pickedNgSnSet = {};
    pickedNgEntries.forEach(function (e) {
      if (e && e.sn) pickedNgSnSet[String(e.sn).trim().toUpperCase()] = true;
    });
    const ngCount = pickedNgEntries.length;

    let destOk = false;
    let destErr = "";
    let destHintText = "";
    let matchedDest = null;

    if (!destPlt || !destJob) {
      destOk = false;
    } else if (normPltKey(destPlt) === normPltKey(ctx.sourcePltNo) && destJob.toUpperCase() === ctx.sourceJob.toUpperCase()) {
      destErr = "Pallet đích không được trùng với Pallet nguồn đang tách.";
    } else {
      matchedDest = findExactPalletInModel(ctx.model, destPlt, destJob);
      if (mode === "MERGE_EXISTING") {
        if (!matchedDest) {
          destErr = "Không tìm thấy Pallet " + destPlt + " (Job " + destJob + ") trong danh sách Onhold cùng Model.";
        } else if (isPalletDone(matchedDest.ticket, matchedDest.pallet)) {
          destErr = "Pallet " + destPlt + " (Job " + destJob + ") đã Done — không được phép gộp NG!";
        } else {
          destOk = true;
          destHintText = "Khớp: Pallet " + matchedDest.pallet.palletNo + " • Job " + matchedDest.job + " (" + matchedDest.pallet.totalQty + " pcs)";
        }
      } else {
        if (matchedDest) {
          const st = isPalletDone(matchedDest.ticket, matchedDest.pallet) ? "đã Done" : "đang tồn tại";
          destErr = "Pallet " + destPlt + " (Job " + destJob + ") " + st + " — hãy nhập mã Pallet mới khác (VD: NG-01) hoặc đổi sang chế độ Gộp.";
        } else {
          destOk = true;
          destHintText = "Tạo mới: Pallet " + destPlt + " • Job " + destJob + " (pallet tách hàng NG)";
        }
      }
    }

    if (okHint) { okHint.textContent = destHintText; okHint.classList.toggle("show", Boolean(destHintText)); }
    if (warnEl) { warnEl.textContent = destErr; warnEl.classList.toggle("show", Boolean(destErr)); }

    const doComp = Boolean($("chkSplitCompOk") && $("chkSplitCompOk").checked);
    let compOk = true;
    let compSns = [];
    let isSwapWithDest = false;
    let compMatched = null;
    const compHint = $("splitCompOkHint");
    const compWarn = $("splitCompSnWarn");
    let compHintTxt = "";
    let compErrTxt = "";
    let cPlt = "";
    let cJob = "";

    if (doComp) {
      const compSrcType = ($("splitCompSrcType") && $("splitCompSrcType").value) || "ONHOLD_DB";
      cPlt = String(($("splitCompPallet") && $("splitCompPallet").value) || "").trim().toUpperCase();
      cJob = cleanJobStr(($("splitCompJob") && $("splitCompJob").value) || "");
      const snInfo = analyzeSnList($("splitCompSnList"));
      compSns = snInfo.unique;

      const isSameAsSrc = Boolean(cPlt && cJob && normPltKey(cPlt) === normPltKey(ctx.sourcePltNo) && cJob.toUpperCase() === ctx.sourceJob.toUpperCase());
      const isSameAsDest = Boolean(cPlt && cJob && destPlt && destJob && normPltKey(cPlt) === normPltKey(destPlt) && cJob.toUpperCase() === destJob.toUpperCase());
      isSwapWithDest = isSameAsDest && mode === "MERGE_EXISTING" && compSrcType === "ONHOLD_DB";

      if (!cPlt || !cJob) {
        compOk = false;
      } else if (isSameAsSrc) {
        compOk = false;
        compErrTxt = "Pallet bù không được trùng Pallet nguồn.";
      } else if (isSameAsDest && mode === "NEW_PALLET") {
        compOk = false;
        compErrTxt = "Không thể lấy hàng OK bù từ Pallet NG vừa tạo mới.";
      } else {
        compMatched = findExactPalletInModel(ctx.model, cPlt, cJob);
        if (compSrcType === "ONHOLD_DB") {
          if (!compMatched) {
            compOk = false;
            compErrTxt = "Không tìm thấy Pallet " + cPlt + " (Job " + cJob + ") trong danh sách Onhold.";
          } else if (compMatched.pallet.isSplitNewPallet === true) {
            compOk = false;
            compErrTxt = "Không thể rút hàng OK từ Pallet tách NG tạo mới (chỉ chứa 100% hàng NG).";
          } else if ((compMatched.pallet.defects || []).some(function (d) { return isShortageDefect(compMatched.ticket, d) && getDefectMetrics(compMatched.ticket, d).remQty > 0; })) {
            compOk = false;
            compErrTxt = "Pallet " + cPlt + " đang thiếu vật tư chưa lắp bù xong — không thể rút hàng OK.";
          } else {
            const compActiveNgs = getPalletActiveNgEntries(compMatched.ticket, compMatched.pallet);
            const compNgSnSet = {};
            compActiveNgs.forEach(function (e) {
              if (e && e.sn) compNgSnSet[String(e.sn).trim().toUpperCase()] = true;
            });
            const maxPull = getPalletAvailableOkCount(compMatched.ticket, compMatched.pallet);
            const badCompNgSns = compSns.filter(function (s) { return compNgSnSet[String(s).trim().toUpperCase()]; });

            if (maxPull <= 0) {
              compOk = false;
              compErrTxt = "Pallet " + cPlt + " không còn hàng OK để rút bù (toàn bộ đang là hàng NG).";
            } else if (badCompNgSns.length > 0) {
              compOk = false;
              compErrTxt = "SN " + badCompNgSns.join(", ") + " đang là hàng NG trên Pallet " + cPlt + " — không thể rút bù hàng OK!";
            } else if (compSns.length > maxPull) {
              compOk = false;
              compErrTxt = "Pallet " + cPlt + " chỉ còn tối đa " + maxPull + " pcs OK có thể rút bù (hiện có " + compMatched.pallet.totalQty + " pcs, gồm " + (Number(compMatched.pallet.totalQty || 0) - maxPull) + " NG).";
            } else if (isSwapWithDest) {
              compHintTxt = "Hoán đổi 2 chiều với Pallet " + compMatched.pallet.palletNo + " • Job " + compMatched.job + " (" + compMatched.pallet.totalQty + " pcs • còn " + maxPull + " OK): chuyển NG sang & lấy OK về";
            } else {
              compHintTxt = "Khớp nguồn bù: Pallet " + compMatched.pallet.palletNo + " • Job " + compMatched.job + " (" + compMatched.pallet.totalQty + " pcs • còn " + maxPull + " OK)";
            }
          }
        } else {
          if (compMatched && !isPalletDone(compMatched.ticket, compMatched.pallet)) {
            compOk = false;
            compErrTxt = "Pallet " + cPlt + " đang nằm trong danh sách Onhold — hãy đổi sang chế độ Lấy từ Pallet đang Onhold.";
          } else {
            compHintTxt = "Nguồn ngoài Onhold: Pallet " + cPlt + " • Job " + cJob;
          }
        }
      }

      if (compOk) {
        const dupSplitNgSns = compSns.filter(function (s) { return pickedNgSnSet[String(s).trim().toUpperCase()]; });
        if (snInfo.duplicates.length > 0) {
          compOk = false;
          compErrTxt = "SN hàng OK bị trùng: " + snInfo.duplicates.join(", ");
        } else if (dupSplitNgSns.length > 0) {
          compOk = false;
          compErrTxt = "SN hàng OK bù trùng với SN NG vừa tách (" + dupSplitNgSns.join(", ") + ")!";
        } else if (compSns.length === 0) {
          compOk = false;
        } else if (compSns.length > ngCount) {
          compOk = false;
          compErrTxt = "SL hàng OK bù (" + compSns.length + ") không được vượt quá SL NG vừa tách (" + ngCount + ").";
        }
      }
    }

    if (compHint) { compHint.textContent = compHintTxt; compHint.classList.toggle("show", Boolean(compHintTxt)); }
    if (compWarn) { compWarn.textContent = compErrTxt; compWarn.classList.toggle("show", Boolean(compErrTxt)); }

    const prevEl = $("splitCalcPreview");
    if (prevEl) {
      if (destOk && ngCount > 0) {
        const compQty = doComp && compOk ? compSns.length : 0;
        const afterSrc = ctx.sourceTotalQty - ngCount + compQty;
        const shortfall = Math.max(0, ngCount - compQty);
        let destPreviewLine = "";
        if (isSwapWithDest && compOk && compMatched) {
          const destBefore = Number(compMatched.pallet.totalQty || 0);
          const destAfter = destBefore - compQty + ngCount;
          destPreviewLine =
            '&bull; Pallet đích &amp; bù <strong>' + escapeHtml(destPlt) + ' (Job ' + escapeHtml(destJob) + ')</strong>: ' +
            destBefore + ' &minus; ' + compQty + ' (OK) + ' + ngCount + ' (NG) = <strong>' + destAfter + ' pcs</strong> (hoán đổi 2 chiều)';
        } else {
          destPreviewLine =
            '&bull; Đích <strong>Pallet ' + escapeHtml(destPlt) + ' (Job ' + escapeHtml(destJob) + ')</strong>: <strong>+' + ngCount + ' pcs NG</strong>' +
            (doComp && compOk && cPlt ? ('<br/>&bull; Nguồn bù <strong>Pallet ' + escapeHtml(cPlt) + ' (Job ' + escapeHtml(cJob) + ')</strong>: <strong>&minus;' + compQty + ' pcs OK</strong>') : '');
        }
        prevEl.style.display = "block";
        prevEl.innerHTML =
          '<strong>Dự kiến sau khi ' + (isSwapWithDest && compOk ? 'Hoán đổi' : 'Tách') + ':</strong><br/>' +
          '&bull; Pallet nguồn <strong>' + escapeHtml(ctx.sourcePltNo) + '</strong>: ' + ctx.sourceTotalQty + ' &minus; ' + ngCount + (compQty > 0 ? (' + ' + compQty) : '') + ' = <strong>' + afterSrc + ' pcs</strong>' +
          (shortfall > 0 ? (' (thiếu bù ' + shortfall + ' pcs)') : ' (đủ SL)') + '<br/>' +
          destPreviewLine;
      } else {
        prevEl.style.display = "none";
      }
    }

    const ok = destOk && ngCount > 0 && compOk;
    btn.disabled = !ok;
    return ok;
  }

  async function confirmSplitSubmit() {
    if (!validateSplitModal()) return;
    const ctx = state.splitCtx;
    const srcTicket = state.tickets.find(function (t) { return String(t.id) === String(ctx.ticketId); });
    const srcPlt = srcTicket && (srcTicket.pallets || [])[ctx.pltIdx];
    if (!srcTicket || !srcPlt) return;

    const btn = $("btnConfirmSplit");
    state.isBusySaving = true;
    if (btn) { btn.disabled = true; btn.textContent = "Đang tách Pallet..."; }

    try {
      const mode = ($("splitDestMode") && $("splitDestMode").value) || "MERGE_EXISTING";
      const destPltNo = String(($("splitTargetPallet") && $("splitTargetPallet").value) || "").trim().toUpperCase();
      const destJob = cleanJobStr(($("splitTargetJob") && $("splitTargetJob").value) || "");
      const nowStr = nowDateTimeIso();
      const actor = getActorLabel();

      const pickedNgEntries = Array.from(document.querySelectorAll("#splitNgSnList .split-ng-chk:checked"))
        .map(function (c) { return ctx.ngEntries[parseInt(c.dataset.ngIdx, 10)]; })
        .filter(Boolean);

      const doComp = Boolean($("chkSplitCompOk") && $("chkSplitCompOk").checked);
      const compSrcType = ($("splitCompSrcType") && $("splitCompSrcType").value) || "ONHOLD_DB";
      const cPlt = String(($("splitCompPallet") && $("splitCompPallet").value) || "").trim().toUpperCase();
      const cJob = cleanJobStr(($("splitCompJob") && $("splitCompJob").value) || "");
      const cSns = doComp ? analyzeSnList($("splitCompSnList")).unique : [];
      const compFound = (doComp && compSrcType === "ONHOLD_DB") ? findExactPalletInModel(ctx.model, cPlt, cJob) : null;
      const isSwap = Boolean(
        doComp && cSns.length > 0 && mode === "MERGE_EXISTING" && compSrcType === "ONHOLD_DB" &&
        normPltKey(cPlt) === normPltKey(destPltNo) && cJob.toUpperCase() === destJob.toUpperCase()
      );

      const res = await window.IPQC_API.postBridge({
        action: "SPLIT_PALLET",
        actor: actor,
        payload: {
          sourceTicketId: srcTicket.id,
          sourcePalletNo: srcPlt.palletNo,
          targetPalletNo: destPltNo,
          targetJob: destJob,
          destMode: mode,
          isSwapWithDest: isSwap,
          movedDefectKeys: Array.from(new Set(pickedNgEntries.map(function (e) { return normDefKey(e.defectName); }).filter(Boolean))),
          time: nowStr,
          ngMoves: pickedNgEntries.map(function (e) {
            return { defId: e.defId, defName: e.defectName, sn: e.sn };
          }),
          compensateOk: doComp && cSns.length > 0,
          compSourceType: compSrcType,
          compTicketId: compFound ? compFound.ticket.id : "",
          compPalletNo: cPlt,
          compJob: cJob,
          compSNs: cSns
        }
      });

      if (res && Array.isArray(res.tickets)) {
        setTicketsAndPersist(res.tickets);
      }
      $("splitPalletModal").classList.remove("open");
      renderAll();
      showToast(isSwap
        ? ("Đã hoán đổi " + pickedNgEntries.length + " NG (" + srcPlt.palletNo + " → " + destPltNo + ") & bù " + cSns.length + " OK (" + cPlt + " → " + srcPlt.palletNo + ")!")
        : ("Đã tách " + pickedNgEntries.length + " pcs NG sang Pallet " + destPltNo + "!"));
    } catch (err) {
      showToast("Lỗi tách Pallet: " + (err && err.message ? err.message : err), 3600);
    } finally {
      state.isBusySaving = false;
      if (btn) btn.textContent = "Xác nhận Tách";
      validateSplitModal();
    }
  }

  // ===========================================================================
  // 15. MODAL 6B: BÙ HÀNG OK ĐỘC LẬP (ACTION: COMPENSATE_OK KHỚP 100% MÃ.GS)
  // ===========================================================================
  function openCompensateOkModal(ticketId, pltIdx) {
    const ticket = state.tickets.find(function (t) { return String(t.id) === String(ticketId); });
    const pallet = ticket && (ticket.pallets || [])[pltIdx];
    if (!ticket || !pallet) return;

    const shortfall = Math.max(0, Number(pallet.shortfallQty || 0));
    if (shortfall <= 0) {
      showToast("Pallet này đã đủ số lượng.");
      return;
    }

    state.compCtx = {
      ticketId: ticket.id,
      pltIdx: pltIdx,
      model: ticket.model,
      targetJob: cleanJobStr(pallet.job || ticket.job),
      targetPltNo: pallet.palletNo,
      currentQty: Number(pallet.totalQty || 0),
      shortfallQty: shortfall
    };

    if ($("compModalTitle")) $("compModalTitle").textContent = "Bù Hàng OK • Pallet " + pallet.palletNo;
    if ($("compModalSub")) $("compModalSub").textContent = ticket.model + " • Job " + state.compCtx.targetJob + " • Đang thiếu " + shortfall + " pcs";

    if ($("compSourceType")) $("compSourceType").value = "ONHOLD_DB";
    if ($("compPltInput")) { $("compPltInput").value = ""; syncClearButtonFor($("compPltInput")); }
    if ($("compJobInput")) { $("compJobInput").value = state.compCtx.targetJob; syncClearButtonFor($("compJobInput")); }
    if ($("compSrcOkHint")) { $("compSrcOkHint").textContent = ""; $("compSrcOkHint").classList.remove("show"); }
    if ($("compWarn")) { $("compWarn").textContent = ""; $("compWarn").classList.remove("show"); }
    if ($("compSnList")) {
      $("compSnList").innerHTML = "";
      addSnInputRow($("compSnList"), "", validateCompensateModal);
    }
    if ($("compPreviewBox")) $("compPreviewBox").style.display = "none";

    enhanceAllClearableInputs($("compensateOkModal"));
    validateCompensateModal();
    $("compensateOkModal").classList.add("open");
  }

  function validateCompensateModal() {
    const ctx = state.compCtx;
    const btn = $("btnConfirmComp");
    if (!ctx || !btn) return false;

    const srcType = ($("compSourceType") && $("compSourceType").value) || "ONHOLD_DB";
    const cPlt = String(($("compPltInput") && $("compPltInput").value) || "").trim().toUpperCase();
    const cJob = cleanJobStr(($("compJobInput") && $("compJobInput").value) || "");
    const snInfo = analyzeSnList($("compSnList"));
    const sns = snInfo.unique;

    const hintEl = $("compSrcOkHint");
    const warnEl = $("compWarn");
    const prevEl = $("compPreviewBox");

    let srcOk = false;
    let hintTxt = "";
    let errTxt = "";

    if (!cPlt || !cJob) {
      srcOk = false;
    } else if (normPltKey(cPlt) === normPltKey(ctx.targetPltNo) && cJob.toUpperCase() === ctx.targetJob.toUpperCase()) {
      errTxt = "Pallet bù không được trùng với Pallet đang nhận bù.";
    } else {
      const found = findExactPalletInModel(ctx.model, cPlt, cJob);
      if (srcType === "ONHOLD_DB") {
        if (!found) {
          errTxt = "Không tìm thấy Pallet " + cPlt + " (Job " + cJob + ") trong danh sách Onhold cùng Model.";
        } else if (found.pallet.isSplitNewPallet === true) {
          errTxt = "Không thể rút hàng OK từ Pallet tách NG tạo mới (chỉ chứa 100% hàng NG).";
        } else if ((found.pallet.defects || []).some(function (d) { return isShortageDefect(found.ticket, d) && getDefectMetrics(found.ticket, d).remQty > 0; })) {
          errTxt = "Pallet " + cPlt + " đang thiếu vật tư chưa lắp bù xong — không thể rút hàng OK.";
        } else {
          const maxPull = getPalletAvailableOkCount(found.ticket, found.pallet);
          const compNgSnSet = {};
          getPalletActiveNgEntries(found.ticket, found.pallet).forEach(function (e) {
            if (e && e.sn) compNgSnSet[String(e.sn).trim().toUpperCase()] = true;
          });
          const badNgSns = sns.filter(function (s) { return compNgSnSet[String(s).trim().toUpperCase()]; });

          if (maxPull <= 0) {
            errTxt = "Pallet " + cPlt + " không còn hàng OK để rút bù (toàn bộ đang là hàng NG).";
          } else if (badNgSns.length > 0) {
            errTxt = "SN " + badNgSns.join(", ") + " đang là hàng NG trên Pallet " + cPlt + " — không thể rút bù hàng OK!";
          } else if (sns.length > maxPull) {
            errTxt = "Pallet " + cPlt + " chỉ còn tối đa " + maxPull + " pcs OK có thể rút bù (hiện có " + found.pallet.totalQty + " pcs).";
          } else {
            srcOk = true;
            hintTxt = "Khớp nguồn bù: Pallet " + found.pallet.palletNo + " • Job " + found.job + " (" + found.pallet.totalQty + " pcs • còn " + maxPull + " OK)";
          }
        }
      } else {
        if (found && !isPalletDone(found.ticket, found.pallet)) {
          errTxt = "Pallet " + cPlt + " đang nằm trong danh sách Onhold — hãy chuyển sang chế độ Lấy từ Pallet đang Onhold.";
        } else {
          srcOk = true;
          hintTxt = "Nguồn ngoài Onhold: Pallet " + cPlt + " • Job " + cJob;
        }
      }
    }

    let snOk = false;
    if (srcOk) {
      if (snInfo.duplicates.length > 0) errTxt = "SN hàng OK bị trùng: " + snInfo.duplicates.join(", ");
      else if (sns.length === 0) snOk = false;
      else if (sns.length > ctx.shortfallQty) errTxt = "SL bù (" + sns.length + ") vượt quá SL đang thiếu (" + ctx.shortfallQty + " pcs).";
      else snOk = true;
    }

    if (hintEl) { hintEl.textContent = hintTxt; hintEl.classList.toggle("show", Boolean(hintTxt)); }
    if (warnEl) { warnEl.textContent = errTxt; warnEl.classList.toggle("show", Boolean(errTxt)); }

    if (prevEl) {
      if (srcOk && snOk) {
        const after = ctx.currentQty + sns.length;
        const remShort = Math.max(0, ctx.shortfallQty - sns.length);
        prevEl.style.display = "block";
        prevEl.innerHTML =
          '<strong>Dự kiến sau khi Bù hàng:</strong><br/>' +
          '&bull; Pallet <strong>' + escapeHtml(ctx.targetPltNo) + '</strong>: ' + ctx.currentQty + ' + ' + sns.length + ' = <strong>' + after + ' pcs</strong>' +
          (remShort === 0 ? ' (Đủ SL chuẩn)' : (' (còn thiếu ' + remShort + ' pcs)')) + '<br/>' +
          '&bull; Nguồn: <strong>Pallet ' + escapeHtml(cPlt) + ' (Job ' + escapeHtml(cJob) + ')</strong> • SN: ' + escapeHtml(sns.join(", "));
      } else {
        prevEl.style.display = "none";
      }
    }

    const ok = srcOk && snOk;
    btn.disabled = !ok;
    return ok;
  }

  async function confirmCompensateSubmit() {
    if (!validateCompensateModal()) return;
    const ctx = state.compCtx;
    const targetTicket = state.tickets.find(function (t) { return String(t.id) === String(ctx.ticketId); });
    const targetPlt = targetTicket && (targetTicket.pallets || [])[ctx.pltIdx];
    if (!targetTicket || !targetPlt) return;

    const btn = $("btnConfirmComp");
    state.isBusySaving = true;
    if (btn) { btn.disabled = true; btn.textContent = "Đang bù hàng..."; }

    try {
      const srcType = ($("compSourceType") && $("compSourceType").value) || "ONHOLD_DB";
      const cPlt = String(($("compPltInput") && $("compPltInput").value) || "").trim().toUpperCase();
      const cJob = cleanJobStr(($("compJobInput") && $("compJobInput").value) || "");
      const cSns = analyzeSnList($("compSnList")).unique;
      const srcFound = srcType === "ONHOLD_DB" ? findExactPalletInModel(ctx.model, cPlt, cJob) : null;

      const res = await window.IPQC_API.postBridge({
        action: "COMPENSATE_OK",
        actor: getActorLabel(),
        payload: {
          targetTicketId: targetTicket.id,
          targetPalletNo: targetPlt.palletNo,
          sourceType: srcType,
          compTicketId: srcFound ? srcFound.ticket.id : "",
          compPalletNo: cPlt,
          compJob: cJob,
          compSNs: cSns,
          time: nowDateTimeIso()
        }
      });

      if (res && Array.isArray(res.tickets)) {
        setTicketsAndPersist(res.tickets);
      }
      $("compensateOkModal").classList.remove("open");
      renderAll();
      showToast("Đã bù +" + cSns.length + " pcs OK cho Pallet " + targetPlt.palletNo + "!");
    } catch (err) {
      showToast("Lỗi bù hàng OK: " + (err && err.message ? err.message : err), 3600);
    } finally {
      state.isBusySaving = false;
      if (btn) btn.textContent = "Xác nhận Bù Hàng";
      validateCompensateModal();
    }
  }

  // ===========================================================================
  // 16. CÔNG CỤ QUẢN TRỊ ADMIN (TEST, BACKUP, SỬA HỒ SƠ, PALLET, SỬA LỖI LOẠT)
  // ===========================================================================
  async function handleTestBridge() {
    const url = String(($("bridgeUrlInput") && $("bridgeUrlInput").value) || "").trim();
    const key = String(($("bridgeApiKeyInput") && $("bridgeApiKeyInput").value) || "IPQC2026").trim();
    const stEl = $("bridgeStatusText");
    if (!url) {
      if (stEl) stEl.textContent = "Vui lòng nhập Google Apps Script URL (/exec).";
      return;
    }
    window.IPQC_API.saveBridgeConfig({ url: url, apiKey: key });
    if (stEl) stEl.textContent = "Đang kiểm tra kết nối (TEST)...";
    try {
      const res = await window.IPQC_API.postBridge({ action: "TEST" });
      if (stEl) stEl.textContent = "✓ Kết nối thành công! (" + (res.fileName || "OK") + ")";
      showToast("Kết nối Google Sheets & Drive thành công!");
      window.IPQC_API.pullDatabaseFromSheets(true);
    } catch (err) {
      if (stEl) stEl.textContent = "✗ Lỗi kết nối: " + (err && err.message ? err.message : err);
    }
  }

  async function handleAddMasterModel() {
    const code = String(($("newModelCode") && $("newModelCode").value) || "").trim();
    const product = String(($("newModelProduct") && $("newModelProduct").value) || "").trim();
    const bu = String(($("newModelBu") && $("newModelBu").value) || "").trim().toUpperCase();
    if (!code || !product || !bu) {
      showToast("Vui lòng nhập đủ Mã Model, Product và BU.");
      return;
    }
    try {
      const res = await window.IPQC_API.postBridge({
        action: "ADD_MODEL",
        model: code,
        flatform: product,
        product: product,
        bu: bu,
        actor: getActorLabel()
      });
      if (res && res.masterModels) applyMasterModels(res.masterModels);
      if ($("newModelCode")) $("newModelCode").value = "";
      if ($("newModelProduct")) $("newModelProduct").value = "";
      if ($("newModelBu")) $("newModelBu").value = "";
      showToast("Đã lưu Model " + code + " vào Master_Models!");
    } catch (err) {
      showToast("Lỗi lưu Model: " + (err && err.message ? err.message : err), 3500);
    }
  }

  // --- MODAL 8: ADMIN SỬA TOÀN BỘ HỒ SƠ & SL PALLET LẺ ---
  function openAdminEditTicketModal(ticketId) {
    if (!isCurrentUserAdmin()) return;
    const t = state.tickets.find(function (x) { return String(x.id) === String(ticketId); });
    if (!t) return;
    state.admTicketId = t.id;
    state.admOrigJobDefKeys = [];

    if ($("admEditTicketTitle")) $("admEditTicketTitle").textContent = "Admin Sửa Hồ Sơ #" + t.id;
    if ($("admEditTicketErr")) { $("admEditTicketErr").textContent = ""; $("admEditTicketErr").classList.remove("show"); }

    populateAllFormDropdowns();
    ensureSelectHasValue($("admEdLine"), t.line || "");
    ensureSelectHasValue($("admEdShift"), t.shift || "Day");
    ensureSelectHasValue($("admEdSup"), t.sup || "");
    ensureSelectHasValue($("admEdCategory"), t.category || "");
    ensureSelectHasValue($("admEdPic"), t.pic || "");
    ensureSelectHasValue($("admEdAction"), t.action || "");

    if ($("admEdModel")) $("admEdModel").value = t.model || "";
    if ($("admEdJob")) $("admEdJob").value = cleanJobStr(t.job);
    if ($("admEdProduct")) $("admEdProduct").value = t.product || "";
    if ($("admEdBu")) $("admEdBu").value = t.bu || "";
    if ($("admEdDate")) $("admEdDate").value = String(t.onholdDate || "").slice(0, 10);
    if ($("admEdFinishDate")) $("admEdFinishDate").value = String(t.dateFinish || "").slice(0, 10);
    if ($("admEdIpqcFollow")) $("admEdIpqcFollow").value = t.ipqcFollowClose || "";
    if ($("admEdCreatedAt")) $("admEdCreatedAt").value = t.createdAt || "";
    if ($("admEdCreatedBy")) $("admEdCreatedBy").value = t.createdBy || "";
    if ($("admEdLotFile")) $("admEdLotFile").value = t.lotFileName || "";
    if ($("admEdEvidenceUrl")) $("admEdEvidenceUrl").value = t.evidenceFolderUrl || "";
    if ($("admEdOnholdSys")) $("admEdOnholdSys").checked = Boolean(t.onholdSystem);

    const defListEl = $("admEdJobDefList");
    if (defListEl) {
      defListEl.innerHTML = "";
      const seen = {};
      (t.pallets || []).forEach(function (p) {
        (p.defects || []).forEach(function (d) {
          if (d.isNew) return;
          const k = normDefKey(d.name);
          if (k && !seen[k]) {
            seen[k] = true;
            state.admOrigJobDefKeys.push(k);
            addAdmJobDefRow(d.name, d.partNumber || "", d.name);
          }
        });
      });
      if (defListEl.children.length === 0) addAdmJobDefRow("", "", "");
    }

    const pltListEl = $("admEdPalletList");
    if (pltListEl) {
      pltListEl.innerHTML = "";
      (t.pallets || []).forEach(function (p, idx) { addAdmPalletRow(p.palletNo, p.totalQty, idx); });
    }
    updateAdmEditTicketTotals();
    enhanceAllClearableInputs($("adminEditTicketModal"));
    $("adminEditTicketModal").classList.add("open");
  }

  function addAdmJobDefRow(name, partNumber, origName) {
    const list = $("admEdJobDefList");
    if (!list) return;
    const card = document.createElement("div");
    card.className = "adm-job-def-card";
    card.dataset.origName = origName || "";
    card.innerHTML =
      '<div class="adm-job-def-head">' +
        '<span>Lỗi Job</span>' +
        '<button type="button" class="icon-rm-btn adm-rm-jdef" style="width:26px;height:26px;font-size:11px;" title="Xóa lỗi này khỏi cả Job">&#10005;</button>' +
      '</div>' +
      '<input type="text" class="input-ctrl adm-jdef-name" placeholder="Tên lỗi..." value="' + escapeHtml(name || "") + '" />' +
      '<input type="text" class="input-ctrl adm-jdef-part" placeholder="Part number (tùy chọn)..." value="' + escapeHtml(partNumber || "") + '" />';
    card.querySelector(".adm-rm-jdef").addEventListener("click", function () { card.remove(); });
    list.appendChild(card);
  }

  function addAdmPalletRow(palletNo, qty, origIdx) {
    const list = $("admEdPalletList");
    if (!list) return;
    const row = document.createElement("div");
    row.className = "admin-plt-row";
    row.style.gridTemplateColumns = "1fr 76px 32px 32px";
    row.dataset.origIdx = origIdx != null ? String(origIdx) : "-1";
    const canJumpDetail = origIdx != null && origIdx >= 0;
    row.innerHTML =
      '<input type="text" class="input-ctrl adm-plt-no-inp" placeholder="Mã Pallet" value="' + escapeHtml(palletNo || "") + '" />' +
      '<input type="number" inputmode="numeric" min="1" class="input-ctrl adm-plt-qty-inp" placeholder="SL" value="' + escapeHtml(qty || "") + '" />' +
      '<button type="button" class="icon-rm-btn adm-plt-detail-btn" style="' + (canJumpDetail ? 'color:#b45309;border-color:#fcd34d;background:#fffbeb;' : 'opacity:0.35;cursor:not-allowed;') + '" title="Sửa chi tiết Pallet này">&#9998;</button>' +
      '<button type="button" class="icon-rm-btn adm-plt-rm-btn" title="Xóa Pallet này">&#10005;</button>';
    row.querySelector(".adm-plt-qty-inp").addEventListener("input", updateAdmEditTicketTotals);
    row.querySelector(".adm-plt-detail-btn").addEventListener("click", function () {
      if (!canJumpDetail || !state.admTicketId) return;
      $("adminEditTicketModal").classList.remove("open");
      openAdminEditPalletModal(state.admTicketId, origIdx);
    });
    row.querySelector(".adm-plt-rm-btn").addEventListener("click", function () { row.remove(); updateAdmEditTicketTotals(); });
    list.appendChild(row);
  }

  function updateAdmEditTicketTotals() {
    const rows = Array.from(document.querySelectorAll("#admEdPalletList .admin-plt-row"));
    let sum = 0;
    rows.forEach(function (r) {
      const q = parseInt((r.querySelector(".adm-plt-qty-inp") && r.querySelector(".adm-plt-qty-inp").value) || "0", 10);
      if (!isNaN(q) && q > 0) sum += q;
    });
    if ($("admEdPalletCountTxt")) $("admEdPalletCountTxt").textContent = rows.length + " Pallet";
    if ($("admEdTotalQtyTxt")) $("admEdTotalQtyTxt").textContent = "Tổng: " + sum + " pcs";
  }

  async function saveAdminEditTicket() {
    const origT = state.tickets.find(function (x) { return String(x.id) === String(state.admTicketId); });
    const errEl = $("admEditTicketErr");
    if (!origT) return;
    if (errEl) { errEl.textContent = ""; errEl.classList.remove("show"); }

    const model = String(($("admEdModel") && $("admEdModel").value) || "").trim();
    const job = cleanJobStr(($("admEdJob") && $("admEdJob").value) || "");
    if (!model || !job) {
      if (errEl) { errEl.textContent = "Model và Job không được để trống."; errEl.classList.add("show"); }
      return;
    }

    const pltRows = Array.from(document.querySelectorAll("#admEdPalletList .admin-plt-row"));
    if (pltRows.length === 0) {
      if (errEl) { errEl.textContent = "Phải có ít nhất 1 Pallet."; errEl.classList.add("show"); }
      return;
    }

    const jobDefs = Array.from(document.querySelectorAll("#admEdJobDefList .adm-job-def-card")).map(function (card) {
      return {
        origName: String(card.dataset.origName || "").trim(),
        origKey: normDefKey(card.dataset.origName || ""),
        name: String((card.querySelector(".adm-jdef-name") && card.querySelector(".adm-jdef-name").value) || "").trim(),
        partNumber: String((card.querySelector(".adm-jdef-part") && card.querySelector(".adm-jdef-part").value) || "").trim()
      };
    }).filter(function (d) { return d.name; });

    const keptOrigKeys = {};
    jobDefs.forEach(function (jd) { if (jd.origKey) keptOrigKeys[jd.origKey] = true; });
    const deletedOrigKeys = (state.admOrigJobDefKeys || []).filter(function (k) { return !keptOrigKeys[k]; });

    const t = JSON.parse(JSON.stringify(origT));
    t.line = ($("admEdLine") && $("admEdLine").value) || t.line;
    t.shift = ($("admEdShift") && $("admEdShift").value) || t.shift;
    t.model = model;
    t.job = job;
    t.product = String(($("admEdProduct") && $("admEdProduct").value) || "").trim();
    t.bu = String(($("admEdBu") && $("admEdBu").value) || "").trim();
    t.sup = ($("admEdSup") && $("admEdSup").value) || t.sup;
    t.onholdDate = ($("admEdDate") && $("admEdDate").value) || t.onholdDate;
    const manualFinish = String(($("admEdFinishDate") && $("admEdFinishDate").value) || "").trim();
    t.dateFinish = manualFinish;
    if (manualFinish) t.keepManualFinish = true;
    t.ipqcFollowClose = String(($("admEdIpqcFollow") && $("admEdIpqcFollow").value) || "").trim();
    t.category = ($("admEdCategory") && $("admEdCategory").value) || t.category;
    t.pic = ($("admEdPic") && $("admEdPic").value) || t.pic;
    t.action = ($("admEdAction") && $("admEdAction").value) || t.action;
    if ($("admEdCreatedAt")) t.createdAt = String($("admEdCreatedAt").value || "").trim() || t.createdAt;
    if ($("admEdCreatedBy")) t.createdBy = String($("admEdCreatedBy").value || "").trim();
    if ($("admEdLotFile")) t.lotFileName = String($("admEdLotFile").value || "").trim();
    if ($("admEdEvidenceUrl")) t.evidenceFolderUrl = String($("admEdEvidenceUrl").value || "").trim();
    if ($("admEdOnholdSys")) t.onholdSystem = Boolean($("admEdOnholdSys").checked);

    const oldPallets = t.pallets || [];
    const newPallets = [];
    const isShortage = String(t.category || "").toLowerCase().indexOf("shortage") !== -1;

    for (let i = 0; i < pltRows.length; i++) {
      const r = pltRows[i];
      const origIdx = parseInt(r.dataset.origIdx, 10);
      const pNo = String((r.querySelector(".adm-plt-no-inp") && r.querySelector(".adm-plt-no-inp").value) || "").trim().toUpperCase();
      const pQty = parseInt((r.querySelector(".adm-plt-qty-inp") && r.querySelector(".adm-plt-qty-inp").value) || "0", 10);
      if (!pNo || isNaN(pQty) || pQty <= 0) {
        if (errEl) { errEl.textContent = "Mã Pallet và SL phải hợp lệ (> 0)."; errEl.classList.add("show"); }
        return;
      }

      if (origIdx >= 0 && oldPallets[origIdx]) {
        const p = oldPallets[origIdx];
        const prevQty = Number(p.totalQty || 0);
        p.palletNo = pNo;
        p.job = job;
        p.totalQty = pQty;

        if (deletedOrigKeys.length > 0) {
          p.defects = (p.defects || []).filter(function (d) {
            return d.isNew || deletedOrigKeys.indexOf(normDefKey(d.name)) === -1;
          });
        }

        if (prevQty !== pQty) {
          (p.defects || []).forEach(function (d) {
            if (!d.isNew && !d.isPartialShortage && !d.isSplit) {
              if (Number(d.initialQty || 0) === prevQty || Number(d.initialQty || 0) > pQty) {
                d.initialQty = pQty;
              }
              if (Number(d.okQty || 0) > d.initialQty) d.okQty = d.initialQty;
            }
          });
        }

        jobDefs.forEach(function (jd) {
          if (jd.origKey) {
            (p.defects || []).forEach(function (d) {
              if (!d.isNew && normDefKey(d.name) === jd.origKey) {
                d.name = jd.name;
                d.partNumber = jd.partNumber;
              }
            });
          } else {
            const exists = (p.defects || []).some(function (d) { return normDefKey(d.name) === normDefKey(jd.name); });
            if (!exists) {
              p.defects.push({
                id: genDefId("dadm"),
                name: jd.name, partNumber: jd.partNumber, issueCategory: t.category,
                workflowType: isShortage ? "SHORTAGE" : "QUALITY",
                isNew: false, isAdded: true, isSplit: false,
                initialQty: pQty, okQty: 0, sortOkQty: 0, ngFoundQty: 0, ngReworkedQty: 0, ngSplitOutQty: 0,
                ngSnRecords: [], snList: [], status: "", addedDate: nowDateTimeIso(), addedBy: getActorLabel(), logs: []
              });
            }
          }
        });

        deduplicatePalletDefects(p);
        if (!p.defects || p.defects.length === 0) {
          if (errEl) { errEl.textContent = "Pallet " + p.palletNo + " phải còn ít nhất 1 lỗi."; errEl.classList.add("show"); }
          return;
        }
        newPallets.push(p);
      } else {
        if (jobDefs.length === 0) {
          if (errEl) { errEl.textContent = "Vui lòng nhập ít nhất 1 lỗi cho Pallet mới."; errEl.classList.add("show"); }
          return;
        }
        newPallets.push({
          palletNo: pNo, job: job, totalQty: pQty,
          palletRole: "NORMAL", isSplitNewPallet: false, shortfallQty: 0, splitLogs: [],
          defects: jobDefs.map(function (jd) {
            return {
              id: genDefId("dadm"),
              name: jd.name, partNumber: jd.partNumber, issueCategory: t.category,
              workflowType: isShortage ? "SHORTAGE" : "QUALITY",
              isNew: false, isAdded: true, isSplit: false,
              initialQty: pQty, okQty: 0, sortOkQty: 0, ngFoundQty: 0, ngReworkedQty: 0, ngSplitOutQty: 0,
              ngSnRecords: [], snList: [], status: "", addedDate: nowDateTimeIso(), addedBy: getActorLabel(), logs: []
            };
          })
        });
      }
    }

    t.pallets = newPallets;
    t.updatedAt = new Date().toISOString();
    t.updatedBy = getActorLabel();

    const btnSave = $("btnSaveAdmEditTicket");
    state.isBusySaving = true;
    if (btnSave) { btnSave.disabled = true; btnSave.textContent = "Đang lưu..."; }

    try {
      const res = await window.IPQC_API.postBridge({
        action: "ADMIN_EDIT_TICKET",
        empId: getCurrentEmpId(),
        actor: getActorLabel(),
        ticket: t,
        auditSummary: "Admin sửa hồ sơ #" + t.id
      });
      if (res && Array.isArray(res.tickets)) setTicketsAndPersist(res.tickets);
      $("adminEditTicketModal").classList.remove("open");
      renderAll();
      showToast("Admin đã lưu thay đổi hồ sơ #" + t.id);
    } catch (err) {
      if (errEl) { errEl.textContent = (err && err.message) || "Lỗi lưu Admin Edit"; errEl.classList.add("show"); }
    } finally {
      state.isBusySaving = false;
      if (btnSave) { btnSave.disabled = false; btnSave.textContent = "Lưu thay đổi"; }
    }
  }

  async function handleAdminDeleteTicket() {
    const t = state.tickets.find(function (x) { return String(x.id) === String(state.admTicketId); });
    if (!t) return;
    if (!confirm("Xác nhận XÓA hồ sơ " + t.model + " • Job " + cleanJobStr(t.job) + " (ID: " + t.id + ")?")) return;

    try {
      const res = await window.IPQC_API.postBridge({
        action: "ADMIN_DELETE_TICKET",
        empId: getCurrentEmpId(),
        actor: getActorLabel(),
        ticketId: t.id
      });
      if (res && Array.isArray(res.tickets)) setTicketsAndPersist(res.tickets);
      else setTicketsAndPersist(state.tickets.filter(function (x) { return String(x.id) !== String(t.id); }));
      $("adminEditTicketModal").classList.remove("open");
      $("ticketDetailModal").classList.remove("open");
      state.activeTicketId = null;
      renderAll();
      showToast("Đã xóa hồ sơ #" + t.id);
    } catch (err) {
      showToast("Lỗi xóa hồ sơ: " + (err && err.message ? err.message : err), 3500);
    }
  }

  // --- MODAL 9: ADMIN SỬA BẤT KỲ CHI TIẾT NÀO CỦA 1 PALLET (KỂ CẢ LOGS, SN, TRẠNG THÁI, ROLE, XÓA PALLET) ---
  function addAdmSplitLogRow(lg) {
    const list = $("admPltSplitLogsList");
    if (!list) return;
    const item = typeof lg === "string" ? { time: nowDateTimeIso(), user: getActorLabel(), detail: lg } : (lg || {});
    const row = document.createElement("div");
    row.className = "adm-log-row";
    row.innerHTML =
      '<div style="display:flex;gap:5px;align-items:center;">' +
        '<input type="text" class="input-ctrl adm-sl-time" style="flex:1;" placeholder="Thời gian" value="' + escapeHtml(item.time || nowDateTimeIso()) + '" />' +
        '<input type="text" class="input-ctrl adm-sl-user" style="flex:1;" placeholder="Người thực hiện" value="' + escapeHtml(item.user || getActorLabel()) + '" />' +
        '<button type="button" class="icon-rm-btn adm-sl-rm" style="width:28px;height:28px;font-size:11px;">&#10005;</button>' +
      '</div>' +
      '<input type="text" class="input-ctrl adm-sl-detail" placeholder="Nội dung tách / bù..." value="' + escapeHtml(item.detail || item.text || "") + '" />';
    row.querySelector(".adm-sl-rm").addEventListener("click", function () { row.remove(); });
    list.appendChild(row);
  }

  function addAdmDefLogRow(logsBox, lg) {
    const item = lg || {};
    const row = document.createElement("div");
    row.className = "adm-log-row";
    const modes = ["Sort_OK", "Sort_NG", "Rework_NG", "Shortage_RW", "Single", "Bulk", "Release", "SplitOut", "SplitIn", "CompOut", "CompIn", "NewDefect", "AdminEdit"];
    const curMode = String(item.mode || "Single");
    if (modes.indexOf(curMode) === -1) modes.unshift(curMode);

    row.innerHTML =
      '<div style="display:grid;grid-template-columns:1fr 72px 28px;gap:5px;align-items:center;">' +
        '<select class="select-ctrl adm-dlog-mode">' +
          modes.map(function (m) { return '<option value="' + escapeHtml(m) + '"' + (m === curMode ? " selected" : "") + '>' + escapeHtml(m) + '</option>'; }).join("") +
        '</select>' +
        '<input type="number" class="input-ctrl adm-dlog-qty" placeholder="SL" value="' + escapeHtml(item.qty != null ? item.qty : 0) + '" />' +
        '<button type="button" class="icon-rm-btn adm-dlog-rm" style="width:28px;height:28px;font-size:11px;">&#10005;</button>' +
      '</div>' +
      '<div class="form-grid-2" style="gap:5px;">' +
        '<input type="text" class="input-ctrl adm-dlog-time" placeholder="YYYY-MM-DD HH:mm" value="' + escapeHtml(item.time || nowDateTimeIso()) + '" />' +
        '<input type="text" class="input-ctrl adm-dlog-user" placeholder="Người thực hiện" value="' + escapeHtml(item.user || getActorLabel()) + '" />' +
      '</div>' +
      '<input type="text" class="input-ctrl adm-dlog-note" placeholder="Ghi chú..." value="' + escapeHtml(item.note || "") + '" />';
    row.querySelector(".adm-dlog-rm").addEventListener("click", function () { row.remove(); });
    logsBox.appendChild(row);
  }

  function openAdminEditPalletModal(ticketId, pltIdx) {
    if (!isCurrentUserAdmin()) return;
    const t = state.tickets.find(function (x) { return String(x.id) === String(ticketId); });
    const p = t && (t.pallets || [])[pltIdx];
    if (!t || !p) return;

    state.admPalletCtx = { ticketId: t.id, pltIdx: pltIdx };
    if ($("admEditPltTitle")) $("admEditPltTitle").textContent = "Admin Sửa Pallet " + p.palletNo;
    if ($("admEditPltErr")) { $("admEditPltErr").textContent = ""; $("admEditPltErr").classList.remove("show"); }
    if ($("admPltNo")) $("admPltNo").value = p.palletNo || "";
    if ($("admPltJob")) $("admPltJob").value = cleanJobStr(p.job || t.job);
    if ($("admPltQty")) $("admPltQty").value = Number(p.totalQty || 0);
    if ($("admPltRole")) $("admPltRole").value = p.palletRole === "NG_CONSOLIDATED" ? "NG_CONSOLIDATED" : "NORMAL";
    if ($("admPltShortfall")) $("admPltShortfall").value = Math.max(0, Number(p.shortfallQty || 0));
    if ($("admPltIsSplitNew")) $("admPltIsSplitNew").checked = Boolean(p.isSplitNewPallet);

    const listEl = $("admPltDefList");
    if (listEl) {
      listEl.innerHTML = "";
      (p.defects || []).forEach(function (d, idx) { addAdmPalletDefectCard(d, idx); });
    }

    const slEl = $("admPltSplitLogsList");
    if (slEl) {
      slEl.innerHTML = "";
      (p.splitLogs || []).forEach(function (lg) { addAdmSplitLogRow(lg); });
    }

    if ($("btnAdmDeletePallet")) {
      $("btnAdmDeletePallet").style.display = (t.pallets || []).length > 1 ? "inline-flex" : "none";
    }
    $("adminEditPalletModal").classList.add("open");
  }

  function addAdmPalletDefectCard(def, origIdx) {
    const list = $("admPltDefList");
    if (!list) return;
    const d = def || {};
    const card = document.createElement("div");
    card.className = "admin-def-card";
    card.dataset.origIdx = origIdx != null ? String(origIdx) : "-1";

    const snText = (Array.isArray(d.ngSnRecords) && d.ngSnRecords.length > 0)
      ? d.ngSnRecords.map(function (r) { return r.sn + (r.status ? (":" + r.status) : ""); }).join(", ")
      : ((d.snList || []).join(", "));

    const curStatus = String(d.status || "");
    const curWf = String(d.workflowType || "");
    const logs = Array.isArray(d.logs) ? d.logs : [];

    card.innerHTML =
      '<div class="admin-def-head">' +
        '<span>Lỗi Pallet' + (d.isNew ? ' (Phát sinh)' : (d.isSplit ? ' (Tách NG)' : '')) + '</span>' +
        '<button type="button" class="icon-rm-btn adm-pdef-rm" style="width:26px;height:26px;font-size:11px;" title="Xóa lỗi này">&#10005;</button>' +
      '</div>' +
      '<input type="text" class="input-ctrl adm-pdef-name" placeholder="Tên lỗi..." value="' + escapeHtml(d.name || "") + '" />' +
      '<div class="admin-grid-3">' +
        '<div><label class="pair-sub-label">Part No</label><input type="text" class="input-ctrl adm-pdef-part" value="' + escapeHtml(d.partNumber || "") + '" /></div>' +
        '<div><label class="pair-sub-label">Trạng thái</label>' +
          '<select class="select-ctrl adm-pdef-status" style="height:41px;font-size:12.5px;">' +
            '<option value=""' + (curStatus === "" ? " selected" : "") + '>Mở / Theo SL</option>' +
            '<option value="Release"' + (curStatus === "Release" ? " selected" : "") + '>Release</option>' +
            '<option value="Done"' + (curStatus === "Done" ? " selected" : "") + '>Ép Done</option>' +
          '</select>' +
        '</div>' +
        '<div><label class="pair-sub-label">Quy trình</label>' +
          '<select class="select-ctrl adm-pdef-wf" style="height:41px;font-size:12px;">' +
            '<option value=""' + (curWf === "" ? " selected" : "") + '>Tự động</option>' +
            '<option value="QUALITY"' + (curWf === "QUALITY" ? " selected" : "") + '>Sort -> RW NG</option>' +
            '<option value="SHORTAGE"' + (curWf === "SHORTAGE" ? " selected" : "") + '>Shortage 100%</option>' +
            '<option value="NG_ONLY"' + (curWf === "NG_ONLY" ? " selected" : "") + '>Chỉ RW NG</option>' +
          '</select>' +
        '</div>' +
      '</div>' +
      '<div class="admin-grid-3">' +
        '<div><label class="pair-sub-label">Initial</label><input type="number" class="input-ctrl adm-pdef-init" value="' + escapeHtml(d.initialQty != null ? d.initialQty : "") + '" /></div>' +
        '<div><label class="pair-sub-label">OK Qty</label><input type="number" class="input-ctrl adm-pdef-ok" value="' + escapeHtml(d.okQty != null ? d.okQty : 0) + '" /></div>' +
        '<div><label class="pair-sub-label">Sort OK</label><input type="number" class="input-ctrl adm-pdef-sortok" value="' + escapeHtml(d.sortOkQty != null ? d.sortOkQty : 0) + '" /></div>' +
      '</div>' +
      '<div class="admin-grid-3">' +
        '<div><label class="pair-sub-label">NG Found</label><input type="number" class="input-ctrl adm-pdef-ngfound" value="' + escapeHtml(d.ngFoundQty != null ? d.ngFoundQty : 0) + '" /></div>' +
        '<div><label class="pair-sub-label">NG Reworked</label><input type="number" class="input-ctrl adm-pdef-ngrw" value="' + escapeHtml(d.ngReworkedQty != null ? d.ngReworkedQty : 0) + '" /></div>' +
        '<div><label class="pair-sub-label">NG SplitOut</label><input type="number" class="input-ctrl adm-pdef-ngsplit" value="' + escapeHtml(d.ngSplitOutQty != null ? d.ngSplitOutQty : 0) + '" /></div>' +
      '</div>' +
      '<div class="admin-grid-3">' +
        '<div><label class="pair-sub-label">Ngày lỗi</label><input type="date" class="input-ctrl adm-pdef-date" style="font-size:11.5px;padding:0 6px;" value="' + escapeHtml(String(d.issueDate || "").slice(0, 10)) + '" /></div>' +
        '<div><label class="pair-sub-label">Ca lỗi</label>' +
          '<select class="select-ctrl adm-pdef-shift" style="height:41px;font-size:12.5px;">' +
            '<option value=""' + (!d.issueShift ? " selected" : "") + '>Theo Job</option>' +
            '<option value="Day"' + (d.issueShift === "Day" ? " selected" : "") + '>Day</option>' +
            '<option value="Night"' + (d.issueShift === "Night" ? " selected" : "") + '>Night</option>' +
          '</select>' +
        '</div>' +
        '<div><label class="pair-sub-label">Người thêm</label><input type="text" class="input-ctrl adm-pdef-by" value="' + escapeHtml(d.addedBy || "") + '" /></div>' +
      '</div>' +
      '<div class="adm-flag-row">' +
        '<label><input type="checkbox" class="adm-pdef-isnew"' + (d.isNew ? " checked" : "") + ' /> Phát sinh</label>' +
        '<label><input type="checkbox" class="adm-pdef-issplit"' + (d.isSplit ? " checked" : "") + ' /> Tách NG</label>' +
        '<label><input type="checkbox" class="adm-pdef-ispartial"' + (d.isPartialShortage ? " checked" : "") + ' /> Thiếu lẻ</label>' +
      '</div>' +
      '<div>' +
        '<label class="pair-sub-label">SN &amp; Trạng thái (VD: 501:PENDING, 502:REWORKED hoặc 501, 502)</label>' +
        '<input type="text" class="input-ctrl adm-pdef-sns" value="' + escapeHtml(snText) + '" />' +
      '</div>' +
      '<details class="adm-log-details">' +
        '<summary>Lịch sử thao tác (' + logs.length + ' dòng) — bấm để sửa / xóa</summary>' +
        '<div class="adm-dlogs-box"></div>' +
        '<button type="button" class="link-add-sn-btn adm-dlog-add" style="margin-top:6px;">+ Thêm dòng log</button>' +
      '</details>';

    const logsBox = card.querySelector(".adm-dlogs-box");
    logs.forEach(function (lg) { addAdmDefLogRow(logsBox, lg); });
    card.querySelector(".adm-dlog-add").addEventListener("click", function () { addAdmDefLogRow(logsBox, {}); });
    card.querySelector(".adm-pdef-rm").addEventListener("click", function () { card.remove(); });
    list.appendChild(card);
  }

  function parseAdminSnInput(rawText, defaultStatus) {
    const records = [];
    const snList = [];
    const seen = {};
    String(rawText || "").split(/[\r\n,;]+/).forEach(function (tok) {
      const clean = tok.trim();
      if (!clean) return;
      const parts = clean.split(":");
      const sn = String(parts[0] || "").trim();
      const st = parts[1] ? String(parts[1]).trim().toUpperCase() : (defaultStatus || "PENDING");
      if (!sn) return;
      const k = sn.toUpperCase();
      if (!seen[k]) {
        seen[k] = true;
        snList.push(sn);
        records.push({ sn: sn, status: st });
      }
    });
    return { snList: snList, ngSnRecords: records };
  }

  async function saveAdminEditPallet() {
    const ctx = state.admPalletCtx;
    if (!ctx) return;
    const origT = state.tickets.find(function (x) { return String(x.id) === String(ctx.ticketId); });
    const origP = origT && (origT.pallets || [])[ctx.pltIdx];
    const errEl = $("admEditPltErr");
    if (!origT || !origP) return;
    if (errEl) { errEl.textContent = ""; errEl.classList.remove("show"); }

    const pNo = String(($("admPltNo") && $("admPltNo").value) || "").trim().toUpperCase();
    const pJob = cleanJobStr(($("admPltJob") && $("admPltJob").value) || origT.job);
    const pQty = parseInt(($("admPltQty") && $("admPltQty").value) || "0", 10);

    if (!pNo || isNaN(pQty) || pQty <= 0) {
      if (errEl) { errEl.textContent = "Mã Pallet và SL Pallet phải hợp lệ (> 0)."; errEl.classList.add("show"); }
      return;
    }

    const t = JSON.parse(JSON.stringify(origT));
    const p = t.pallets[ctx.pltIdx];
    const cards = Array.from(document.querySelectorAll("#admPltDefList .admin-def-card"));
    const oldDefs = p.defects || [];
    const newDefs = [];
    const isShortage = String(t.category || "").toLowerCase().indexOf("shortage") !== -1;

    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      const origIdx = parseInt(c.dataset.origIdx, 10);
      const name = String((c.querySelector(".adm-pdef-name") && c.querySelector(".adm-pdef-name").value) || "").trim();
      if (!name) continue;

      const part = String((c.querySelector(".adm-pdef-part") && c.querySelector(".adm-pdef-part").value) || "").trim();
      const statusVal = String((c.querySelector(".adm-pdef-status") && c.querySelector(".adm-pdef-status").value) || "");
      const wfVal = String((c.querySelector(".adm-pdef-wf") && c.querySelector(".adm-pdef-wf").value) || "");
      const initQ = Math.max(1, parseInt((c.querySelector(".adm-pdef-init") && c.querySelector(".adm-pdef-init").value) || pQty, 10) || pQty);
      let okQ = Math.min(initQ, Math.max(0, parseInt((c.querySelector(".adm-pdef-ok") && c.querySelector(".adm-pdef-ok").value) || "0", 10) || 0));
      if (statusVal === "Release" || statusVal === "Done") okQ = initQ;

      const sortOkQ = Math.max(0, parseInt((c.querySelector(".adm-pdef-sortok") && c.querySelector(".adm-pdef-sortok").value) || "0", 10) || 0);
      const ngFoundQ = Math.max(0, parseInt((c.querySelector(".adm-pdef-ngfound") && c.querySelector(".adm-pdef-ngfound").value) || "0", 10) || 0);
      const ngRwQ = Math.max(0, parseInt((c.querySelector(".adm-pdef-ngrw") && c.querySelector(".adm-pdef-ngrw").value) || "0", 10) || 0);
      const ngSplitQ = Math.max(0, parseInt((c.querySelector(".adm-pdef-ngsplit") && c.querySelector(".adm-pdef-ngsplit").value) || "0", 10) || 0);

      const issueDate = String((c.querySelector(".adm-pdef-date") && c.querySelector(".adm-pdef-date").value) || "").trim();
      const issueShift = String((c.querySelector(".adm-pdef-shift") && c.querySelector(".adm-pdef-shift").value) || "").trim();
      const addedBy = String((c.querySelector(".adm-pdef-by") && c.querySelector(".adm-pdef-by").value) || "").trim();

      const isNewFlag = Boolean(c.querySelector(".adm-pdef-isnew") && c.querySelector(".adm-pdef-isnew").checked);
      const isSplitFlag = Boolean(c.querySelector(".adm-pdef-issplit") && c.querySelector(".adm-pdef-issplit").checked);
      const isPartialFlag = Boolean(c.querySelector(".adm-pdef-ispartial") && c.querySelector(".adm-pdef-ispartial").checked);

      const snParsed = parseAdminSnInput(
        (c.querySelector(".adm-pdef-sns") && c.querySelector(".adm-pdef-sns").value) || "",
        okQ >= initQ ? "REWORKED" : "PENDING"
      );

      const editedLogs = Array.from(c.querySelectorAll(".adm-dlogs-box .adm-log-row")).map(function (lr) {
        return {
          mode: (lr.querySelector(".adm-dlog-mode") && lr.querySelector(".adm-dlog-mode").value) || "Single",
          qty: parseInt((lr.querySelector(".adm-dlog-qty") && lr.querySelector(".adm-dlog-qty").value) || "0", 10) || 0,
          time: String((lr.querySelector(".adm-dlog-time") && lr.querySelector(".adm-dlog-time").value) || "").trim(),
          user: String((lr.querySelector(".adm-dlog-user") && lr.querySelector(".adm-dlog-user").value) || "").trim(),
          note: String((lr.querySelector(".adm-dlog-note") && lr.querySelector(".adm-dlog-note").value) || "").trim()
        };
      });

      const baseDef = (origIdx >= 0 && oldDefs[origIdx]) ? oldDefs[origIdx] : {
        id: genDefId("dadm"),
        issueCategory: t.category,
        addedDate: nowDateTimeIso()
      };

      baseDef.name = name;
      baseDef.partNumber = part;
      baseDef.status = statusVal === "Release" ? "Release" : "";
      baseDef.workflowType = wfVal || (isShortage ? "SHORTAGE" : (isNewFlag || isSplitFlag ? "NG_ONLY" : "QUALITY"));
      baseDef.isNew = isNewFlag;
      baseDef.isSplit = isSplitFlag;
      baseDef.isPartialShortage = isPartialFlag;
      baseDef.initialQty = initQ;
      baseDef.okQty = okQ;
      baseDef.sortOkQty = sortOkQ;
      baseDef.ngFoundQty = ngFoundQ;
      baseDef.ngReworkedQty = ngRwQ;
      baseDef.ngSplitOutQty = ngSplitQ;
      if (issueDate) baseDef.issueDate = issueDate;
      if (issueShift) baseDef.issueShift = issueShift;
      if (addedBy) baseDef.addedBy = addedBy;
      if (isNewFlag) {
        const curPs = getCurrentProdShift();
        if (!baseDef.addedDate) baseDef.addedDate = nowDateTimeIso();
        if (!baseDef.issueDate) baseDef.issueDate = curPs.prodDate;
        if (!baseDef.issueShift) baseDef.issueShift = curPs.shift;
      }
      baseDef.snList = snParsed.snList;
      baseDef.ngSnRecords = snParsed.ngSnRecords;
      baseDef.logs = editedLogs;
      newDefs.push(baseDef);
    }

    if (newDefs.length === 0) {
      if (errEl) { errEl.textContent = "Pallet phải có ít nhất 1 lỗi."; errEl.classList.add("show"); }
      return;
    }

    p.palletNo = pNo;
    p.job = pJob;
    p.totalQty = pQty;
    if ($("admPltRole")) p.palletRole = $("admPltRole").value || "NORMAL";
    if ($("admPltShortfall")) p.shortfallQty = Math.max(0, parseInt($("admPltShortfall").value || "0", 10) || 0);
    if ($("admPltIsSplitNew")) p.isSplitNewPallet = Boolean($("admPltIsSplitNew").checked);
    p.defects = newDefs;
    deduplicatePalletDefects(p);
    if ($("admPltSplitLogsList")) {
      p.splitLogs = Array.from(document.querySelectorAll("#admPltSplitLogsList .adm-log-row")).map(function (lr) {
        return {
          time: String((lr.querySelector(".adm-sl-time") && lr.querySelector(".adm-sl-time").value) || "").trim(),
          user: String((lr.querySelector(".adm-sl-user") && lr.querySelector(".adm-sl-user").value) || "").trim(),
          detail: String((lr.querySelector(".adm-sl-detail") && lr.querySelector(".adm-sl-detail").value) || "").trim()
        };
      }).filter(function (x) { return x.detail; });
    }

    finalizeTicketCompletionMeta(t, getActorLabel(), getCurrentProdShift().prodDate);
    t.updatedAt = new Date().toISOString();
    t.updatedBy = getActorLabel();

    const btnSave = $("btnSaveAdmEditPlt");
    state.isBusySaving = true;
    if (btnSave) { btnSave.disabled = true; btnSave.textContent = "Đang lưu..."; }

    try {
      const res = await window.IPQC_API.postBridge({
        action: "ADMIN_EDIT_TICKET",
        empId: getCurrentEmpId(),
        actor: getActorLabel(),
        ticket: t,
        auditSummary: "Admin sửa chi tiết Pallet " + p.palletNo
      });
      if (res && Array.isArray(res.tickets)) setTicketsAndPersist(res.tickets);
      $("adminEditPalletModal").classList.remove("open");
      renderAll();
      showToast("Admin đã lưu chi tiết Pallet " + p.palletNo);
    } catch (err) {
      if (errEl) { errEl.textContent = (err && err.message) || "Lỗi lưu chi tiết Pallet"; errEl.classList.add("show"); }
    } finally {
      state.isBusySaving = false;
      if (btnSave) { btnSave.disabled = false; btnSave.textContent = "Lưu chi tiết Pallet"; }
    }
  }

  async function handleAdminDeletePallet() {
    const ctx = state.admPalletCtx;
    if (!ctx) return;
    const origT = state.tickets.find(function (x) { return String(x.id) === String(ctx.ticketId); });
    const origP = origT && (origT.pallets || [])[ctx.pltIdx];
    if (!origT || !origP) return;
    if ((origT.pallets || []).length <= 1) {
      showToast("Hồ sơ chỉ còn 1 Pallet — hãy dùng chức năng Xóa hồ sơ.");
      return;
    }
    if (!confirm("Xác nhận XÓA Pallet " + origP.palletNo + " khỏi hồ sơ " + origT.model + " • Job " + cleanJobStr(origT.job) + "?")) return;

    const t = JSON.parse(JSON.stringify(origT));
    t.pallets.splice(ctx.pltIdx, 1);
    finalizeTicketCompletionMeta(t, getActorLabel(), getCurrentProdShift().prodDate);
    t.updatedAt = new Date().toISOString();
    t.updatedBy = getActorLabel();

    try {
      const res = await window.IPQC_API.postBridge({
        action: "ADMIN_EDIT_TICKET",
        empId: getCurrentEmpId(),
        actor: getActorLabel(),
        ticket: t,
        auditSummary: "Admin xóa Pallet " + origP.palletNo
      });
      if (res && Array.isArray(res.tickets)) setTicketsAndPersist(res.tickets);
      $("adminEditPalletModal").classList.remove("open");
      state.activePalletIdx = null;
      renderAll();
      showToast("Đã xóa Pallet " + origP.palletNo);
    } catch (err) {
      showToast("Lỗi xóa Pallet: " + (err && err.message ? err.message : err), 3500);
    }
  }

  // --- MODAL 11: ADMIN SỬA / ĐỔI TÊN LỖI & GỠ PART NUMBER HÀNG LOẠT ---
  function getAllUniqueDefectNames() {
    const map = {};
    const list = [];
    (state.tickets || []).forEach(function (t) {
      (t.pallets || []).forEach(function (p) {
        (p.defects || []).forEach(function (d) {
          const dn = String(d.name || "").trim();
          const dk = normDefKey(dn);
          if (dk && !map[dk]) { map[dk] = dn; list.push(dn); }
        });
      });
    });
    return list.sort(function (a, b) { return a.localeCompare(b, "vi"); });
  }

  function openAdminBulkDefectModal(scopeTicketIds) {
    if (!isCurrentUserAdmin()) return;
    const scopeList = Array.isArray(scopeTicketIds) && scopeTicketIds.length > 0
      ? state.tickets.filter(function (t) { return scopeTicketIds.indexOf(t.id) !== -1; })
      : state.tickets.slice();
    state.admBulkScopeIds = scopeList.map(function (t) { return t.id; });

    if ($("admBulkDefErr")) { $("admBulkDefErr").textContent = ""; $("admBulkDefErr").classList.remove("show"); }
    if ($("admBulkDefAction")) $("admBulkDefAction").value = "UPDATE";
    if ($("admBulkUpdateFields")) $("admBulkUpdateFields").style.display = "block";
    if ($("admBulkDefNewName")) $("admBulkDefNewName").value = "";
    if ($("admBulkPartMode")) $("admBulkPartMode").value = "KEEP";
    if ($("admBulkNewPartWrap")) $("admBulkNewPartWrap").style.display = "none";
    if ($("admBulkNewPart")) $("admBulkNewPart").value = "";

    const defSet = {};
    const defNames = [];
    scopeList.forEach(function (t) {
      (t.pallets || []).forEach(function (p) {
        (p.defects || []).forEach(function (d) {
          const dn = String(d.name || "").trim();
          const dk = normDefKey(dn);
          if (dk && !defSet[dk]) { defSet[dk] = dn; defNames.push(dn); }
        });
      });
    });
    defNames.sort(function (a, b) { return a.localeCompare(b, "vi"); });

    const sel = $("admBulkDefSelect");
    if (sel) {
      sel.innerHTML = defNames.map(function (n) {
        return '<option value="' + escapeHtml(n) + '">' + escapeHtml(n) + '</option>';
      }).join("");
    }
    renderAdmBulkTicketChecklist();
    $("adminBulkDefectModal").classList.add("open");
  }

  function renderAdmBulkTicketChecklist() {
    const selName = String(($("admBulkDefSelect") && $("admBulkDefSelect").value) || "").trim();
    const selKey = normDefKey(selName);
    const listEl = $("admBulkTicketList");
    const countEl = $("admBulkTicketCountLbl");
    if (!listEl) return;

    const matching = state.tickets.filter(function (t) {
      if (state.admBulkScopeIds && state.admBulkScopeIds.indexOf(t.id) === -1) return false;
      return (t.pallets || []).some(function (p) {
        return (p.defects || []).some(function (d) { return normDefKey(d.name) === selKey; });
      });
    });

    if (countEl) countEl.textContent = matching.length + " hồ sơ";
    if ($("chkAdmBulkAllTickets")) $("chkAdmBulkAllTickets").checked = true;

    listEl.innerHTML = matching.map(function (t) {
      return (
        '<label class="adm-bulk-ticket-row">' +
          '<span class="adm-bulk-ticket-left">' +
            '<input type="checkbox" class="adm-bulk-t-chk" value="' + escapeHtml(t.id) + '" checked />' +
            '<span><strong>' + escapeHtml(t.model) + '</strong> &bull; Job ' + escapeHtml(cleanJobStr(t.job)) + '</span>' +
          '</span>' +
          '<span style="font-size:11px;color:var(--text-sub);">' + escapeHtml(String(t.onholdDate || "").slice(0, 10)) + '</span>' +
        '</label>'
      );
    }).join("") || '<div class="empty-state" style="padding:12px;">Không có hồ sơ nào chứa lỗi này.</div>';
  }

  async function confirmAdminBulkDefectSubmit() {
    const oldName = String(($("admBulkDefSelect") && $("admBulkDefSelect").value) || "").trim();
    const mode = ($("admBulkDefAction") && $("admBulkDefAction").value) || "UPDATE";
    const newName = String(($("admBulkDefNewName") && $("admBulkDefNewName").value) || "").trim();
    const partMode = ($("admBulkPartMode") && $("admBulkPartMode").value) || "KEEP";
    const newPart = String(($("admBulkNewPart") && $("admBulkNewPart").value) || "").trim();
    const errEl = $("admBulkDefErr");

    const checkedIds = Array.from(document.querySelectorAll("#admBulkTicketList .adm-bulk-t-chk:checked")).map(function (c) { return c.value; });
    if (!oldName || checkedIds.length === 0) {
      if (errEl) { errEl.textContent = "Vui lòng chọn lỗi và ít nhất 1 hồ sơ."; errEl.classList.add("show"); }
      return;
    }

    try {
      const res = await window.IPQC_API.postBridge({
        action: "ADMIN_BULK_UPDATE_DEFECTS",
        empId: getCurrentEmpId(),
        actor: getActorLabel(),
        oldDefectName: oldName,
        mode: mode,
        newDefectName: newName,
        partMode: partMode,
        newPartNumber: newPart,
        ticketIds: checkedIds
      });
      if (res && Array.isArray(res.tickets)) setTicketsAndPersist(res.tickets);
      $("adminBulkDefectModal").classList.remove("open");
      renderAll();
      showToast((res && res.summary) || "Đã cập nhật lỗi hàng loạt thành công!");
    } catch (err) {
      if (errEl) { errEl.textContent = (err && err.message) || "Lỗi cập nhật hàng loạt"; errEl.classList.add("show"); }
    }
  }

  // ===========================================================================
  // 17. GẮN TOÀN BỘ SỰ KIỆN & KHỞI ĐỘNG ỨNG DỤNG
  // ===========================================================================
  function bindAllEvents() {
    // --- Header & Login ---
    if ($("btnLogout")) $("btnLogout").addEventListener("click", handleLogout);
    if ($("loginEmpId")) $("loginEmpId").addEventListener("input", function (e) { lookupEmployeeById(e.target.value); });
    if ($("btnToggleLoginPass") && $("loginPassword")) {
      $("btnToggleLoginPass").addEventListener("click", function () {
        $("loginPassword").type = $("loginPassword").type === "password" ? "text" : "password";
      });
    }
    if ($("btnLoginSubmit")) $("btnLoginSubmit").addEventListener("click", handleLoginSubmit);
    if ($("loginPassword")) $("loginPassword").addEventListener("keydown", function (e) { if (e.key === "Enter") handleLoginSubmit(); });

    // --- Offline Retry & Quick Pull ---
    if ($("btnRetryQueue")) $("btnRetryQueue").addEventListener("click", function () { window.IPQC_API && window.IPQC_API.retryPendingQueue(false); });
    if ($("btnQuickPullDb")) $("btnQuickPullDb").addEventListener("click", function () { window.IPQC_API && window.IPQC_API.pullDatabaseFromSheets(false); });

    // --- Bottom Navigation ---
    if ($("bottomNav")) {
      $("bottomNav").addEventListener("click", function (ev) {
        const btn = ev.target.closest(".nav-btn");
        if (btn && btn.dataset.tab) switchTab(btn.dataset.tab);
      });
    }

    // --- Tab 1: Rework Search & Filter ---
    if ($("searchInput")) {
      $("searchInput").addEventListener("input", function (e) {
        state.searchQuery = e.target.value;
        if ($("btnClearSearch")) $("btnClearSearch").classList.toggle("show", state.searchQuery.trim().length > 0);
        renderMasterOverview();
        renderTicketList();
      });
    }
    if ($("btnClearSearch")) {
      $("btnClearSearch").addEventListener("click", function () {
        if ($("searchInput")) $("searchInput").value = "";
        state.searchQuery = "";
        $("btnClearSearch").classList.remove("show");
        renderMasterOverview();
        renderTicketList();
      });
    }
    if ($("filterPills")) {
      $("filterPills").addEventListener("click", function (ev) {
        const pill = ev.target.closest(".filter-pill");
        if (!pill) return;
        state.activeFilter = pill.dataset.filter || "OPEN";
        $("filterPills").querySelectorAll(".filter-pill").forEach(function (b) { b.classList.toggle("active", b === pill); });
        renderMasterOverview();
        renderTicketList();
      });
    }
    if ($("masterTableBody")) {
      $("masterTableBody").addEventListener("click", function (ev) {
        const tr = ev.target.closest("[data-open-ticket]");
        if (tr) openTicketDetailModal(tr.dataset.openTicket);
      });
    }
    if ($("ticketList")) {
      $("ticketList").addEventListener("click", function (ev) {
        const admBtn = ev.target.closest("[data-adm-quick-edit]");
        if (admBtn) { ev.stopPropagation(); openAdminEditTicketModal(admBtn.dataset.admQuickEdit); return; }
        const card = ev.target.closest("[data-open-ticket]");
        if (card) openTicketDetailModal(card.dataset.openTicket);
      });
    }
    if ($("btnOpenSearchBulkDef")) {
      $("btnOpenSearchBulkDef").addEventListener("click", function () {
        openAdminBulkDefectModal(getFilteredTickets().map(function (t) { return t.id; }));
      });
    }

    // --- Tab 2: Create New Onhold ---
    if ($("fModel")) $("fModel").addEventListener("input", updateCreateModelUI);
    if ($("openJobsHint")) {
      $("openJobsHint").addEventListener("click", function (ev) {
        const chip = ev.target.closest("[data-suggest-job]");
        if (!chip || !$("fJob")) return;
        const jCheck = validateSingleJob(chip.dataset.suggestJob);
        $("fJob").value = jCheck.ok ? jCheck.display : ("Job " + chip.dataset.suggestJob);
        syncClearButtonFor($("fJob"));
        validateCreateForm();
      });
    }
    if ($("fJob")) {
      $("fJob").addEventListener("input", validateCreateForm);
      $("fJob").addEventListener("blur", function () {
        const jCheck = validateSingleJob($("fJob").value);
        if (jCheck.ok && $("fJob").value !== jCheck.display) {
          $("fJob").value = jCheck.display;
          syncClearButtonFor($("fJob"));
        }
        validateCreateForm();
      });
    }
    if ($("fLine")) $("fLine").addEventListener("change", validateCreateForm);
    if ($("fShift")) $("fShift").addEventListener("change", validateCreateForm);
    if ($("fSup")) $("fSup").addEventListener("change", validateCreateForm);
    if ($("fPic")) $("fPic").addEventListener("change", validateCreateForm);
    if ($("fAction")) $("fAction").addEventListener("change", validateCreateForm);
    if ($("fPallets")) {
      $("fPallets").addEventListener("input", function () { rebuildPalletQtyChips("PALLETS"); });
      $("fPallets").addEventListener("blur", function () {
        const parsed = parsePalletRange($("fPallets").value);
        if (parsed.ok && parsed.formatted && $("fPallets").value.trim() !== parsed.formatted) {
          $("fPallets").value = parsed.formatted;
          syncClearButtonFor($("fPallets"));
        }
        rebuildPalletQtyChips("PALLETS");
      });
    }
    if ($("fTotalQty")) $("fTotalQty").addEventListener("input", function () { rebuildPalletQtyChips("TOTAL_QTY"); });
    if ($("fFullPltQty")) $("fFullPltQty").addEventListener("input", function () { rebuildPalletQtyChips("FULL_PLT_QTY"); });
    if ($("fCategory")) $("fCategory").addEventListener("change", function () { rebuildCreateDefectRows(true); });
    if ($("btnAddDefectRow")) {
      $("btnAddDefectRow").addEventListener("click", function () {
        const list = $("defectInputList");
        if (list) list.appendChild(createDefectRowEl({}));
        validateCreateForm();
      });
    }
    if ($("chkOnholdSystem")) $("chkOnholdSystem").addEventListener("change", validateCreateForm);
    if ($("btnPickLotFiles") && $("fLotFiles")) {
      $("btnPickLotFiles").addEventListener("click", function () { $("fLotFiles").click(); });
      $("fLotFiles").addEventListener("change", function () {
        handlePhotoFilesSelected($("fLotFiles").files, $("lotFilesList"), state.lotPhotos, "Lot_Onhold", "LOT", validateCreateForm);
        $("fLotFiles").value = "";
      });
    }
    if ($("btnCreateTicket")) $("btnCreateTicket").addEventListener("click", function () { executeCreateTicket(false); });
    if ($("btnCloneSimilar")) {
      $("btnCloneSimilar").addEventListener("click", function () {
        resetCreateForm(true);
        showToast("Đã điền sẵn thông tin từ hồ sơ vừa tạo!");
      });
    }

    // Merge & Duplicate Modals
    if ($("btnCloseMerge")) $("btnCloseMerge").addEventListener("click", function () { $("mergeConfirmModal").classList.remove("open"); });
    if ($("btnCancelMerge")) $("btnCancelMerge").addEventListener("click", function () { $("mergeConfirmModal").classList.remove("open"); });
    if ($("btnConfirmMerge")) $("btnConfirmMerge").addEventListener("click", confirmMergeIntoExistingTicket);
    if ($("btnCloseDup")) $("btnCloseDup").addEventListener("click", function () { $("dupWarnModal").classList.remove("open"); });
    if ($("btnCancelDup")) $("btnCancelDup").addEventListener("click", function () { $("dupWarnModal").classList.remove("open"); });
    if ($("btnForceDupCreate")) {
      $("btnForceDupCreate").addEventListener("click", function () { $("dupWarnModal").classList.remove("open"); executeCreateTicket(true); });
    }

    // --- Modal 1: Ticket Detail ---
    if ($("btnCloseDetail")) $("btnCloseDetail").addEventListener("click", function () { $("ticketDetailModal").classList.remove("open"); });
    if ($("btnAdminEditTicket")) $("btnAdminEditTicket").addEventListener("click", function () { if (state.activeTicketId) openAdminEditTicketModal(state.activeTicketId); });
    if ($("btnDetailAdminRenameDef")) $("btnDetailAdminRenameDef").addEventListener("click", function () { if (state.activeTicketId) openAdminBulkDefectModal([state.activeTicketId]); });
    if ($("palletSearchInput")) {
      $("palletSearchInput").addEventListener("input", function (e) {
        state.palletSearchQuery = e.target.value;
        if ($("btnClearPalletSearch")) $("btnClearPalletSearch").classList.toggle("show", state.palletSearchQuery.trim().length > 0);
        renderTicketDetailModal();
      });
    }
    if ($("btnClearPalletSearch")) {
      $("btnClearPalletSearch").addEventListener("click", function () {
        if ($("palletSearchInput")) $("palletSearchInput").value = "";
        state.palletSearchQuery = "";
        $("btnClearPalletSearch").classList.remove("show");
        renderTicketDetailModal();
      });
    }
    if ($("palletStatusTabs")) {
      $("palletStatusTabs").addEventListener("click", function (ev) {
        const btn = ev.target.closest(".pallet-tab-btn");
        if (!btn) return;
        state.activePalletTab = btn.dataset.ptab || "OPEN";
        state.bulkRelMode = false;
        state.bulkRelSelected = {};
        if ($("chkBulkRelMode")) $("chkBulkRelMode").checked = false;
        renderTicketDetailModal();
      });
    }
    if ($("chkBulkRelMode")) {
      $("chkBulkRelMode").addEventListener("change", function (e) {
        state.bulkRelMode = e.target.checked;
        state.bulkRelSelected = {};
        if ($("chkBulkSelectAll")) $("chkBulkSelectAll").checked = false;
        renderTicketDetailModal();
      });
    }
    if ($("chkBulkSelectAll")) {
      $("chkBulkSelectAll").addEventListener("change", function (e) {
        const t = state.tickets.find(function (x) { return String(x.id) === String(state.activeTicketId); });
        if (!t) return;
        const scope = getDefectMatchedBulkScope(t);
        state.bulkRelSelected = {};
        if (e.target.checked && scope.allowed) {
          scope.matchedPallets.forEach(function (idx) { state.bulkRelSelected[idx] = true; });
        }
        renderTicketDetailModal();
      });
    }
    if ($("btnCancelBulkRel")) {
      $("btnCancelBulkRel").addEventListener("click", function () {
        state.bulkRelMode = false;
        state.bulkRelSelected = {};
        if ($("chkBulkRelMode")) $("chkBulkRelMode").checked = false;
        renderTicketDetailModal();
      });
    }
    if ($("btnExecBulkRel")) {
      $("btnExecBulkRel").addEventListener("click", function () {
        const t = state.tickets.find(function (x) { return String(x.id) === String(state.activeTicketId); });
        if (!t) return;
        const scope = getDefectMatchedBulkScope(t);
        if (!scope.allowed) {
          showToast("Chỉ cho phép Release nhiều Pallet khi tìm theo tên lỗi!");
          return;
        }
        const idxs = Object.keys(state.bulkRelSelected).filter(function (k) { return state.bulkRelSelected[k]; }).map(function (k) { return parseInt(k, 10); });
        if (idxs.length > 0 && state.activeTicketId) {
          openReleaseModal(state.activeTicketId, idxs, null, scope.matchedDefKeys);
        }
      });
    }

    if ($("detailModalBody")) {
      $("detailModalBody").addEventListener("click", function (ev) {
        const backBtn = ev.target.closest("#btnBackToPalletList");
        if (backBtn) { state.activePalletIdx = null; renderTicketDetailModal(); return; }

        const admEditPltBtn = ev.target.closest("[data-adm-edit-plt]");
        if (admEditPltBtn) {
          ev.stopPropagation();
          openAdminEditPalletModal(state.activeTicketId, parseInt(admEditPltBtn.dataset.admEditPlt, 10));
          return;
        }

        const bulkChk = ev.target.closest("[data-bulk-plt]");
        if (bulkChk) {
          ev.stopPropagation();
          state.bulkRelSelected[parseInt(bulkChk.dataset.bulkPlt, 10)] = bulkChk.checked;
          renderTicketDetailModal();
          return;
        }

        const pltActionBtn = ev.target.closest("[data-plt-action]");
        if (pltActionBtn) {
          const act = pltActionBtn.dataset.pltAction;
          if (act === "RELEASE_PALLET") openReleaseModal(state.activeTicketId, [state.activePalletIdx], null);
          else if (act === "BULK_SORT") openSortingModal(state.activeTicketId, state.activePalletIdx, 0, true);
          else if (act === "BULK_RW") openReworkModal(state.activeTicketId, state.activePalletIdx, 0, "BULK");
          else if (act === "OPEN_SPLIT") openSplitPalletModal(state.activeTicketId, state.activePalletIdx);
          else if (act === "OPEN_COMP") openCompensateOkModal(state.activeTicketId, state.activePalletIdx);
          else if (act === "ADMIN_EDIT_PALLET") openAdminEditPalletModal(state.activeTicketId, state.activePalletIdx);
          return;
        }

        const defActionBtn = ev.target.closest("[data-def-action]");
        if (defActionBtn) {
          const act = defActionBtn.dataset.defAction;
          const dIdx = parseInt(defActionBtn.dataset.defIdx, 10);
          if (act === "SORTING") openSortingModal(state.activeTicketId, state.activePalletIdx, dIdx, false);
          else if (act === "REWORK_NG") openReworkModal(state.activeTicketId, state.activePalletIdx, dIdx, "REWORK_NG");
          else if (act === "REWORK_SHORTAGE") openReworkModal(state.activeTicketId, state.activePalletIdx, dIdx, "SHORTAGE");
          else if (act === "RELEASE_DEF") openReleaseModal(state.activeTicketId, [state.activePalletIdx], dIdx);
          return;
        }

        const pltCard = ev.target.closest("[data-open-pallet]");
        if (pltCard) {
          const pIdx = parseInt(pltCard.dataset.openPallet, 10);
          if (state.bulkRelMode) {
            state.bulkRelSelected[pIdx] = !state.bulkRelSelected[pIdx];
            renderTicketDetailModal();
          } else {
            state.activePalletIdx = pIdx;
            renderTicketDetailModal();
          }
        }
      });
    }

    // --- Modal 2B: Sorting ---
    if ($("btnCloseSort")) $("btnCloseSort").addEventListener("click", function () { closeSortingModal(true); });
    if ($("btnSortFillAllOk")) {
      $("btnSortFillAllOk").addEventListener("click", function () {
        if (!state.sortCtx) return;
        if ($("sortOkQtyInput")) { $("sortOkQtyInput").value = state.sortCtx.maxUnsorted; syncClearButtonFor($("sortOkQtyInput")); }
        if ($("sortNgQtyInput")) { $("sortNgQtyInput").value = ""; syncClearButtonFor($("sortNgQtyInput")); }
        validateSortingModal();
      });
    }
    if ($("sortOkQtyInput")) $("sortOkQtyInput").addEventListener("input", validateSortingModal);
    if ($("sortNgQtyInput")) $("sortNgQtyInput").addEventListener("input", validateSortingModal);
    if ($("btnAddSortNgSn")) $("btnAddSortNgSn").addEventListener("click", function () { addSnInputRow($("sortNgSnList"), "", validateSortingModal); validateSortingModal(); });
    if ($("btnPickSortFiles") && $("sortEvidenceFiles")) {
      $("btnPickSortFiles").addEventListener("click", function () { $("sortEvidenceFiles").click(); });
      $("sortEvidenceFiles").addEventListener("change", function () {
        handlePhotoFilesSelected($("sortEvidenceFiles").files, $("sortFilesList"), state.sortPhotos, "Rework", "RW_SINGLE", validateSortingModal);
        $("sortEvidenceFiles").value = "";
      });
    }
    if ($("chkSortNewDefect")) {
      $("chkSortNewDefect").addEventListener("change", function (e) {
        if ($("sortNewDefPanel")) $("sortNewDefPanel").classList.toggle("open", e.target.checked);
        if (e.target.checked && state.sortNewDefClusters.length === 0) {
          addNewDefectCluster($("sortNewDefClustersList"), state.sortNewDefClusters, validateSortingModal);
        }
        validateSortingModal();
      });
    }
    if ($("btnAddSortNewDefCluster")) $("btnAddSortNewDefCluster").addEventListener("click", function () { addNewDefectCluster($("sortNewDefClustersList"), state.sortNewDefClusters, validateSortingModal); });
    if ($("btnConfirmSort")) $("btnConfirmSort").addEventListener("click", confirmSortingSubmit);

    // --- Modal 3: Rework ---
    if ($("btnCloseRw")) $("btnCloseRw").addEventListener("click", function () { closeReworkModal(true); });
    if ($("rwQtyInput")) $("rwQtyInput").addEventListener("input", validateReworkModal);
    if ($("btnFillMaxQty")) {
      $("btnFillMaxQty").addEventListener("click", function () {
        if (!state.rwCtx || !$("rwQtyInput")) return;
        $("rwQtyInput").value = state.rwCtx.maxQty;
        syncClearButtonFor($("rwQtyInput"));
        validateReworkModal();
      });
    }
    if ($("btnPickRwFiles") && $("rwEvidenceFiles")) {
      $("btnPickRwFiles").addEventListener("click", function () { $("rwEvidenceFiles").click(); });
      $("rwEvidenceFiles").addEventListener("change", function () {
        handlePhotoFilesSelected($("rwEvidenceFiles").files, $("rwFilesList"), state.rwPhotos, "Rework", "RW_SINGLE", validateReworkModal);
        $("rwEvidenceFiles").value = "";
      });
    }
    if ($("chkNewDefect")) {
      $("chkNewDefect").addEventListener("change", function (e) {
        if ($("newDefPanel")) $("newDefPanel").classList.toggle("open", e.target.checked);
        if (e.target.checked && state.rwNewDefClusters.length === 0) {
          addNewDefectCluster($("newDefClustersList"), state.rwNewDefClusters, validateReworkModal);
        }
        validateReworkModal();
      });
    }
    if ($("btnAddNewDefCluster")) $("btnAddNewDefCluster").addEventListener("click", function () { addNewDefectCluster($("newDefClustersList"), state.rwNewDefClusters, validateReworkModal); });
    if ($("btnConfirmRework")) $("btnConfirmRework").addEventListener("click", confirmReworkSubmit);

    // --- Modal 4: Release ---
    if ($("btnCloseRel")) $("btnCloseRel").addEventListener("click", function () { closeReleaseModal(true); });
    if ($("btnCancelRel")) $("btnCancelRel").addEventListener("click", function () { closeReleaseModal(true); });
    if ($("radRelSystem")) $("radRelSystem").addEventListener("change", validateReleaseModal);
    if ($("radRelPhysical")) $("radRelPhysical").addEventListener("change", validateReleaseModal);
    if ($("btnPickRelFiles") && $("relEvidenceFiles")) {
      $("btnPickRelFiles").addEventListener("click", function () { $("relEvidenceFiles").click(); });
      $("relEvidenceFiles").addEventListener("change", function () {
        handlePhotoFilesSelected($("relEvidenceFiles").files, $("relFilesList"), state.relPhotos, "Release", "RELEASE", validateReleaseModal);
        $("relEvidenceFiles").value = "";
      });
    }
    if ($("relReasonChips")) {
      $("relReasonChips").addEventListener("click", function (ev) {
        const chip = ev.target.closest("[data-reason]");
        if (chip && $("relNoteInput")) { $("relNoteInput").value = chip.dataset.reason; syncClearButtonFor($("relNoteInput")); }
      });
    }
    if ($("btnConfirmRel")) $("btnConfirmRel").addEventListener("click", confirmReleaseSubmit);

    // --- Modal 6: Split NG ---
    if ($("btnCloseSplit")) $("btnCloseSplit").addEventListener("click", function () { $("splitPalletModal").classList.remove("open"); });
    if ($("btnCancelSplit")) $("btnCancelSplit").addEventListener("click", function () { $("splitPalletModal").classList.remove("open"); });
    if ($("splitDestMode")) $("splitDestMode").addEventListener("change", validateSplitModal);
    if ($("splitTargetPallet")) $("splitTargetPallet").addEventListener("input", validateSplitModal);
    if ($("splitTargetJob")) $("splitTargetJob").addEventListener("input", validateSplitModal);
    if ($("chkSplitCompOk")) {
      $("chkSplitCompOk").addEventListener("change", function (e) {
        if ($("splitCompPanel")) $("splitCompPanel").style.display = e.target.checked ? "block" : "none";
        validateSplitModal();
      });
    }
    if ($("splitCompSrcType")) $("splitCompSrcType").addEventListener("change", validateSplitModal);
    if ($("splitCompPallet")) $("splitCompPallet").addEventListener("input", validateSplitModal);
    if ($("splitCompJob")) $("splitCompJob").addEventListener("input", validateSplitModal);
    if ($("btnAddSplitCompSn")) $("btnAddSplitCompSn").addEventListener("click", function () { addSnInputRow($("splitCompSnList"), "", validateSplitModal); validateSplitModal(); });
    if ($("btnConfirmSplit")) $("btnConfirmSplit").addEventListener("click", confirmSplitSubmit);

    attachSmoothPicker($("splitTargetPallet"), $("splitTargetJob"), $("splitDestPickerList"), function () {
      if (!state.splitCtx) return null;
      return {
        enabled: ($("splitDestMode") && $("splitDestMode").value) === "MERGE_EXISTING",
        model: state.splitCtx.model, sourceJob: state.splitCtx.sourceJob, sourcePltNo: state.splitCtx.sourcePltNo, mode: "SPLIT_DEST"
      };
    }, validateSplitModal);

    attachSmoothPicker($("splitCompPallet"), $("splitCompJob"), $("splitCompPickerList"), function () {
      if (!state.splitCtx) return null;
      return {
        enabled: ($("splitCompSrcType") && $("splitCompSrcType").value) === "ONHOLD_DB",
        model: state.splitCtx.model, sourceJob: state.splitCtx.sourceJob, sourcePltNo: state.splitCtx.sourcePltNo, mode: "COMP_SOURCE"
      };
    }, validateSplitModal);

    attachSmoothPicker($("compPltInput"), $("compJobInput"), $("compPickerList"), function () {
      if (!state.compCtx) return null;
      return {
        enabled: ($("compSourceType") && $("compSourceType").value) === "ONHOLD_DB",
        model: state.compCtx.model, sourceJob: state.compCtx.targetJob, sourcePltNo: state.compCtx.targetPltNo, mode: "COMP_SOURCE"
      };
    }, validateCompensateModal);

    // --- Modal 6B: Compensate OK ---
    if ($("btnCloseComp")) $("btnCloseComp").addEventListener("click", function () { $("compensateOkModal").classList.remove("open"); });
    if ($("btnCancelComp")) $("btnCancelComp").addEventListener("click", function () { $("compensateOkModal").classList.remove("open"); });
    if ($("compSourceType")) $("compSourceType").addEventListener("change", validateCompensateModal);
    if ($("compPltInput")) $("compPltInput").addEventListener("input", validateCompensateModal);
    if ($("compJobInput")) $("compJobInput").addEventListener("input", validateCompensateModal);
    if ($("btnAddCompSn")) $("btnAddCompSn").addEventListener("click", function () { addSnInputRow($("compSnList"), "", validateCompensateModal); validateCompensateModal(); });
    if ($("btnConfirmComp")) $("btnConfirmComp").addEventListener("click", confirmCompensateSubmit);

    // --- Tab 4: Admin Data & Config ---
    if ($("btnSaveBridge")) {
      $("btnSaveBridge").addEventListener("click", function () {
        window.IPQC_API.saveBridgeConfig({
          url: String(($("bridgeUrlInput") && $("bridgeUrlInput").value) || "").trim(),
          apiKey: String(($("bridgeApiKeyInput") && $("bridgeApiKeyInput").value) || "IPQC2026").trim()
        });
        showToast("Đã lưu cấu hình kết nối Sheets!");
      });
    }
    if ($("btnTestBridge")) $("btnTestBridge").addEventListener("click", handleTestBridge);
    if ($("btnPullFromSheets")) $("btnPullFromSheets").addEventListener("click", function () { window.IPQC_API.pullDatabaseFromSheets(false); });
    if ($("btnBackupNow")) {
      $("btnBackupNow").addEventListener("click", async function () {
        showToast("Đang tạo Backup & xuất file Excel...");
        try {
          const res = await window.IPQC_API.postBridge({ action: "BACKUP_NOW", actor: getActorLabel() });
          showToast("Đã sao lưu & xuất Excel: " + (res.excelFileName || "OK"), 3400);
        } catch (err) {
          showToast("Lỗi Backup: " + (err && err.message ? err.message : err), 3500);
        }
      });
    }
    if ($("btnSyncFromLogfile")) {
      $("btnSyncFromLogfile").addEventListener("click", async function () {
        if (!confirm("Đồng bộ ngược dữ liệu từ sheet Logfile_Full?")) return;
        try {
          const res = await window.IPQC_API.postBridge({ action: "SYNC_FROM_LOGFILE", empId: getCurrentEmpId(), actor: getActorLabel() });
          if (res && Array.isArray(res.tickets)) setTicketsAndPersist(res.tickets);
          renderAll();
          showToast("Đã đồng bộ " + (res.updatedCount || 0) + " hồ sơ từ Logfile_Full!");
        } catch (err) {
          showToast("Lỗi đồng bộ Logfile: " + (err && err.message ? err.message : err), 3500);
        }
      });
    }
    if ($("btnMergeDupJobs")) {
      $("btnMergeDupJobs").addEventListener("click", async function () {
        if (!confirm("Gộp các hồ sơ bị trùng Model + Job trên Database?")) return;
        try {
          const res = await window.IPQC_API.postBridge({ action: "ADMIN_MERGE_DUPLICATE_JOBS", empId: getCurrentEmpId(), actor: getActorLabel() });
          if (res && Array.isArray(res.tickets)) setTicketsAndPersist(res.tickets);
          renderAll();
          showToast("Đã gộp " + (res.mergedTickets || 0) + " phiếu trùng vào " + (res.mergedGroups || 0) + " nhóm!");
        } catch (err) {
          showToast("Lỗi gộp trùng Job: " + (err && err.message ? err.message : err), 3500);
        }
      });
    }
    if ($("btnOpenGlobalBulkDef")) $("btnOpenGlobalBulkDef").addEventListener("click", function () { openAdminBulkDefectModal(null); });
    if ($("btnAddMasterModel")) $("btnAddMasterModel").addEventListener("click", handleAddMasterModel);

    // --- Modal 8: Admin Edit Ticket ---
    if ($("btnCloseAdmEditTicket")) $("btnCloseAdmEditTicket").addEventListener("click", function () { $("adminEditTicketModal").classList.remove("open"); });
    if ($("btnCancelAdmEditTicket")) $("btnCancelAdmEditTicket").addEventListener("click", function () { $("adminEditTicketModal").classList.remove("open"); });
    if ($("btnAdmAddJobDefRow")) $("btnAdmAddJobDefRow").addEventListener("click", function () { addAdmJobDefRow("", "", ""); });
    if ($("btnAdmAddPalletRow")) $("btnAdmAddPalletRow").addEventListener("click", function () { addAdmPalletRow("", 32, -1); updateAdmEditTicketTotals(); });
    if ($("btnSaveAdmEditTicket")) $("btnSaveAdmEditTicket").addEventListener("click", saveAdminEditTicket);
    if ($("btnAdmDeleteTicket")) $("btnAdmDeleteTicket").addEventListener("click", handleAdminDeleteTicket);
    if ($("admEdModel")) {
      $("admEdModel").addEventListener("input", function (e) {
        const m = findMasterModel(e.target.value);
        if (m) {
          if ($("admEdProduct")) $("admEdProduct").value = m.product;
          if ($("admEdBu")) $("admEdBu").value = m.bu;
          if ($("admEdModelFb")) { $("admEdModelFb").textContent = "✓ " + m.product + " • " + m.bu; $("admEdModelFb").className = "model-feedback ok"; }
        } else if ($("admEdModelFb")) {
          $("admEdModelFb").textContent = "";
          $("admEdModelFb").className = "model-feedback";
        }
      });
    }

    // --- Modal 9: Admin Edit Pallet ---
    if ($("btnCloseAdmEditPlt")) $("btnCloseAdmEditPlt").addEventListener("click", function () { $("adminEditPalletModal").classList.remove("open"); });
    if ($("btnCancelAdmEditPlt")) $("btnCancelAdmEditPlt").addEventListener("click", function () { $("adminEditPalletModal").classList.remove("open"); });
    if ($("btnAdmAddPltDefect")) $("btnAdmAddPltDefect").addEventListener("click", function () { addAdmPalletDefectCard({}, -1); });
    if ($("btnAdmAddPltSplitLog")) $("btnAdmAddPltSplitLog").addEventListener("click", function () { addAdmSplitLogRow({}); });
    if ($("btnSaveAdmEditPlt")) $("btnSaveAdmEditPlt").addEventListener("click", saveAdminEditPallet);
    if ($("btnAdmDeletePallet")) $("btnAdmDeletePallet").addEventListener("click", handleAdminDeletePallet);

    // --- Modal 11: Admin Bulk Defect ---
    if ($("btnCloseAdmBulkDef")) $("btnCloseAdmBulkDef").addEventListener("click", function () { $("adminBulkDefectModal").classList.remove("open"); });
    if ($("btnCancelAdmBulkDef")) $("btnCancelAdmBulkDef").addEventListener("click", function () { $("adminBulkDefectModal").classList.remove("open"); });
    if ($("admBulkDefSelect")) $("admBulkDefSelect").addEventListener("change", renderAdmBulkTicketChecklist);
    if ($("admBulkDefAction")) {
      $("admBulkDefAction").addEventListener("change", function (e) {
        if ($("admBulkUpdateFields")) $("admBulkUpdateFields").style.display = e.target.value === "UPDATE" ? "block" : "none";
      });
    }
    if ($("admBulkPartMode")) {
      $("admBulkPartMode").addEventListener("change", function (e) {
        if ($("admBulkNewPartWrap")) $("admBulkNewPartWrap").style.display = e.target.value === "SET" ? "block" : "none";
      });
    }
    if ($("chkAdmBulkAllTickets")) {
      $("chkAdmBulkAllTickets").addEventListener("change", function (e) {
        document.querySelectorAll("#admBulkTicketList .adm-bulk-t-chk").forEach(function (c) { c.checked = e.target.checked; });
      });
    }
    if ($("admBulkDefNewName") && $("admBulkDefAcList")) {
      const acList = $("admBulkDefAcList");
      const acInp = $("admBulkDefNewName");
      acInp.addEventListener("input", function () {
        const q = String(acInp.value || "").trim().toLowerCase();
        if (!q) { acList.classList.remove("open"); return; }
        const matches = getAllUniqueDefectNames().filter(function (n) { return n.toLowerCase().indexOf(q) !== -1; }).slice(0, 12);
        if (matches.length === 0) { acList.classList.remove("open"); return; }
        acList.innerHTML = matches.map(function (n) { return '<div class="adm-ac-item">' + escapeHtml(n) + '</div>'; }).join("");
        acList.querySelectorAll(".adm-ac-item").forEach(function (el) {
          el.addEventListener("mousedown", function (ev) {
            ev.preventDefault();
            acInp.value = el.textContent;
            acList.classList.remove("open");
          });
        });
        acList.classList.add("open");
      });
      acInp.addEventListener("blur", function () { setTimeout(function () { acList.classList.remove("open"); }, 150); });
    }
    if ($("btnConfirmAdmBulkDef")) $("btnConfirmAdmBulkDef").addEventListener("click", confirmAdminBulkDefectSubmit);

    // Khóa đóng modal khi bấm ra vùng nền tối — bắt buộc bấm nút X hoặc Hủy để tránh lỡ tay mất dữ liệu đang nhập
  }

  function injectCompatStyles() {
    if ($("ipqcCompatStyleV114")) return;
    const st = document.createElement("style");
    st.id = "ipqcCompatStyleV114";
    st.textContent =
      ".defect-input-row .defect-ac-wrap,.defect-input-row .input-wrap-clear,.sn-input-row .input-wrap-clear{flex:1;min-width:0;width:100%;}" +
      ".defect-ac-wrap .input-wrap-clear{width:100%;}" +
      ".pallet-chip.manual-qty{background:#f0fdf4;border-color:#86efac;color:#15803d;}" +
      ".pallet-chip.manual-qty input{border-color:#4ade80;}" +
      ".adm-log-details{margin-top:4px;border:1px solid var(--border);border-radius:9px;background:#fff;padding:6px 8px;}" +
      ".adm-log-details summary{font-size:11.5px;font-weight:800;color:var(--blue);cursor:pointer;user-select:none;}" +
      ".adm-log-row{border:1px dashed #cbd5e1;border-radius:8px;padding:6px;margin-top:6px;display:flex;flex-direction:column;gap:5px;background:#f8fafc;}" +
      ".adm-log-row .input-ctrl,.adm-log-row .select-ctrl{height:32px;font-size:12px;padding:0 8px;}" +
      ".adm-flag-row{display:flex;flex-wrap:wrap;gap:10px;padding:3px 0;font-size:11.5px;font-weight:700;color:var(--text-sub);}" +
      ".adm-flag-row label{display:inline-flex;align-items:center;gap:4px;cursor:pointer;}" +
      ".adm-ac-item{padding:7px 10px;font-size:12.5px;font-weight:600;border-bottom:1px solid var(--border);cursor:pointer;}" +
      ".adm-ac-item:last-child{border-bottom:none;}" +
      ".adm-ac-item:hover{background:var(--blue-soft);color:var(--blue);}";
    document.head.appendChild(st);
  }

  function initApp() {
    injectCompatStyles();
    configureApiHooks();
    loadMetaLocal();
    loadTicketsLocal();
    loadSavedUser();
    populateAllFormDropdowns();
    resetCreateForm(false);
    enhanceAllClearableInputs(document);
    bindAllEvents();
    refreshDbUiState();
    applyUserHeaderUI();
    renderAll();

    // Tải ngay dữ liệu & danh bạ Master_Users từ Google Sheets và bật đồng bộ 15s
    if (window.IPQC_API) {
      window.IPQC_API.pullDatabaseFromSheets(true);
      window.IPQC_API.startAutoSyncLoop();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initApp);
  } else {
    initApp();
  }
})();

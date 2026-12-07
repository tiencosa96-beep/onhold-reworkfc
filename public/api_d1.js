(function (global) {
  "use strict";

  // =========================================================================
  // 1. HẰNG SỐ KẾT NỐI API, SHAREPOINT, UPLOAD SONG SONG & AUTO-SYNC
  // =========================================================================
  const STORAGE_BRIDGE_KEY = "ipqc_drive_bridge_cfg_v1";
  const STORAGE_QUEUE_KEY = "ipqc_pending_tx_queue_v1";
  const SP_BASE_URL = "https://ttigroup.sharepoint.com/sites/VNFCQA/Shared%20Documents/1.%20FC%20Inhouse/4.%20IPQC/Lot%20FGs%20picture";
  const MAX_FILE_BYTES = 10 * 1024 * 1024;
  const UPLOAD_CONCURRENCY = 4; // Tải song song tối đa 4-5 ảnh cùng lúc (batching)

  const AUTO_SYNC_INTERVAL_MS = 15000;
  const AUTO_SYNC_MIN_GAP_MS = 4000;

  const DEFAULT_BRIDGE_URL = "https://script.google.com/macros/s/AKfycbx1pAkK1pzaymVNhEScOLavh7Tyd7dFK8I5C79YFXRWqidJJi78Vjl-0QNpr-PceRzhVw/exec";
  const DEFAULT_BRIDGE_API_KEY = "IPQC2026";
  const DEFAULT_D1_API_URL = (typeof location !== "undefined" && /^https?:/i.test(location.protocol) && location.hostname !== "localhost" && location.hostname !== "127.0.0.1")
    ? (location.origin + "/api")
    : "https://onhold-reworkfc-d1.tiencosa96.workers.dev/api";

  // Nhóm lệnh thao tác dữ liệu SQL -> gửi trực tiếp sang Cloudflare Worker + D1 (< 100 ms)
  // Nhóm lệnh ảnh Drive & Excel SharePoint (UPLOAD_*, COMMIT_FILES, DELETE_FILE, TEST, BACKUP_NOW, SYNC_FROM_LOGFILE) -> giữ nguyên qua Google Apps Script
  const D1_SQL_ACTIONS = {
    AUTH_LOGIN: true,
    LOAD_DB: true,
    EXPORT_ALL: true,
    UPSERT_TICKET: true,
    MERGE_ONHOLD: true,
    SPLIT_PALLET: true,
    COMPENSATE_OK: true,
    ADMIN_EDIT_TICKET: true,
    ADMIN_DELETE_TICKET: true,
    ADMIN_BULK_UPDATE_DEFECTS: true,
    ADMIN_MERGE_DUPLICATE_JOBS: true,
    ADD_MODEL: true,
    SYNC_DB: true,
    IMPORT_SNAPSHOT: true,
    SYNC_MASTER_FROM_SHEETS: true
  };

  // Trạng thái đồng bộ & hàng đợi tải song song nội bộ
  let _isPullingDb = false;
  let _lastAutoSyncTs = 0;
  let _autoSyncTimer = null;
  let _activeUploadCount = 0;
  const _uploadJobQueue = [];

  // Các hook giao diện & state được app.js đăng ký qua IPQC_API.configure(...)
  let hooks = {
    getTickets: function () { return []; },
    setTickets: function () {},
    getLastTicketsSnapshot: function () { return ""; },
    persistLocalCache: function () {},
    getCurrentUser: function () { return null; },
    formatUserTag: function () { return "[000000] Unknown"; },
    isBusySaving: function () { return false; },
    getModelCount: function () { return 0; },
    applyMasterModels: function () {},
    applyMasterConfig: function () {},
    renderAll: function () {},
    refreshDbUiState: function () {},
    renderPendingQueueBar: function () {},
    setSyncVisualState: function () {},
    showToast: function () {},
    canRunBackgroundAutoSync: function () { return false; }
  };

  function configure(customHooks) {
    hooks = Object.assign({}, hooks, customHooks || {});
  }

  // =========================================================================
  // 2. HÀM TIỆN ÍCH THUẦN (DÙNG CHUNG CHO API & APP)
  // =========================================================================
  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function todayISO() {
    const d = new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }

  function dateTimeNowISO() {
    const d = new Date();
    return todayISO() + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function compactDateNow() {
    const d = new Date();
    return "" + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
  }

  function compactDateTimeNow() {
    const d = new Date();
    return compactDateNow() + "-" + pad2(d.getHours()) + pad2(d.getMinutes());
  }

  function shortTimeNow() {
    const d = new Date();
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + " " + pad2(d.getDate()) + "/" + pad2(d.getMonth() + 1);
  }

  function shortClockNow() {
    const d = new Date();
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  }

  function getFileExtension(name) {
    const idx = String(name || "").lastIndexOf(".");
    if (idx === -1) return "jpg";
    return name.slice(idx + 1).toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
  }

  function stripVietnameseAndUnsafe(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[đĐ]/g, function (m) { return m === "đ" ? "d" : "D"; })
      .replace(/[\\/:*?"<>|#%&{}~]+/g, "")
      .replace(/\s+/g, "")
      .slice(0, 40) || "Item";
  }

  // =========================================================================
  // 3. LOCAL STORAGE, BRIDGE CONFIG & OFFLINE QUEUE
  // =========================================================================
  function safeGetStorage(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  function safeSetStorage(key, val) {
    try { localStorage.setItem(key, val); } catch (e) {}
  }

  function safeRemoveStorage(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }

  function getBridgeConfig() {
    try {
      const raw = safeGetStorage(STORAGE_BRIDGE_KEY);
      if (!raw) {
        return {
          url: DEFAULT_BRIDGE_URL.trim(),
          apiKey: DEFAULT_BRIDGE_API_KEY,
          sheetUrl: "",
          lastSync: "",
          autoBackupEnabled: null
        };
      }
      const parsed = JSON.parse(raw);
      return {
        url: (parsed.url || DEFAULT_BRIDGE_URL || "").trim(),
        apiKey: (parsed.apiKey || DEFAULT_BRIDGE_API_KEY).trim(),
        sheetUrl: parsed.sheetUrl || "",
        lastSync: parsed.lastSync || "",
        autoBackupEnabled: parsed.autoBackupEnabled
      };
    } catch (e) {
      return {
        url: DEFAULT_BRIDGE_URL.trim(),
        apiKey: DEFAULT_BRIDGE_API_KEY,
        sheetUrl: "",
        lastSync: "",
        autoBackupEnabled: null
      };
    }
  }

  function saveBridgeConfig(patch) {
    const cfg = Object.assign(getBridgeConfig(), patch || {});
    safeSetStorage(STORAGE_BRIDGE_KEY, JSON.stringify(cfg));
    hooks.refreshDbUiState();
    return cfg;
  }

  function getPendingQueue() {
    try {
      const raw = safeGetStorage(STORAGE_QUEUE_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (e) {
      return [];
    }
  }

  function savePendingQueue(q) {
    safeSetStorage(STORAGE_QUEUE_KEY, JSON.stringify(q || []));
    hooks.renderPendingQueueBar();
  }

  function enqueuePendingTicket(ticketObj, auditAction, auditSummary) {
    const q = getPendingQueue().filter(function (item) {
      return String(item.ticket.id) !== String(ticketObj.id);
    });
    q.push({
      ticket: ticketObj,
      auditAction: auditAction,
      auditSummary: auditSummary,
      actor: hooks.formatUserTag(),
      queuedAt: shortTimeNow()
    });
    savePendingQueue(q);
  }

  // =========================================================================
  // 4. ĐẶT TÊN SHAREPOINT 4 PHẦN & UPLOAD SONG SONG (FormData + XMLHttpRequest)
  //    - KHÔNG nén ảnh (giữ nguyên chất lượng gốc)
  //    - Tải song song theo batch 4 ảnh vào thư mục tạm _TEMP_IPQC_UPLOAD
  //    - Hủy / xóa ảnh -> gọi API DELETE_FILE (setTrashed)
  //    - Submit thành công -> gọi API COMMIT_FILES chuyển từ _TEMP sang thư mục chính thức theo tháng
  // =========================================================================
  function buildSharePointTarget(ticket, groupFolder, kind, meta, ext, multiIndex, multiTotal) {
    const rawDate = String((ticket && ticket.onholdDate) || "").trim();
    const safeIsoDate = /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : todayISO();
    const dateStr = safeIsoDate.replace(/-/g, "");
    const monthPart = safeIsoDate.slice(0, 7);
    const modelClean = stripVietnameseAndUnsafe(ticket.model);
    const jobClean = stripVietnameseAndUnsafe(ticket.job || "Job");
    const ticketFolder = (dateStr + "_" + modelClean + "_" + jobClean + "_T" + stripVietnameseAndUnsafe(ticket.id)).trim();
    const curUser = hooks.getCurrentUser();
    const msnv = stripVietnameseAndUnsafe(curUser ? curUser.empId : "000000");
    const suffix = multiTotal > 1 ? "_" + multiIndex : "";
    let baseName = "";

    if (kind === "LOT") {
      const lineClean = stripVietnameseAndUnsafe(ticket.line || "Line");
      baseName = "LOT_" + dateStr + "_" + modelClean + "_" + lineClean + "_" + msnv + suffix;
    } else if (kind === "RW_SINGLE") {
      baseName = "RW_" + stripVietnameseAndUnsafe(meta.palletNo) + "_L" + meta.passNo + "_" + compactDateTimeNow() + "_" + msnv + suffix;
    } else if (kind === "RW_BULK") {
      baseName = "RW_" + stripVietnameseAndUnsafe(meta.palletNo) + "_ALL_" + compactDateTimeNow() + "_" + msnv + suffix;
    } else if (kind === "RELEASE") {
      baseName = "REL_" + stripVietnameseAndUnsafe(meta.palletNo) + "_" + compactDateTimeNow() + "_" + msnv + suffix;
    } else if (kind === "NEWDEF") {
      baseName = "NEWDEF_" + stripVietnameseAndUnsafe(meta.palletNo) + "_" + stripVietnameseAndUnsafe(meta.defectName) + "_" + compactDateTimeNow() + "_" + msnv + suffix;
    }

    const stdFileName = baseName + "." + ext;
    const bufferFileName = monthPart + "@@" + ticketFolder + "@@" + groupFolder + "@@" + stdFileName;
    const evidenceFolderUrl = SP_BASE_URL + "/" + encodeURIComponent(monthPart) + "/" + encodeURIComponent(ticketFolder);

    return {
      monthPart: monthPart,
      ticketFolder: ticketFolder,
      groupFolder: groupFolder,
      stdFileName: stdFileName,
      bufferFileName: bufferFileName,
      evidenceFolderUrl: evidenceFolderUrl
    };
  }

  function readRawFileAsBase64(file) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () {
        const res = String(reader.result || "");
        const idx = res.indexOf(",");
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = function () { reject(new Error("Không đọc được file ảnh gốc")); };
      reader.readAsDataURL(file);
    });
  }

  function areAllUploadsComplete(list) {
    return (list || []).every(function (item) {
      return item.status === "DONE" || item.status === "UPLOADED";
    });
  }

  function hasActiveOrErrorUploads(list) {
    return (list || []).some(function (item) {
      return item.status !== "DONE" && item.status !== "UPLOADED";
    });
  }

  // Xóa file tạm trên Google Drive (_TEMP_IPQC_UPLOAD -> setTrashed)
  function deleteTempFile(fileId) {
    const cleanId = String(fileId || "").trim();
    if (!cleanId) return Promise.resolve({ ok: true, skipped: true });
    const cfg = getBridgeConfig();
    if (!cfg.url) return Promise.resolve({ ok: true, skipped: true });
    return postBridge({
      action: "DELETE_FILE",
      fileId: cleanId
    }).catch(function (err) {
      console.warn("DELETE_FILE temp failed:", err);
      return { ok: false, error: err && err.message };
    });
  }

  function removeJobFromUploadQueue(item) {
    for (let i = _uploadJobQueue.length - 1; i >= 0; i--) {
      if (_uploadJobQueue[i].item === item) {
        _uploadJobQueue.splice(i, 1);
      }
    }
  }

  function abortUploadItem(item, shouldDeleteRemoteTemp) {
    if (!item) return;
    removeJobFromUploadQueue(item);
    if (item.simTimer) {
      clearInterval(item.simTimer);
      item.simTimer = null;
    }
    if (item.reader) {
      try { item.reader.abort(); } catch (e) {}
      item.reader = null;
    }
    if (item.xhr) {
      try { item.xhr.abort(); } catch (e) {}
      item.xhr = null;
    }
    if (shouldDeleteRemoteTemp && item.fileId && !item.committed) {
      const fid = item.fileId;
      item.fileId = "";
      deleteTempFile(fid);
    }
  }

  function clearUploadArray(list, deleteUncommittedTemp) {
    if (!Array.isArray(list)) return;
    list.forEach(function (item) {
      item.cancelled = true;
      abortUploadItem(item, !!deleteUncommittedTemp);
      item.base64Data = null;
      item.rawFile = null;
    });
    list.length = 0;
  }

  function readRawFileAsBase64WithProgress(item, onPct) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      item.reader = reader;
      reader.onprogress = function (ev) {
        if (ev.lengthComputable && ev.total > 0 && typeof onPct === "function") {
          const pct = 5 + Math.round((ev.loaded / ev.total) * 25); // 5% -> 30%
          onPct(Math.min(30, pct));
        }
      };
      reader.onload = function () {
        item.reader = null;
        const res = String(reader.result || "");
        const idx = res.indexOf(",");
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = function () {
        item.reader = null;
        reject(new Error("Không đọc được file ảnh gốc"));
      };
      reader.onabort = function () {
        item.reader = null;
        reject(new Error("ABORTED"));
      };
      reader.readAsDataURL(item.rawFile);
    });
  }

  // Gửi FormData bằng XMLHttpRequest (KHÔNG gắn xhr.upload listener để giữ CORS Simple Request, tránh lỗi preflight OPTIONS trên Apps Script)
  function sendFormDataXhr(url, fieldsObj, item) {
    return new Promise(function (resolve, reject) {
      const xhr = new XMLHttpRequest();
      item.xhr = xhr;
      xhr.open("POST", url, true);

      xhr.onload = function () {
        item.xhr = null;
        const rawText = xhr.responseText || "";
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error("HTTP " + xhr.status));
          return;
        }
        try {
          const json = JSON.parse(rawText || "{}");
          if (json && json.ok) {
            resolve(json);
          } else {
            reject(new Error((json && (json.error || json.message)) || "Server từ chối file"));
          }
        } catch (parseErr) {
          if (/^\s*</.test(rawText)) {
            reject(new Error("Kiểm tra quyền Anyone trên Apps Script"));
          } else {
            reject(new Error("Lỗi phản hồi Server"));
          }
        }
      };

      xhr.onerror = function () {
        item.xhr = null;
        reject(new Error("Lỗi mạng / kết nối"));
      };

      xhr.onabort = function () {
        item.xhr = null;
        reject(new Error("ABORTED"));
      };

      const fd = new FormData();
      Object.keys(fieldsObj).forEach(function (k) {
        if (fieldsObj[k] !== undefined && fieldsObj[k] !== null) {
          fd.append(k, String(fieldsObj[k]));
        }
      });
      xhr.send(fd);
    });
  }

  function pumpUploadQueue() {
    while (_activeUploadCount < UPLOAD_CONCURRENCY && _uploadJobQueue.length > 0) {
      const job = _uploadJobQueue.shift();
      if (!job || !job.item || job.item.cancelled) continue;
      _activeUploadCount++;
      executeSingleTempUpload(job.item, job.renderFn, job.validateFn)
        .finally(function () {
          _activeUploadCount = Math.max(0, _activeUploadCount - 1);
          pumpUploadQueue();
        });
    }
  }

  async function executeSingleTempUpload(item, renderFn, validateFn) {
    if (item.cancelled) return;
    const cfg = getBridgeConfig();
    item.status = "UPLOADING";
    item.progress = Math.max(item.progress, 8);
    item.errorMsg = "";
    renderFn();
    validateFn();

    // Trường hợp chưa cấu hình Apps Script URL: chỉ đọc file nội bộ 100%
    if (!cfg.url) {
      try {
        const b64Local = await readRawFileAsBase64WithProgress(item, function (pct) {
          if (item.cancelled) return;
          item.progress = Math.min(95, pct * 3);
          renderFn();
        });
        if (item.cancelled) return;
        item.base64Data = b64Local;
        item.progress = 100;
        item.status = "DONE";
      } catch (err) {
        if (item.cancelled || (err && err.message === "ABORTED")) return;
        item.status = "ERROR";
        item.errorMsg = (err && err.message) || "Không đọc được file";
      }
      renderFn();
      validateFn();
      return;
    }

    const url = cfg.url.trim();
    if (!/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec(\?.*)?$/i.test(url)) {
      item.status = "ERROR";
      item.errorMsg = "URL Apps Script chưa đúng chuẩn /exec";
      renderFn();
      validateFn();
      return;
    }

    try {
      const b64 = item.base64Data || await readRawFileAsBase64WithProgress(item, function (pct) {
        if (item.cancelled) return;
        if (pct > item.progress) {
          item.progress = pct;
          renderFn();
        }
      });
      if (item.cancelled) return;

      item.base64Data = b64;
      item.progress = Math.max(item.progress, 32);
      renderFn();

      const stepMs = item.sizeBytes > 2 * 1024 * 1024 ? 280 : 150;
      item.simTimer = setInterval(function () {
        if (item.cancelled) {
          clearInterval(item.simTimer);
          item.simTimer = null;
          return;
        }
        if (item.progress < 78) {
          item.progress = Math.min(78, item.progress + 6);
          renderFn();
        } else if (item.progress < 94) {
          item.progress = Math.min(94, item.progress + 2);
          renderFn();
        }
      }, stepMs);

      const tempFileName = "TEMP_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6) + "." + item.ext;
      const res = await sendFormDataXhr(url, {
        apiKey: cfg.apiKey || DEFAULT_BRIDGE_API_KEY,
        action: "UPLOAD_TEMP_FILE",
        tempFileName: tempFileName,
        originalName: item.originalName,
        mimeType: item.mimeType || "application/octet-stream",
        fileContentBase64: b64
      }, item);

      if (item.simTimer) { clearInterval(item.simTimer); item.simTimer = null; }
      if (item.cancelled) {
        // Người dùng bấm hủy đúng lúc upload vừa xong -> lập tức xóa file tạm vừa tạo trên Drive
        if (res && res.fileId) deleteTempFile(res.fileId);
        return;
      }

      item.progress = 100;
      item.status = "DONE";
      item.fileId = (res && res.fileId) || "";
      item.uploadedToTemp = true;
      item.base64Data = null; // Giải phóng RAM điện thoại ngay sau khi đã lên _TEMP_IPQC_UPLOAD
    } catch (err) {
      if (item.simTimer) { clearInterval(item.simTimer); item.simTimer = null; }
      if (item.cancelled || (err && err.message === "ABORTED")) return;
      item.status = "ERROR";
      item.errorMsg = (err && err.message) ? err.message : "Lỗi mạng / kết nối";
    }

    renderFn();
    validateFn();
  }

  function startInstantFileUpload(item, renderFn, validateFn) {
    abortUploadItem(item, false);
    item.cancelled = false;
    item.status = "QUEUED";
    item.progress = 4;
    item.errorMsg = "";
    item.uploadedToTemp = false;
    item.committed = false;
    renderFn();
    validateFn();

    _uploadJobQueue.push({ item: item, renderFn: renderFn, validateFn: validateFn });
    pumpUploadQueue();
  }

  function handleInstantFileSelection(fileList, targetArray, scope, groupFolder, kind, meta, renderFn, validateFn) {
    const rejected = [];
    for (let i = 0; i < fileList.length; i++) {
      const f = fileList[i];
      if (f.size > MAX_FILE_BYTES) {
        rejected.push(f.name + " (" + formatBytes(f.size) + ")");
        continue;
      }
      const ext = getFileExtension(f.name);
      const item = {
        uid: "up_" + Date.now() + "_" + i + "_" + Math.random().toString(36).slice(2, 6),
        rawFile: f,
        base64Data: null,
        originalName: f.name,
        ext: ext,
        sizeBytes: f.size,
        mimeType: f.type || "application/octet-stream",
        stdFileName: "",
        bufferFileName: "",
        evidenceFolderUrl: "",
        progress: 4,
        status: "QUEUED",
        errorMsg: "",
        fileId: "",
        uploadedToTemp: false,
        committed: false,
        cancelled: false,
        reader: null,
        xhr: null,
        simTimer: null
      };
      targetArray.push(item);
      _uploadJobQueue.push({ item: item, renderFn: renderFn, validateFn: validateFn });
    }

    if (rejected.length > 0) hooks.showToast("Chặn ảnh > 10 MB: " + rejected[0], 3600);
    renderFn();
    validateFn();
    pumpUploadQueue();
  }

  // KHI SUBMIT: Đổi tên đúng chuẩn buildSharePointTarget và di chuyển từ _TEMP_IPQC_UPLOAD sang thư mục chính thức theo tháng
  async function uploadPreparedFilesToDrive(fileItems, ticket, groupFolder, kind, meta, renderFn, onStatusText) {
    const cfg = getBridgeConfig();
    const validItems = (fileItems || []).filter(function (it) {
      return !it.cancelled && (it.status === "DONE" || it.status === "UPLOADED");
    });

    const stdNames = [];
    const origNames = [];
    let lastEvidenceUrl = (ticket && ticket.evidenceFolderUrl) || "";
    let failedCount = 0;

    const commitBatch = [];
    const fallbackItems = [];

    for (let i = 0; i < validItems.length; i++) {
      const item = validItems[i];
      const target = buildSharePointTarget(ticket, groupFolder, kind, meta || {}, item.ext, i + 1, validItems.length);
      item.stdFileName = target.stdFileName;
      item.bufferFileName = target.bufferFileName;
      item.evidenceFolderUrl = target.evidenceFolderUrl;

      stdNames.push(target.stdFileName);
      origNames.push(item.originalName);
      lastEvidenceUrl = target.evidenceFolderUrl;

      if (!cfg.url || item.committed) {
        item.status = "UPLOADED";
        item.committed = true;
        item.progress = 100;
        continue;
      }

      if (item.fileId) {
        commitBatch.push({
          item: item,
          fileId: item.fileId,
          bufferFileName: target.bufferFileName,
          monthPart: target.monthPart,
          ticketFolder: target.ticketFolder,
          groupFolder: target.groupFolder,
          stdFileName: target.stdFileName
        });
      } else {
        fallbackItems.push({ item: item, target: target });
      }
    }

    // 1. Di chuyển nhanh toàn bộ ảnh đã tải sẵn trong _TEMP_IPQC_UPLOAD chỉ bằng 1 lần gọi COMMIT_FILES
    if (cfg.url && commitBatch.length > 0) {
      if (typeof onStatusText === "function") {
        onStatusText("Đang chuyển " + commitBatch.length + " ảnh sang thư mục chính thức...");
      }
      try {
        const res = await postBridge({
          action: "COMMIT_FILES",
          files: commitBatch.map(function (c) {
            return {
              fileId: c.fileId,
              bufferFileName: c.bufferFileName,
              monthPart: c.monthPart,
              ticketFolder: c.ticketFolder,
              groupFolder: c.groupFolder,
              stdFileName: c.stdFileName
            };
          })
        });
        const resultsMap = {};
        if (res && Array.isArray(res.results)) {
          res.results.forEach(function (r) { resultsMap[r.fileId] = r; });
        }
        commitBatch.forEach(function (c) {
          const r = resultsMap[c.fileId];
          if (!r || r.ok !== false) {
            c.item.status = "UPLOADED";
            c.item.committed = true;
            c.item.progress = 100;
          } else {
            failedCount++;
            c.item.status = "ERROR";
            c.item.errorMsg = r.error || "Không chuyển được ảnh";
          }
        });
      } catch (err) {
        console.error("COMMIT_FILES failed:", err);
        failedCount += commitBatch.length;
        commitBatch.forEach(function (c) {
          c.item.status = "ERROR";
          c.item.errorMsg = (err && err.message) || "Lỗi chuyển ảnh";
        });
      }
      if (typeof renderFn === "function") renderFn();
    }

    // 2. Dự phòng: nếu ảnh nào chưa có fileId (ví dụ vừa thêm link Bridge sau khi chọn ảnh) -> tải trực tiếp
    for (let j = 0; j < fallbackItems.length; j++) {
      const entry = fallbackItems[j];
      const item = entry.item;
      const target = entry.target;
      if (typeof onStatusText === "function") {
        onStatusText("Đang đẩy ảnh " + (j + 1) + "/" + fallbackItems.length + " lên Drive...");
      }
      try {
        const b64 = item.base64Data || await readRawFileAsBase64(item.rawFile);
        const res = await sendFormDataXhr(cfg.url.trim(), {
          apiKey: cfg.apiKey || DEFAULT_BRIDGE_API_KEY,
          action: "UPLOAD_FILE",
          bufferFileName: target.bufferFileName,
          mimeType: item.mimeType || "application/octet-stream",
          fileContentBase64: b64
        }, item);
        item.status = "UPLOADED";
        item.committed = true;
        item.progress = 100;
        item.fileId = (res && res.fileId) || "";
      } catch (err) {
        failedCount++;
        item.status = "ERROR";
        item.errorMsg = (err && err.message) || "Lỗi đẩy Drive";
      }
      if (typeof renderFn === "function") renderFn();
    }

    return {
      stdNamesJoined: stdNames.join(" | "),
      origNamesJoined: origNames.join(", "),
      evidenceFolderUrl: lastEvidenceUrl,
      failedCount: failedCount
    };
  }

  // =========================================================================
  // 5. HYBRID API ROUTER: CLOUDFLARE D1 SQL (/api) + GOOGLE DRIVE PHOTO BRIDGE
  // =========================================================================
  async function postBridge(payload) {
    const cfg = getBridgeConfig();
    const act = String((payload && payload.action) || "").trim().toUpperCase();
    const useD1 = Boolean(D1_SQL_ACTIONS[act]) && !(payload && payload._forceGas);

    if (useD1) {
      const d1Url = (cfg.d1Url || DEFAULT_D1_API_URL || "/api").trim();
      const body = Object.assign({ apiKey: cfg.apiKey || DEFAULT_BRIDGE_API_KEY }, payload);
      const resp = await fetch(d1Url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json;charset=utf-8",
          "X-API-Key": cfg.apiKey || DEFAULT_BRIDGE_API_KEY
        },
        body: JSON.stringify(body)
      });
      const rawText = await resp.text();
      let json = null;
      try {
        json = JSON.parse(rawText);
      } catch (parseErr) {
        throw new Error("Lỗi phản hồi Cloudflare D1 (HTTP " + resp.status + "): " + rawText.slice(0, 100));
      }
      if (!resp.ok || !json || !json.ok) {
        const detail = (json && (json.error || json.message)) || ("HTTP " + resp.status);
        throw new Error(String(detail));
      }
      return json;
    }

    // Luồng ảnh & xuất Excel SharePoint đi qua Google Apps Script Bridge
    if (!cfg.url) {
      return { ok: false, notConfigured: true, error: "Chưa cấu hình Google Apps Script URL" };
    }
    const url = cfg.url.trim();
    if (!/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec(\?.*)?$/i.test(url)) {
      throw new Error("Link Apps Script chưa đúng chuẩn (phải kết thúc bằng /exec)");
    }
    const body = Object.assign({ apiKey: cfg.apiKey || DEFAULT_BRIDGE_API_KEY }, payload);
    const resp = await fetch(url, {
      method: "POST",
      redirect: "follow",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(body)
    });
    const rawText = await resp.text();
    if (!resp.ok) {
      throw new Error("HTTP " + resp.status + (rawText ? ": " + rawText.slice(0, 80) : ""));
    }
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch (parseErr) {
      if (/^\s*</.test(rawText)) {
        throw new Error("Apps Script trả về HTML — kiểm tra quyền 'Bất kỳ ai (Anyone)' và link /exec");
      }
      throw new Error("Phản hồi không phải JSON: " + rawText.slice(0, 80));
    }
    if (!json || !json.ok) {
      const detail = (json && (json.error || json.message || json.status)) || rawText.slice(0, 120) || "Phản hồi trống";
      throw new Error(String(detail));
    }
    return json;
  }

  async function pullDatabaseFromSheets(silent) {
    const cfg = getBridgeConfig();
    if (_isPullingDb || hooks.isBusySaving()) return false;

    // Nếu đang có thao tác chờ đồng bộ (offline queue), đẩy lên server trước khi tải về để không đè mất dữ liệu cục bộ
    if (getPendingQueue().length > 0) {
      await retryPendingQueue(silent);
      if (getPendingQueue().length > 0) {
        if (!silent) hooks.showToast("Vẫn còn thao tác chờ đồng bộ — tạm giữ dữ liệu cục bộ để tránh ghi đè.", 3200);
        return false;
      }
    }

    _isPullingDb = true;
    hooks.setSyncVisualState(true);
    try {
      if (!silent) hooks.showToast("Đang tải dữ liệu & cấu hình từ Google Sheets...");
      const res = await postBridge({ action: "LOAD_DB" });
      _lastAutoSyncTs = Date.now();

      let dataChanged = false;
      if (Array.isArray(res.tickets)) {
        const incomingSnapshot = JSON.stringify(res.tickets);
        if (incomingSnapshot !== hooks.getLastTicketsSnapshot()) {
          hooks.setTickets(res.tickets);
          dataChanged = true;
        }
      }
      if (res.masterModels) hooks.applyMasterModels(res.masterModels);
      if (res.masterConfig) hooks.applyMasterConfig(res.masterConfig);

      saveBridgeConfig({
        sheetUrl: res.sheetUrl || cfg.sheetUrl,
        lastSync: shortTimeNow(),
        autoBackupEnabled: res.autoBackupEnabled
      });

      if (dataChanged || !silent) {
        hooks.renderAll();
      }
      hooks.setSyncVisualState(false, "Auto " + shortClockNow());

      if (!silent) {
        hooks.showToast("Đã tải " + (res.count || 0) + " hồ sơ & " + hooks.getModelCount() + " Model!");
      }
      return true;
    } catch (err) {
      hooks.setSyncVisualState(false, "Offline");
      if (!silent) hooks.showToast("Lỗi tải Google Sheets: " + err.message, 3500);
      return false;
    } finally {
      _isPullingDb = false;
    }
  }

  async function saveTicketToDatabase(ticketObj, auditAction, auditSummary) {
    const cfg = getBridgeConfig();
    hooks.persistLocalCache();
    if (!DEFAULT_D1_API_URL && !cfg.url) return { synced: false, notConfigured: true };
    try {
      const res = await postBridge({
        action: "UPSERT_TICKET",
        ticket: ticketObj,
        actor: hooks.formatUserTag(),
        auditAction: auditAction,
        auditSummary: auditSummary
      });
      _lastAutoSyncTs = Date.now();
      if (Array.isArray(res.tickets) && res.tickets.length > 0) {
        hooks.setTickets(res.tickets);
      }
      if (res.masterModels) hooks.applyMasterModels(res.masterModels);
      if (res.masterConfig) hooks.applyMasterConfig(res.masterConfig);
      saveBridgeConfig({
        sheetUrl: res.sheetUrl || cfg.sheetUrl,
        lastSync: shortTimeNow(),
        autoBackupEnabled: res.autoBackupEnabled
      });
      hooks.setSyncVisualState(false, "Auto " + shortClockNow());
      return { synced: true, count: res.count };
    } catch (err) {
      enqueuePendingTicket(ticketObj, auditAction, auditSummary);
      return { synced: false, error: err.message };
    }
  }

  async function retryPendingQueue(silent) {
    const q = getPendingQueue();
    if (q.length === 0) return;
    const cfg = getBridgeConfig();
    if (!DEFAULT_D1_API_URL && !cfg.url) {
      if (!silent) hooks.showToast("Chưa cấu hình kết nối API");
      return;
    }
    if (_isPullingDb || hooks.isBusySaving()) return;
    _isPullingDb = true;
    hooks.setSyncVisualState(true);
    try {
      if (!silent) hooks.showToast("Đang gửi lại " + q.length + " hồ sơ lên Google Sheets...");
      const remaining = [];
      for (let i = 0; i < q.length; i++) {
        const item = q[i];
        try {
          const res = await postBridge({
            action: "UPSERT_TICKET",
            ticket: item.ticket,
            actor: item.actor || hooks.formatUserTag(),
            auditAction: item.auditAction,
            auditSummary: item.auditSummary
          });
          _lastAutoSyncTs = Date.now();
          if (Array.isArray(res.tickets)) {
            hooks.setTickets(res.tickets);
          }
          if (res.masterModels) hooks.applyMasterModels(res.masterModels);
          if (res.masterConfig) hooks.applyMasterConfig(res.masterConfig);
          saveBridgeConfig({
            sheetUrl: res.sheetUrl || cfg.sheetUrl,
            lastSync: shortTimeNow(),
            autoBackupEnabled: res.autoBackupEnabled
          });
        } catch (err) {
          remaining.push(item);
        }
      }
      savePendingQueue(remaining);
      hooks.renderAll();
      hooks.setSyncVisualState(false, remaining.length === 0 ? ("Auto " + shortClockNow()) : "Chờ gửi");
      if (!silent || remaining.length === 0) {
        hooks.showToast(remaining.length === 0 ? "Đã đồng bộ hết dữ liệu chờ!" : "Còn " + remaining.length + " hồ sơ chưa gửi được", 3200);
      }
    } finally {
      _isPullingDb = false;
    }
  }

  function triggerAutoSync(force) {
    if (!hooks.canRunBackgroundAutoSync()) return;
    const now = Date.now();
    if (!force && (now - _lastAutoSyncTs) < AUTO_SYNC_MIN_GAP_MS) return;

    if (getPendingQueue().length > 0) {
      retryPendingQueue(true);
    } else {
      pullDatabaseFromSheets(true);
    }
  }

  function startAutoSyncLoop() {
    if (_autoSyncTimer) clearInterval(_autoSyncTimer);
    _autoSyncTimer = setInterval(function () {
      triggerAutoSync(false);
    }, AUTO_SYNC_INTERVAL_MS);

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) triggerAutoSync(false);
    });
    window.addEventListener("focus", function () {
      triggerAutoSync(false);
    });
    window.addEventListener("online", function () {
      triggerAutoSync(true);
    });
  }

  function markSyncedNow() {
    _lastAutoSyncTs = Date.now();
  }

  function isPullingDb() {
    return _isPullingDb;
  }

  global.IPQC_API = {
    SP_BASE_URL: SP_BASE_URL,
    MAX_FILE_BYTES: MAX_FILE_BYTES,
    UPLOAD_CONCURRENCY: UPLOAD_CONCURRENCY,
    AUTO_SYNC_INTERVAL_MS: AUTO_SYNC_INTERVAL_MS,
    AUTO_SYNC_MIN_GAP_MS: AUTO_SYNC_MIN_GAP_MS,
    DEFAULT_BRIDGE_URL: DEFAULT_BRIDGE_URL,
    DEFAULT_BRIDGE_API_KEY: DEFAULT_BRIDGE_API_KEY,
    configure: configure,
    pad2: pad2,
    todayISO: todayISO,
    dateTimeNowISO: dateTimeNowISO,
    compactDateNow: compactDateNow,
    compactDateTimeNow: compactDateTimeNow,
    shortTimeNow: shortTimeNow,
    shortClockNow: shortClockNow,
    formatBytes: formatBytes,
    getFileExtension: getFileExtension,
    stripVietnameseAndUnsafe: stripVietnameseAndUnsafe,
    safeGetStorage: safeGetStorage,
    safeSetStorage: safeSetStorage,
    safeRemoveStorage: safeRemoveStorage,
    getBridgeConfig: getBridgeConfig,
    saveBridgeConfig: saveBridgeConfig,
    getPendingQueue: getPendingQueue,
    savePendingQueue: savePendingQueue,
    enqueuePendingTicket: enqueuePendingTicket,
    buildSharePointTarget: buildSharePointTarget,
    readRawFileAsBase64: readRawFileAsBase64,
    readRawFileAsBase64WithProgress: readRawFileAsBase64WithProgress,
    areAllUploadsComplete: areAllUploadsComplete,
    hasActiveOrErrorUploads: hasActiveOrErrorUploads,
    deleteTempFile: deleteTempFile,
    abortUploadItem: abortUploadItem,
    clearUploadArray: clearUploadArray,
    startInstantFileUpload: startInstantFileUpload,
    handleInstantFileSelection: handleInstantFileSelection,
    uploadPreparedFilesToDrive: uploadPreparedFilesToDrive,
    postBridge: postBridge,
    pullDatabaseFromSheets: pullDatabaseFromSheets,
    saveTicketToDatabase: saveTicketToDatabase,
    retryPendingQueue: retryPendingQueue,
    triggerAutoSync: triggerAutoSync,
    startAutoSyncLoop: startAutoSyncLoop,
    markSyncedNow: markSyncedNow,
    isPullingDb: isPullingDb
  };
})(window);

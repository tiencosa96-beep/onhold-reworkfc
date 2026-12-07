/**
 * =========================================================================
 * IPQC HIGH-QUALITY PARALLEL PHOTO UPLOADER (photo_uploader.js — v4)
 * =========================================================================
 * Sửa triệt để lỗi "Lỗi mạng" (CORS preflight từ xhr.upload.onprogress) và
 * lỗi "Empty POST body" (ảnh gốc iPhone quá nặng gửi ồ ạt):
 *   1. Dùng fetch() chuẩn CORS-simple (text/plain;charset=utf-8, redirect: follow)
 *      -> KHÔNG BAO GIỜ kích hoạt OPTIONS preflight trên Safari iPhone / Chrome.
 *   2. Chuẩn Nét cao khuyên dùng cho IPQC:
 *      - Cạnh dài tối đa 1920px (Full HD), JPEG 0.82 (~220–350 KB/ảnh).
 *      - Tự ép thêm 1 nấc 0.72 nếu ảnh quá nhiều chi tiết (> 900 KB).
 *      - Giữ nguyên ảnh gốc nếu tệp JPEG/PNG đã <= 500 KB.
 *      - Giải phóng RAM Canvas ngay sau từng ảnh (chống văng Safari iOS khi chọn 30–50 ảnh).
 *   3. Điều tiết hàng đợi 3 luồng song song (MAX_CONCURRENCY = 3) + Auto-Retry 3 lần.
 *   4. Bảo toàn 100% cơ chế Vùng tạm (IPQC_Temp_Uploads) & Tự động xóa khi bấm X:
 *      - Kể cả khi IPQC bấm X lúc ảnh đang tải dở, hệ thống vẫn tự bắt mã tempFileId
 *        trả về để gọi DELETE_TEMP_FILE xóa sạch trên Google Drive.
 */
(function (global) {
  "use strict";

  var DB_NAME = "IPQC_PhotoQueue_DB";
  var STORE_NAME = "pending_photos";
  var DEFAULT_API_KEY = "IPQC2026";

  // Cấu hình Nét cao — Khuyên dùng cho IPQC
  var MAX_CONCURRENCY = 3;                     // 3 luồng đẩy ảnh song song ổn định
  var COMMIT_BATCH_SIZE = 10;                  // Gom 10 ảnh/lệnh khi chuyển sang IPQC_SP_Buffer
  var FALLBACK_BATCH_SIZE = 2;                 // 2 ảnh/lệnh nếu phải fallback đẩy trực tiếp
  var MAX_RETRIES = 3;                         // Tự thử lại 3 lần khi Wi-Fi xưởng chập chờn
  var FETCH_TIMEOUT_MS = 45000;                // Timeout 45 giây cho mỗi request upload
  var MAX_INPUT_FILE_BYTES = 25 * 1024 * 1024; // Nhận ảnh camera gốc tới 25 MB vì đã tự nén HD
  var MAX_DIMENSION = 1920;                    // Full HD: zoom rõ SN, barcode, tem nhãn, lỗi nhỏ
  var JPEG_QUALITY = 0.82;                     // Độ nét cao (~220–350 KB/ảnh)
  var JPEG_FALLBACK_QUALITY = 0.72;            // Nén nhẹ thêm nếu ảnh sau lần 1 vẫn > 900 KB
  var MAX_B64_TARGET_CHARS = 1250000;          // ~930 KB nhị phân -> luôn nằm vùng siêu an toàn của GAS
  var PASS_THROUGH_MAX_BYTES = 500 * 1024;     // Ảnh JPEG/PNG <= 500 KB giữ nguyên bản gốc

  // Trạng thái bộ điều phối 3 luồng song song cho Instant Temp Upload
  var tempUploadQueue = [];
  var activeTempWorkers = 0;
  var activeCompressCount = 0;
  var compressWaiters = [];
  var hookGetCurrentUser = null;
  var hookShowToast = null;

  // =========================================================================
  // 1. NÉN ẢNH NÉT CAO FULL HD + GIẢI PHÓNG RAM CANVAS NGAY SAU TỪNG ẢNH
  // =========================================================================
  function acquireCompressSlot() {
    if (activeCompressCount < 2) {
      activeCompressCount++;
      return Promise.resolve();
    }
    return new Promise(function (resolve) {
      compressWaiters.push(resolve);
    });
  }

  function releaseCompressSlot() {
    activeCompressCount = Math.max(0, activeCompressCount - 1);
    if (compressWaiters.length > 0 && activeCompressCount < 2) {
      activeCompressCount++;
      var next = compressWaiters.shift();
      next();
    }
  }

  function getExtFromMimeOrName(mime, fileName) {
    var m = String(mime || "").toLowerCase();
    if (m === "image/jpeg" || m === "image/jpg") return "jpg";
    if (m === "image/png") return "png";
    if (m === "image/webp") return "webp";
    var clean = String(fileName || "").split("?")[0];
    var dot = clean.lastIndexOf(".");
    if (dot !== -1 && dot < clean.length - 1) {
      return clean.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
    }
    return "jpg";
  }

  function readFileAsBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var res = String(reader.result || "");
        resolve({
          base64: res.replace(/^data:[^;]+;base64,/, ""),
          mimeType: file.type || "image/jpeg",
          ext: getExtFromMimeOrName(file.type, file.name)
        });
      };
      reader.onerror = function () { reject(new Error("Không đọc được tệp ảnh")); };
      reader.readAsDataURL(file);
    });
  }

  async function compressFileHighQuality(fileOrBase64) {
    if (typeof fileOrBase64 === "string") {
      return {
        base64: fileOrBase64.replace(/^data:[^;]+;base64,/, ""),
        mimeType: "image/jpeg",
        ext: "jpg"
      };
    }

    var fType = String((fileOrBase64 && fileOrBase64.type) || "").toLowerCase();
    var isImg = fType.indexOf("image/") === 0 || /\.(jpe?g|png|webp|heic|heif|bmp)$/i.test(String((fileOrBase64 && fileOrBase64.name) || ""));
    if (!isImg) {
      return readFileAsBase64(fileOrBase64);
    }

    // Ảnh JPEG hoặc PNG đã nhỏ gọn <= 500 KB -> giữ nguyên bản gốc không nén chồng
    if (
      fileOrBase64 &&
      typeof fileOrBase64.size === "number" &&
      fileOrBase64.size <= PASS_THROUGH_MAX_BYTES &&
      /^image\/(jpe?g|png)$/i.test(fType)
    ) {
      return readFileAsBase64(fileOrBase64);
    }

    await acquireCompressSlot();
    try {
      return await new Promise(function (resolve, reject) {
        var objUrl = URL.createObjectURL(fileOrBase64);
        var img = new Image();
        img.onload = function () {
          try {
            var w = img.naturalWidth || img.width;
            var h = img.naturalHeight || img.height;
            if (w > MAX_DIMENSION || h > MAX_DIMENSION) {
              if (w >= h) {
                h = Math.round((h * MAX_DIMENSION) / w);
                w = MAX_DIMENSION;
              } else {
                w = Math.round((w * MAX_DIMENSION) / h);
                h = MAX_DIMENSION;
              }
            }

            var canvas = document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            var ctx = canvas.getContext("2d");
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);

            var dataUrl = canvas.toDataURL("image/jpeg", JPEG_QUALITY);
            var b64 = dataUrl.replace(/^data:image\/jpeg;base64,/, "");

            // Nếu ảnh quá nhiều chi tiết vẫn vượt ~930 KB -> hạ nhẹ sang 0.72 để đảm bảo POST siêu mượt
            if (b64.length > MAX_B64_TARGET_CHARS) {
              dataUrl = canvas.toDataURL("image/jpeg", JPEG_FALLBACK_QUALITY);
              b64 = dataUrl.replace(/^data:image\/jpeg;base64,/, "");
            }

            // Giải phóng RAM Canvas ngay sau từng ảnh (chống văng Safari iOS khi chọn 30–50 ảnh)
            canvas.width = 0;
            canvas.height = 0;
            URL.revokeObjectURL(objUrl);

            resolve({
              base64: b64,
              mimeType: "image/jpeg",
              ext: "jpg"
            });
          } catch (err) {
            URL.revokeObjectURL(objUrl);
            if (fileOrBase64.size <= 3 * 1024 * 1024) {
              readFileAsBase64(fileOrBase64).then(resolve, reject);
            } else {
              reject(err);
            }
          }
        };
        img.onerror = function () {
          URL.revokeObjectURL(objUrl);
          if (fileOrBase64.size <= 3 * 1024 * 1024) {
            readFileAsBase64(fileOrBase64).then(resolve, reject);
          } else {
            reject(new Error("Không giải mã được định dạng ảnh"));
          }
        };
        img.src = objUrl;
      });
    } finally {
      releaseCompressSlot();
    }
  }

  // =========================================================================
  // 2. XÂY DỰNG TÊN FILE CHUẨN SHAREPOINT (KHỚP 100% POWER AUTOMATE)
  // =========================================================================
  function pad2(n) { return String(n).padStart(2, "0"); }

  function sanitizeToken(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[đĐ]/g, "d")
      .replace(/[^A-Za-z0-9\-_]/g, "")
      .trim();
  }

  function buildTargetNameFallback(ticket, groupFolder, kind, meta, ext, seqIdx, totalCount, origAPI) {
    if (origAPI && typeof origAPI.buildSharePointTarget === "function") {
      try {
        var res = origAPI.buildSharePointTarget(ticket, groupFolder, kind, meta || {}, ext, seqIdx, totalCount);
        if (res && res.bufferFileName) return res;
      } catch (e) {}
    }

    var now = new Date();
    var todayStr = (origAPI && origAPI.todayISO)
      ? origAPI.todayISO()
      : (now.getFullYear() + "-" + pad2(now.getMonth() + 1) + "-" + pad2(now.getDate()));
    var onholdDate = String((ticket && ticket.onholdDate) || todayStr).slice(0, 10);
    var monthFolder = /^\d{4}-\d{2}/.test(onholdDate) ? onholdDate.slice(0, 7) : todayStr.slice(0, 7);
    var compactDate = onholdDate.replace(/[^0-9]/g, "").slice(0, 8) || todayStr.replace(/-/g, "");
    var modelTok = sanitizeToken((ticket && ticket.model) || "MODEL") || "MODEL";
    var rawJob = String((ticket && ticket.job) || "JOB").replace(/^job[\s:\-#]*/i, "").trim();
    var jobTok = sanitizeToken(rawJob) || "JOB";
    var idTok = sanitizeToken((ticket && ticket.id) || "0") || "0";
    var ticketFolder = compactDate + "_" + modelTok + "_" + jobTok + "_T" + idTok;

    var stamp = (origAPI && origAPI.compactDateTimeNow)
      ? origAPI.compactDateTimeNow()
      : (now.getFullYear() + pad2(now.getMonth() + 1) + pad2(now.getDate()) + "-" + pad2(now.getHours()) + pad2(now.getMinutes()));
    var curUser = (typeof hookGetCurrentUser === "function") ? hookGetCurrentUser() : null;
    var empTok = sanitizeToken((curUser && curUser.empId) || "000000") || "000000";
    var seqPart = totalCount > 1 ? ("_" + seqIdx) : "";
    var pltTok = sanitizeToken((meta && meta.palletNo) || "PLT") || "PLT";
    var safeExt = sanitizeToken(ext || "jpg").toLowerCase() || "jpg";

    var stdFileName = "";
    if (kind === "LOT") {
      stdFileName = "LOT_" + stamp + "_" + empTok + seqPart + "." + safeExt;
    } else if (kind === "RW_SINGLE") {
      var passNo = (meta && meta.passNo) || 1;
      stdFileName = "RW_" + pltTok + "_L" + passNo + "_" + stamp + "_" + empTok + seqPart + "." + safeExt;
    } else if (kind === "RW_BULK") {
      stdFileName = "RW_" + pltTok + "_ALL_" + stamp + "_" + empTok + seqPart + "." + safeExt;
    } else if (kind === "RELEASE") {
      stdFileName = "REL_" + pltTok + "_" + stamp + "_" + empTok + seqPart + "." + safeExt;
    } else if (kind === "NEWDEF") {
      var defTok = sanitizeToken((meta && meta.defectName) || "NewDef").slice(0, 36) || "NewDef";
      stdFileName = "NEWDEF_" + pltTok + "_" + defTok + "_" + stamp + "_" + empTok + seqPart + "." + safeExt;
    } else {
      stdFileName = "IMG_" + stamp + "_" + empTok + seqPart + "." + safeExt;
    }

    var grp = String(groupFolder || "Lot_Onhold").trim();
    return {
      stdFileName: stdFileName,
      bufferFileName: monthFolder + "@@" + ticketFolder + "@@" + grp + "@@" + stdFileName,
      evidenceFolderUrl: (ticket && ticket.evidenceFolderUrl) || ""
    };
  }

  // =========================================================================
  // 3. ENGINE ĐẨY ẢNH BẰNG FETCH() CHUẨN CORS-SIMPLE (KHÔNG OPTIONS PREFLIGHT)
  // =========================================================================
  function fireDeleteTempFile(cfg, tempFileId) {
    if (!cfg || !cfg.url || !tempFileId) return;
    try {
      fetch(cfg.url.trim(), {
        method: "POST",
        redirect: "follow",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({
          apiKey: cfg.apiKey || DEFAULT_API_KEY,
          action: "DELETE_TEMP_FILE",
          tempFileId: String(tempFileId)
        })
      }).catch(function () {});
    } catch (e) {}
  }

  async function sendSingleTempUploadFetch(item, cfg, renderFn) {
    if (item.cancelled) return { ok: false, cancelled: true };

    var tempName = "TMP_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6) + "." + (item.compressedExt || "jpg");
    var payloadStr = JSON.stringify({
      apiKey: cfg.apiKey || DEFAULT_API_KEY,
      action: "UPLOAD_TEMP_FILE",
      tempFileName: tempName,
      mimeType: item.compressedMime || "image/jpeg",
      fileContentBase64: item.compressedBase64
    });

    // Tiến độ mượt 30% -> 92% trong lúc fetch() đẩy gói ~250KB lên Google Drive (~1–2s)
    item.progress = Math.max(item.progress, 32);
    renderFn();
    if (item.simTimer) clearInterval(item.simTimer);
    item.simTimer = setInterval(function () {
      if (item.cancelled) {
        clearInterval(item.simTimer);
        item.simTimer = null;
        return;
      }
      if (item.progress < 92) {
        item.progress += item.progress < 70 ? 8 : 3;
        if (item.progress > 92) item.progress = 92;
        renderFn();
      }
    }, 260);

    var timeoutId = null;
    var controller = (typeof AbortController !== "undefined") ? new AbortController() : null;
    if (controller) {
      timeoutId = setTimeout(function () {
        try { controller.abort(); } catch (e) {}
      }, FETCH_TIMEOUT_MS);
    }

    try {
      var fetchOpts = {
        method: "POST",
        redirect: "follow",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: payloadStr
      };
      if (controller) fetchOpts.signal = controller.signal;

      var res = await fetch(cfg.url.trim(), fetchOpts);
      if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
      if (item.simTimer) { clearInterval(item.simTimer); item.simTimer = null; }

      var txt = await res.text();
      var json = null;
      try {
        json = JSON.parse(txt || "{}");
      } catch (parseErr) {
        return { ok: false, error: "Server trả về không phải JSON (HTTP " + res.status + ")" };
      }

      var returnedId = (json && (json.tempFileId || json.fileId || json.id)) || "";

      // Nếu IPQC vừa bấm X xóa ảnh đúng lúc request đang bay -> xóa ngay file tạm vừa tạo trên Drive
      if (item.cancelled) {
        if (returnedId) fireDeleteTempFile(cfg, returnedId);
        return { ok: false, cancelled: true };
      }

      if (res.ok && json && json.ok && returnedId) {
        return {
          ok: true,
          tempFileId: String(returnedId),
          sizeBytes: json.sizeBytes || item.sizeBytes
        };
      }

      return {
        ok: false,
        error: (json && json.error) || ("HTTP " + res.status)
      };
    } catch (err) {
      if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
      if (item.simTimer) { clearInterval(item.simTimer); item.simTimer = null; }
      if (item.cancelled) return { ok: false, cancelled: true };
      var isAbort = err && (err.name === "AbortError" || /abort/i.test(String(err.message || "")));
      return {
        ok: false,
        error: isAbort ? "Quá thời gian tải (Timeout)" : ("Lỗi kết nối: " + ((err && err.message) || "Mạng"))
      };
    }
  }

  async function processSingleTempTask(task) {
    var item = task.item;
    var renderFn = task.renderFn;
    var validateFn = task.validateFn;
    var getBridgeCfg = task.getBridgeCfg;

    if (item.cancelled) return;

    item.status = "UPLOADING";
    item.progress = 10;
    item.errorMsg = "";
    renderFn();
    validateFn();

    // 1. Nén ảnh nét cao HD (1920px, JPEG 0.82 -> ~250KB) trước khi gửi
    try {
      if (!item.compressedBase64) {
        var compressed = await compressFileHighQuality(item.rawFile);
        if (item.cancelled) return;
        item.compressedBase64 = compressed.base64;
        item.compressedMime = compressed.mimeType;
        item.compressedExt = compressed.ext;
      }
      item.progress = 28;
      renderFn();
    } catch (compErr) {
      if (item.cancelled) return;
      item.status = "ERROR";
      item.errorMsg = (compErr && compErr.message) || "Không xử lý được ảnh";
      renderFn();
      validateFn();
      return;
    }

    var cfg = getBridgeCfg();
    if (!cfg || !cfg.url) {
      item.progress = 100;
      item.status = "DONE";
      renderFn();
      validateFn();
      return;
    }

    // 2. Đẩy vào vùng tạm bằng fetch() kèm Auto-Retry tối đa 3 lần
    var lastErr = "Lỗi tải ảnh";
    for (var attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      if (item.cancelled) return;
      if (attempt > 1) {
        item.progress = 30;
        renderFn();
        await new Promise(function (r) { setTimeout(r, attempt === 2 ? 900 : 2000); });
        if (item.cancelled) return;
      }

      var res = await sendSingleTempUploadFetch(item, cfg, renderFn);
      if (item.cancelled) return;
      if (res.ok) {
        item.tempFileId = res.tempFileId || "";
        item.fileId = res.tempFileId || "";
        item.progress = 100;
        item.status = "DONE";
        item.errorMsg = "";
        renderFn();
        validateFn();
        return;
      }
      lastErr = res.error || "Lỗi kết nối";
    }

    if (!item.cancelled) {
      item.status = "ERROR";
      item.errorMsg = lastErr;
      renderFn();
      validateFn();
    }
  }

  function kickTempWorkers() {
    while (activeTempWorkers < MAX_CONCURRENCY && tempUploadQueue.length > 0) {
      var task = tempUploadQueue.shift();
      if (!task || !task.item || task.item.cancelled) continue;
      activeTempWorkers++;
      (function (t) {
        processSingleTempTask(t)
          .catch(function (err) {
            if (!t.item.cancelled) {
              t.item.status = "ERROR";
              t.item.errorMsg = (err && err.message) || "Lỗi không xác định";
              t.renderFn();
              t.validateFn();
            }
          })
          .finally(function () {
            activeTempWorkers = Math.max(0, activeTempWorkers - 1);
            kickTempWorkers();
          });
      })(task);
    }
  }

  function enqueueTempUploadItem(item, renderFn, validateFn, getBridgeCfg) {
    tempUploadQueue = tempUploadQueue.filter(function (t) { return t.item !== item; });
    if (item.simTimer) { clearInterval(item.simTimer); item.simTimer = null; }

    item.cancelled = false;
    item.status = "PENDING";
    item.progress = 4;
    item.errorMsg = "";
    renderFn();
    validateFn();

    tempUploadQueue.push({
      item: item,
      renderFn: renderFn,
      validateFn: validateFn,
      getBridgeCfg: getBridgeCfg
    });
    kickTempWorkers();
  }

  // =========================================================================
  // 4. TỰ ĐỘNG NÂNG CẤP TRỰC TIẾP window.IPQC_API (KHÔNG CẦN SỬA api.js)
  // =========================================================================
  function patchIpqcApi(API) {
    if (!API || API.__hdParallelPatchedV4) return;
    API.__hdParallelPatchedV4 = true;

    var origAPI = {
      configure: API.configure,
      buildSharePointTarget: API.buildSharePointTarget,
      todayISO: API.todayISO,
      compactDateTimeNow: API.compactDateTimeNow,
      formatBytes: API.formatBytes,
      getFileExtension: API.getFileExtension
    };

    if (typeof origAPI.configure === "function") {
      API.configure = function (hooks) {
        if (hooks && typeof hooks.getCurrentUser === "function") hookGetCurrentUser = hooks.getCurrentUser;
        if (hooks && typeof hooks.showToast === "function") hookShowToast = hooks.showToast;
        return origAPI.configure.apply(API, arguments);
      };
    }

    API.areAllUploadsComplete = function (list) {
      return (list || []).every(function (item) {
        return item && (item.status === "DONE" || item.status === "UPLOADED");
      });
    };

    API.hasActiveOrErrorUploads = function (list) {
      return (list || []).some(function (item) {
        return item && item.status !== "DONE" && item.status !== "UPLOADED";
      });
    };

    API.abortUploadItem = function (item, deleteTempOnServer) {
      if (!item) return;
      item.cancelled = true;
      tempUploadQueue = tempUploadQueue.filter(function (t) { return t.item !== item; });
      if (item.simTimer) { clearInterval(item.simTimer); item.simTimer = null; }
      if (deleteTempOnServer && item.tempFileId && item.status !== "UPLOADED") {
        fireDeleteTempFile(API.getBridgeConfig(), item.tempFileId);
        item.tempFileId = "";
      }
      item.compressedBase64 = "";
    };

    API.clearUploadArray = function (list, deleteTempOnServer) {
      if (!Array.isArray(list)) return;
      for (var i = 0; i < list.length; i++) {
        API.abortUploadItem(list[i], !!deleteTempOnServer);
      }
      list.length = 0;
    };

    API.startInstantFileUpload = function (item, renderFn, validateFn) {
      if (!item) return;
      enqueueTempUploadItem(item, renderFn, validateFn, API.getBridgeConfig);
    };

    API.handleInstantFileSelection = function (fileList, targetArray, scope, groupFolder, kind, meta, renderFn, validateFn) {
      var rejected = [];
      for (var i = 0; i < fileList.length; i++) {
        var f = fileList[i];
        if (!f) continue;
        if (f.size > MAX_INPUT_FILE_BYTES) {
          var sizeTxt = origAPI.formatBytes ? origAPI.formatBytes(f.size) : (Math.round(f.size / 1048576) + " MB");
          rejected.push(f.name + " (" + sizeTxt + ")");
          continue;
        }
        var ext = origAPI.getFileExtension ? origAPI.getFileExtension(f.name) : getExtFromMimeOrName(f.type, f.name);
        var item = {
          uid: "up_" + Date.now() + "_" + i + "_" + Math.random().toString(36).slice(2, 6),
          rawFile: f,
          originalName: f.name,
          ext: ext || "jpg",
          sizeBytes: f.size,
          mimeType: f.type || "image/jpeg",
          compressedBase64: "",
          compressedMime: "image/jpeg",
          compressedExt: "jpg",
          stdFileName: "",
          bufferFileName: "",
          evidenceFolderUrl: "",
          tempFileId: "",
          fileId: "",
          progress: 0,
          status: "PENDING",
          errorMsg: "",
          cancelled: false,
          simTimer: null
        };
        targetArray.push(item);
        enqueueTempUploadItem(item, renderFn, validateFn, API.getBridgeConfig);
      }
      if (rejected.length > 0 && typeof hookShowToast === "function") {
        hookShowToast("Chặn ảnh quá lớn (> 25 MB): " + rejected[0], 3500);
      }
      renderFn();
      validateFn();
    };

    API.uploadPreparedFilesToDrive = async function (fileItems, ticket, groupFolder, kind, meta, renderFn, statusCb) {
      var list = Array.isArray(fileItems) ? fileItems.filter(function (it) { return it && !it.cancelled; }) : [];
      var stdNames = [];
      var origNames = [];
      var folderUrl = (ticket && ticket.evidenceFolderUrl) || "";
      var failedCount = 0;

      if (list.length === 0) {
        return { stdNamesJoined: "", origNamesJoined: "", evidenceFolderUrl: folderUrl, failedCount: 0 };
      }

      var cfg = API.getBridgeConfig();
      var totalCount = list.length;

      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        var extOut = it.compressedExt || it.ext || "jpg";
        var target = buildTargetNameFallback(ticket, groupFolder, kind, meta || {}, extOut, i + 1, totalCount, origAPI);
        it.stdFileName = target.stdFileName;
        it.bufferFileName = target.bufferFileName;
        if (target.evidenceFolderUrl) {
          it.evidenceFolderUrl = target.evidenceFolderUrl;
          folderUrl = target.evidenceFolderUrl;
        }
      }

      if (!cfg || !cfg.url) {
        for (var k = 0; k < list.length; k++) {
          list[k].status = "UPLOADED";
          list[k].progress = 100;
          stdNames.push(list[k].stdFileName);
          origNames.push(list[k].originalName);
        }
        if (typeof renderFn === "function") renderFn();
        return {
          stdNamesJoined: stdNames.join(" | "),
          origNamesJoined: origNames.join(", "),
          evidenceFolderUrl: folderUrl,
          failedCount: 0
        };
      }

      var commitCandidates = [];
      var fallbackDirect = [];
      for (var c = 0; c < list.length; c++) {
        if (list[c].tempFileId) {
          commitCandidates.push(list[c]);
        } else {
          fallbackDirect.push(list[c]);
        }
      }

      // 1. Chuyển hàng loạt các ảnh đã nằm sẵn trong IPQC_Temp_Uploads sang IPQC_SP_Buffer (~1 giây)
      if (commitCandidates.length > 0) {
        if (typeof statusCb === "function") {
          statusCb("Đang chuyển " + commitCandidates.length + " ảnh vào SharePoint...");
        }
        for (var pos = 0; pos < commitCandidates.length; pos += COMMIT_BATCH_SIZE) {
          var slice = commitCandidates.slice(pos, pos + COMMIT_BATCH_SIZE);
          var commitOkSet = {};
          try {
            var res = await API.postBridge({
              action: "COMMIT_TEMP_FILES",
              files: slice.map(function (x) {
                return { tempFileId: x.tempFileId, bufferFileName: x.bufferFileName };
              })
            });
            var committedArr = (res && Array.isArray(res.committed)) ? res.committed : [];
            for (var m = 0; m < committedArr.length; m++) {
              commitOkSet[String(committedArr[m].tempFileId || committedArr[m].fileId || "")] = true;
            }
          } catch (commitErr) {
            console.warn("COMMIT_TEMP_FILES batch failed, fallback direct:", commitErr);
          }

          for (var s = 0; s < slice.length; s++) {
            var itS = slice[s];
            if (commitOkSet[String(itS.tempFileId)]) {
              itS.status = "UPLOADED";
              itS.progress = 100;
              itS.tempFileId = "";
              itS.compressedBase64 = "";
              stdNames.push(itS.stdFileName);
              origNames.push(itS.originalName);
            } else {
              fallbackDirect.push(itS);
            }
          }
          if (typeof renderFn === "function") renderFn();
        }
      }

      // 2. Fallback: đẩy trực tiếp qua UPLOAD_PHOTO_BATCH nếu có ảnh chưa kịp commit
      if (fallbackDirect.length > 0) {
        if (typeof statusCb === "function") {
          statusCb("Đang đẩy bổ sung " + fallbackDirect.length + " ảnh...");
        }
        for (var fPos = 0; fPos < fallbackDirect.length; fPos += FALLBACK_BATCH_SIZE) {
          var fSlice = fallbackDirect.slice(fPos, fPos + FALLBACK_BATCH_SIZE);
          var payloadFiles = [];
          for (var j = 0; j < fSlice.length; j++) {
            var fItem = fSlice[j];
            try {
              if (!fItem.compressedBase64 && fItem.rawFile) {
                var cRes = await compressFileHighQuality(fItem.rawFile);
                fItem.compressedBase64 = cRes.base64;
                fItem.compressedMime = cRes.mimeType;
              }
              if (fItem.compressedBase64) {
                payloadFiles.push({
                  fileName: fItem.bufferFileName,
                  base64: fItem.compressedBase64,
                  mimeType: fItem.compressedMime || "image/jpeg"
                });
              }
            } catch (e) {}
          }

          var uploadedSet = {};
          if (payloadFiles.length > 0) {
            try {
              var bRes = await API.postBridge({
                action: "UPLOAD_PHOTO_BATCH",
                files: payloadFiles
              });
              var okNames = [].concat((bRes && bRes.uploaded) || [], (bRes && bRes.skipped) || []);
              for (var u = 0; u < okNames.length; u++) uploadedSet[okNames[u]] = true;
            } catch (batchErr) {
              console.warn("UPLOAD_PHOTO_BATCH fallback failed:", batchErr);
            }
          }

          for (var k2 = 0; k2 < fSlice.length; k2++) {
            var itF = fSlice[k2];
            if (uploadedSet[itF.bufferFileName]) {
              itF.status = "UPLOADED";
              itF.progress = 100;
              itF.compressedBase64 = "";
              stdNames.push(itF.stdFileName);
              origNames.push(itF.originalName);
            } else {
              itF.status = "ERROR";
              itF.errorMsg = "Chưa đẩy được";
              failedCount++;
            }
          }
          if (typeof renderFn === "function") renderFn();
        }
      }

      return {
        stdNamesJoined: stdNames.join(" | "),
        origNamesJoined: origNames.join(", "),
        evidenceFolderUrl: folderUrl,
        failedCount: failedCount
      };
    };
  }

  if (global.IPQC_API) {
    patchIpqcApi(global.IPQC_API);
  }

  // =========================================================================
  // 5. MODULE DỰ PHÒNG ĐỘC LẬP (INDEXEDDB BACKGROUND QUEUE)
  // =========================================================================
  var endpointUrl = "";
  var apiKey = DEFAULT_API_KEY;
  var isProcessingBg = false;
  var activeBgWorkers = 0;
  var bgQueue = [];
  var dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve) {
      if (!global.indexedDB) return resolve(null);
      try {
        var req = global.indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = function (e) {
          var db = e.target.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: "fileName" });
          }
        };
        req.onsuccess = function (e) { resolve(e.target.result); };
        req.onerror = function () { resolve(null); };
      } catch (err) {
        resolve(null);
      }
    });
    return dbPromise;
  }

  async function idbPut(record) {
    var db = await openDB();
    if (!db) return;
    return new Promise(function (resolve) {
      try {
        var tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(record);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
      } catch (err) { resolve(); }
    });
  }

  async function idbDeleteMany(fileNames) {
    var db = await openDB();
    if (!db || !fileNames || !fileNames.length) return;
    return new Promise(function (resolve) {
      try {
        var tx = db.transaction(STORE_NAME, "readwrite");
        var store = tx.objectStore(STORE_NAME);
        for (var i = 0; i < fileNames.length; i++) store.delete(fileNames[i]);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
      } catch (err) { resolve(); }
    });
  }

  async function idbGetAll() {
    var db = await openDB();
    if (!db) return [];
    return new Promise(function (resolve) {
      try {
        var tx = db.transaction(STORE_NAME, "readonly");
        var req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { resolve([]); };
      } catch (err) { resolve([]); }
    });
  }

  async function postBgBatch(batch) {
    var url = endpointUrl || (global.IPQC_API && global.IPQC_API.getBridgeConfig().url) || "";
    var key = apiKey || (global.IPQC_API && global.IPQC_API.getBridgeConfig().apiKey) || DEFAULT_API_KEY;
    if (!url) return false;
    var payload = JSON.stringify({
      apiKey: key,
      action: "UPLOAD_PHOTO_BATCH",
      files: batch.map(function (x) { return { fileName: x.fileName, base64: x.base64, mimeType: x.mimeType }; })
    });
    for (var attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        var res = await fetch(url, {
          method: "POST",
          redirect: "follow",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: payload
        });
        if (!res.ok) throw new Error("HTTP " + res.status);
        var json = await res.json();
        if (json && json.ok) return true;
      } catch (err) {
        if (attempt < MAX_RETRIES) await new Promise(function (r) { setTimeout(r, attempt * 1200); });
      }
    }
    return false;
  }

  async function bgWorkerLoop() {
    activeBgWorkers++;
    try {
      while (bgQueue.length > 0) {
        var batch = bgQueue.splice(0, FALLBACK_BATCH_SIZE);
        var ok = await postBgBatch(batch);
        if (ok) await idbDeleteMany(batch.map(function (b) { return b.fileName; }));
      }
    } finally {
      activeBgWorkers = Math.max(0, activeBgWorkers - 1);
      if (activeBgWorkers === 0) isProcessingBg = false;
    }
  }

  function kickBgWorkers() {
    if (bgQueue.length === 0) return;
    isProcessingBg = true;
    var needed = Math.min(MAX_CONCURRENCY - activeBgWorkers, Math.ceil(bgQueue.length / FALLBACK_BATCH_SIZE));
    for (var i = 0; i < needed; i++) bgWorkerLoop();
  }

  async function enqueue(items) {
    if (!items || !items.length) return;
    for (var i = 0; i < items.length; i += 2) {
      var pair = items.slice(i, i + 2);
      var list = await Promise.all(pair.map(async function (it) {
        try {
          var c = await compressFileHighQuality(it.file || it.base64);
          var rec = { fileName: it.fileName, base64: c.base64, mimeType: c.mimeType, ts: Date.now() };
          await idbPut(rec);
          return rec;
        } catch (e) { return null; }
      }));
      for (var k = 0; k < list.length; k++) if (list[k]) bgQueue.push(list[k]);
      kickBgWorkers();
    }
  }

  async function resumePending() {
    if (isProcessingBg) return;
    var pending = await idbGetAll();
    if (!pending.length) return;
    bgQueue = pending.slice();
    kickBgWorkers();
  }

  function init(gasWebAppUrl, secretKey) {
    endpointUrl = String(gasWebAppUrl || "").trim();
    if (secretKey) apiKey = String(secretKey).trim();
    if (global.IPQC_API) patchIpqcApi(global.IPQC_API);
    setTimeout(resumePending, 1500);
  }

  global.IPQCPhotoUploader = {
    init: init,
    enqueue: enqueue,
    resumePending: resumePending,
    compressFile: compressFileHighQuality,
    patchIpqcApi: patchIpqcApi
  };
})(window);

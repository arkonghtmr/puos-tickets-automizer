// ============================================================================
// ПУОС — Автопечать Реестра ЭД | Service Worker (background.js)
// Отвечает за:
//  1) Переключение боковой панели по клику на иконку расширения
//  2) Проверку и 1-клик обновление с GitHub (Native Messaging)
//  3) Сохранение объединённого PDF в IndexedDB и открытие страницы печати print.html
// ============================================================================

const DB_NAME = "puos_tickets_pdf_db";
const DB_VERSION = 1;
const STORE_NAME = "pdfs";
const NATIVE_HOST_NAME = "com.puos.tickets_updater";
const notificationTargets = new Map(); // notificationId -> { tabId, windowId }
let lastOpenedResultTab = null; // { tabId, windowId }

// ----------------------------------------------------------------------------
// Утилиты версий и GitHub
// ----------------------------------------------------------------------------

function compareVersions(a, b) {
  const pa = String(a || "0").replace(/^v/i, "").split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b || "0").replace(/^v/i, "").split(".").map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function normalizeRepo(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const m = s.match(/github\.com\/([^/\s]+\/[^/\s#?]+)/i);
  const repo = m ? m[1] : s;
  return repo.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
}

async function fetchRemoteJson(repo, branch, filePath) {
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(branch)}`;
  try {
    const res = await fetch(apiUrl, {
      cache: "no-store",
      headers: { Accept: "application/vnd.github.raw+json" },
    });
    if (res.ok) {
      return await res.json();
    }
  } catch (_) {}

  const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${filePath}?t=${Date.now()}`;
  const rawRes = await fetch(rawUrl, { cache: "no-store" });
  if (!rawRes.ok) {
    throw new Error(`Сервер обновлений вернул HTTP ${rawRes.status}`);
  }
  return await rawRes.json();
}

async function fetchRemoteManifest(repo, branch, path) {
  const cleanPath = String(path || "current").replace(/^\/+|\/+$/g, "");
  const manifestPath = cleanPath ? `${cleanPath}/manifest.json` : "manifest.json";
  return await fetchRemoteJson(repo, branch, manifestPath);
}

async function fetchRemoteChangelog(repo, branch, path, remoteVersion) {
  const cleanPath = String(path || "current").replace(/^\/+|\/+$/g, "");
  const changelogPath = cleanPath ? `${cleanPath}/changelog.json` : "changelog.json";

  // 1. Сначала пробуем changelog.json из репозитория
  try {
    const data = await fetchRemoteJson(repo, branch, changelogPath);
    if (data && Array.isArray(data.items) && data.items.length > 0) {
      return {
        title: String(data.title || "").trim(),
        items: data.items.map((x) => String(x || "").trim()).filter(Boolean),
      };
    }
  } catch (_) {}

  // 2. Резерв: берём описание последнего коммита на ветке (формат «vX.Y.Z: Заголовок» + «- пункт»)
  try {
    const commitUrl = `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`;
    const res = await fetch(commitUrl, {
      cache: "no-store",
      headers: { Accept: "application/vnd.github+json" },
    });
    if (res.ok) {
      const json = await res.json();
      const message = (json && json.commit && json.commit.message) || "";
      const lines = message
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length > 0) {
        const title = lines[0].replace(/^(?:Release\s+)?v?\d+\.\d+\.\d+[:\s—–-]*/i, "").trim();
        const items = lines
          .slice(1)
          .filter((l) => /^[-•*]\s+/.test(l))
          .map((l) => l.replace(/^[-•*]\s+/, "").trim())
          .filter(Boolean);
        if (title || items.length > 0) {
          return { title, items };
        }
      }
    }
  } catch (_) {}

  return { title: remoteVersion ? `Версия v${remoteVersion}` : "", items: [] };
}

async function isBannerDismissedInSession(version) {
  try {
    if (!chrome.storage || !chrome.storage.session) return false;
    const data = await chrome.storage.session.get("puos_dismissed_update_ver");
    return Boolean(data && data.puos_dismissed_update_ver && data.puos_dismissed_update_ver === String(version || ""));
  } catch (_) {
    return false;
  }
}

async function setBannerDismissedInSession(version) {
  try {
    if (!chrome.storage || !chrome.storage.session) return;
    await chrome.storage.session.set({
      puos_dismissed_update_ver: String(version || ""),
    });
  } catch (_) {}
}

// ----------------------------------------------------------------------------
// IndexedDB для хранения объединённого PDF (доступен из print.html)
// ----------------------------------------------------------------------------

function openPdfDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open error"));
  });
}

async function saveMergedPdfToDb(record) {
  const db = await openPdfDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      // Чистим старые записи старше 2 часов, чтобы не копить мегабайты
      const cutoff = Date.now() - 2 * 60 * 60 * 1000;
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          if (cursor.value && cursor.value.createdAt && cursor.value.createdAt < cutoff) {
            cursor.delete();
          }
          cursor.continue();
        }
      };
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("IndexedDB write error"));
    });
  } finally {
    db.close();
  }
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

// ----------------------------------------------------------------------------
// Порт передачи объединённого PDF или файла отчёта (.xlsx) по чанкам из content.js
// ----------------------------------------------------------------------------

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "PUOS_PDF_UPLOAD" && port.name !== "PUOS_REPORT_UPLOAD") return;

  const isReport = port.name === "PUOS_REPORT_UPLOAD";
  let meta = null;
  const chunks = [];
  const pdfItems = [];

  port.onMessage.addListener(async (msg) => {
    try {
      if (!msg || !msg.type) return;

      if (msg.type === "INIT") {
        meta = msg.meta || {};
        chunks.length = 0;
        pdfItems.length = 0;
        return;
      }

      if (msg.type === "CHUNK" && typeof msg.data === "string") {
        chunks.push(base64ToUint8Array(msg.data));
        return;
      }

      if (msg.type === "PDF_ITEM" && typeof msg.data === "string") {
        pdfItems.push({
          edNumber: String(msg.edNumber || ""),
          blob: new Blob([base64ToUint8Array(msg.data)], { type: "application/pdf" }),
        });
        return;
      }

      if (msg.type === "COMMIT") {
        const mimeType = isReport
          ? (meta && meta.mimeType) ||
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : "application/pdf";
        const blob = chunks.length > 0 ? new Blob(chunks, { type: mimeType }) : null;
        const prefix = isReport ? "rep" : "pdf";
        const id = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        await saveMergedPdfToDb({
          id,
          kind: isReport ? "report" : "pdf",
          createdAt: Date.now(),
          blob,
          pdfItems: !isReport && pdfItems.length > 0 ? pdfItems : null,
          filename: (meta && meta.filename) || (isReport ? "ПУОС_Отчет.xlsx" : "ПУОС_ЭД.pdf"),
          periodLabel: (meta && meta.periodLabel) || "",
          reportId: (meta && meta.reportId) || "",
          docCount: (meta && meta.docCount) || pdfItems.length || 0,
          pageCount: (meta && meta.pageCount) || 0,
          failedDocs: (meta && meta.failedDocs) || [],
        });

        chunks.length = 0;
        pdfItems.length = 0;

        const autoPrint = msg.autoPrint === true;
        const autoDownload = msg.autoDownload === true;
        const page = isReport ? "report.html" : "print.html";
        const qs = new URLSearchParams({ id });
        if (autoPrint) qs.set("autoprint", "1");
        if (autoDownload) qs.set("autodownload", "1");
        const url = chrome.runtime.getURL(`${page}?${qs.toString()}`);

        const createdTab = await chrome.tabs.create({ url, active: true });
        if (createdTab && createdTab.id) {
          lastOpenedResultTab = { tabId: createdTab.id, windowId: createdTab.windowId };
        }
        port.postMessage({ ok: true, id, tabId: createdTab ? createdTab.id : null });
      }
    } catch (err) {
      try {
        port.postMessage({ ok: false, error: err.message || String(err) });
      } catch (_) {}
    }
  });
});

// ----------------------------------------------------------------------------
// Клик по иконке расширения в панели браузера
// ----------------------------------------------------------------------------

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "PUOS_TOGGLE_PANEL" });
  } catch (err) {
    console.warn("PUOS extension: unable to reach tab, open https://puos.mos.ru and reload once.", err);
  }
});

// ----------------------------------------------------------------------------
// Клик по системному уведомлению: возвращаем пользователя на готовую вкладку
// ----------------------------------------------------------------------------

if (chrome.notifications && chrome.notifications.onClicked) {
  chrome.notifications.onClicked.addListener(async (notifId) => {
    const target = notificationTargets.get(notifId);
    notificationTargets.delete(notifId);
    try {
      chrome.notifications.clear(notifId);
    } catch (_) {}
    if (!target) return;
    try {
      if (target.windowId != null) {
        await chrome.windows.update(target.windowId, { focused: true });
      }
      if (target.tabId != null) {
        await chrome.tabs.update(target.tabId, { active: true });
      }
    } catch (_) {}
  });
}

// ----------------------------------------------------------------------------
// Сообщения от content.js (обновления, перезапуск, уведомления)
// ----------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "PUOS_SHOW_NOTIFICATION") {
    try {
      if (!chrome.notifications || !chrome.notifications.create) {
        sendResponse({ ok: false, error: "notifications API unavailable" });
        return;
      }
      const notifId = `puos_done_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const preferResultTab = Boolean(msg.preferResultTab && lastOpenedResultTab);
      const targetTabId = preferResultTab
        ? lastOpenedResultTab.tabId
        : sender && sender.tab
        ? sender.tab.id
        : null;
      const targetWindowId = preferResultTab
        ? lastOpenedResultTab.windowId
        : sender && sender.tab
        ? sender.tab.windowId
        : null;

      if (targetTabId != null || targetWindowId != null) {
        notificationTargets.set(notifId, { tabId: targetTabId, windowId: targetWindowId });
      }

      chrome.notifications.create(
        notifId,
        {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icon.png"),
          title: String(msg.title || "ПУОС — Автопечать ЭД"),
          message: String(msg.message || "Работа выполнена."),
          priority: 1,
          silent: true, // Звук воспроизводится мягким сигналом в расширении, без двойного писка ОС
        },
        () => {
          void chrome.runtime.lastError;
          sendResponse({ ok: true, id: notifId });
        }
      );
    } catch (err) {
      sendResponse({ ok: false, error: err.message || String(err) });
    }
    return true;
  }

  if (msg.type === "PUOS_RELOAD_EXTENSION") {
    sendResponse({ ok: true });
    setTimeout(() => {
      chrome.runtime.reload();
    }, 120);
    return;
  }

  if (msg.type === "PUOS_RUN_NATIVE_UPDATE") {
    const repo = normalizeRepo(msg.repo);
    const branch = (msg.branch || "main").trim() || "main";
    const path = (msg.path ?? "current").trim();

    try {
      chrome.runtime.sendNativeMessage(
        NATIVE_HOST_NAME,
        { action: "update", repo, branch, path },
        (resp) => {
          if (chrome.runtime.lastError) {
            const errText = chrome.runtime.lastError.message || "Native host error";
            const needsInstall = /not found|specified native messaging host/i.test(errText);
            sendResponse({ ok: false, needsInstall, error: errText });
            return;
          }
          if (!resp || !resp.ok) {
            sendResponse({
              ok: false,
              needsInstall: false,
              error: (resp && resp.error) || "Неизвестная ошибка обновления",
            });
            return;
          }
          sendResponse({ ok: true, version: resp.version || "" });
          setTimeout(() => {
            chrome.runtime.reload();
          }, 180);
        }
      );
    } catch (err) {
      sendResponse({ ok: false, needsInstall: true, error: err.message || String(err) });
    }
    return true;
  }

  if (msg.type === "PUOS_DISMISS_UPDATE_BANNER") {
    setBannerDismissedInSession(msg.version || "").then(() => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "PUOS_CHECK_UPDATE") {
    (async () => {
      try {
        const localVersion = chrome.runtime.getManifest().version;
        const repo = normalizeRepo(msg.repo);
        const branch = (msg.branch || "main").trim() || "main";
        const path = (msg.path ?? "current").trim();

        if (!repo || !repo.includes("/")) {
          sendResponse({
            ok: false,
            error: "Укажите GitHub-репозиторий в формате логин/репозиторий",
            localVersion,
          });
          return;
        }

        const remoteManifest = await fetchRemoteManifest(repo, branch, path);
        const remoteVersion = remoteManifest.version || "0.0.0";
        const hasUpdate = compareVersions(remoteVersion, localVersion) > 0;
        const bannerDismissed = hasUpdate
          ? await isBannerDismissedInSession(remoteVersion)
          : false;
        const changelog = hasUpdate
          ? await fetchRemoteChangelog(repo, branch, path, remoteVersion)
          : null;

        sendResponse({
          ok: true,
          localVersion,
          remoteVersion,
          hasUpdate,
          bannerDismissed,
          changelog,
          repo,
          branch,
          zipUrl: `https://github.com/${repo}/archive/refs/heads/${encodeURIComponent(branch)}.zip`,
          repoUrl: `https://github.com/${repo}`,
        });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err.message || String(err),
          localVersion: chrome.runtime.getManifest().version,
        });
      }
    })();
    return true;
  }
});

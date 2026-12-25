// ============================================================================
// ПУОС — Автопечать Реестра ЭД | MAIN-world перехватчик PDF и отчётов (page_hook.js)
// Работает ТОЛЬКО в момент, когда расширение нажало «Открыть в формате PDF»
// или «Скачать» в разделе «Отчёты». В обычной работе пользователя полностью прозрачен.
// ============================================================================
(() => {
  if (window.__PUOS_PDF_HOOK_INSTALLED__) return;
  window.__PUOS_PDF_HOOK_INSTALLED__ = true;

  const ORIG_CREATE_OBJECT_URL = URL.createObjectURL.bind(URL);
  const ORIG_REVOKE_OBJECT_URL = URL.revokeObjectURL.bind(URL);
  const ORIG_WINDOW_OPEN = window.open.bind(window);
  const ORIG_ANCHOR_CLICK = HTMLAnchorElement.prototype.click;
  const ORIG_FETCH = typeof window.fetch === "function" ? window.fetch.bind(window) : null;

  let activeToken = null;
  let activeKind = "pdf"; // "pdf" | "report"
  let deliveredToken = null;
  const blobRegistry = new Map(); // blobUrl -> Blob

  function isPdfBytes(u8) {
    if (!u8 || u8.byteLength < 8) return false;
    const limit = Math.min(u8.byteLength - 5, 1024);
    for (let i = 0; i <= limit; i++) {
      if (
        u8[i] === 0x25 && // %
        u8[i + 1] === 0x50 && // P
        u8[i + 2] === 0x44 && // D
        u8[i + 3] === 0x46 && // F
        u8[i + 4] === 0x2d // -
      ) {
        return true;
      }
    }
    return false;
  }

  function isReportBytes(u8, mimeType, filename) {
    if (!u8 || u8.byteLength < 16) return false;
    // 1. XLSX / ZIP (PK\x03\x04)
    if (u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04) {
      return true;
    }
    // 2. XLS (OLE2 compound file: D0 CF 11 E0)
    if (u8[0] === 0xd0 && u8[1] === 0xcf && u8[2] === 0x11 && u8[3] === 0xe0) {
      return true;
    }
    // 3. CSV / текстовый отчёт по расширению или MIME (не HTML-ошибка и не JSON)
    const mime = String(mimeType || "").toLowerCase();
    const fname = String(filename || "").toLowerCase();
    if (/spreadsheet|excel|ms-excel|csv/.test(mime) || /\.(xlsx|xls|csv)$/i.test(fname)) {
      // Отсекаем случайные HTML-страницы ошибок
      const head = String.fromCharCode.apply(null, u8.subarray(0, Math.min(32, u8.length))).trim().toLowerCase();
      if (!head.startsWith("<!doctype") && !head.startsWith("<html")) {
        return true;
      }
    }
    return false;
  }

  function extractFilenameFromDisposition(cd) {
    if (!cd) return "";
    const star = cd.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
    if (star) {
      try {
        return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
      } catch (_) {}
    }
    const plain = cd.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
    return plain ? plain[1].trim() : "";
  }

  async function emitBlobForToken(token, kind, blob, sourceUrl, filename) {
    if (!token || token !== activeToken || deliveredToken === token) return false;
    try {
      const buf = await blob.arrayBuffer();
      const u8 = new Uint8Array(buf);
      const valid =
        kind === "report"
          ? isReportBytes(u8, blob.type, filename)
          : isPdfBytes(u8);
      if (!valid) return false;
      if (token !== activeToken || deliveredToken === token) return false;

      deliveredToken = token;
      const msgType = kind === "report" ? "PUOS_REPORT_CAPTURED" : "PUOS_PDF_CAPTURED";
      window.postMessage(
        {
          __puosHook: true,
          type: msgType,
          token,
          sourceUrl: String(sourceUrl || ""),
          filename: String(filename || ""),
          mimeType: String(blob.type || ""),
          buffer: buf,
        },
        window.location.origin,
        [buf]
      );
      return true;
    } catch (err) {
      if (token === activeToken && deliveredToken !== token) {
        window.postMessage(
          {
            __puosHook: true,
            type: kind === "report" ? "PUOS_REPORT_ERROR" : "PUOS_PDF_ERROR",
            token,
            error: err && err.message ? err.message : String(err),
          },
          window.location.origin
        );
      }
      return false;
    }
  }

  async function captureFromUrl(token, kind, rawUrl, hintFilename) {
    if (!token || token !== activeToken || deliveredToken === token) return;
    const url = String(rawUrl || "").trim();
    if (!url || url === "about:blank") return;

    if (blobRegistry.has(url)) {
      const blob = blobRegistry.get(url);
      const ok = await emitBlobForToken(token, kind, blob, url, hintFilename);
      if (ok) return;
    }

    try {
      const fetchFn = ORIG_FETCH || window.fetch.bind(window);
      const resp = await fetchFn(url, { credentials: "include" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const cdName = extractFilenameFromDisposition(resp.headers.get("content-disposition"));
      const blob = await resp.blob();
      await emitBlobForToken(token, kind, blob, url, hintFilename || cdName);
    } catch (err) {
      if (token === activeToken && deliveredToken !== token) {
        window.postMessage(
          {
            __puosHook: true,
            type: kind === "report" ? "PUOS_REPORT_ERROR" : "PUOS_PDF_ERROR",
            token,
            error: `Не удалось прочитать файл (${err && err.message ? err.message : String(err)})`,
          },
          window.location.origin
        );
      }
    }
  }

  function createStubWindow(token, kind, initialUrl) {
    let currentHref = String(initialUrl || "about:blank");
    const locObj = {
      get href() {
        return currentHref;
      },
      set href(val) {
        currentHref = String(val || "");
        captureFromUrl(token, kind, currentHref, "");
      },
      assign(val) {
        currentHref = String(val || "");
        captureFromUrl(token, kind, currentHref, "");
      },
      replace(val) {
        currentHref = String(val || "");
        captureFromUrl(token, kind, currentHref, "");
      },
      toString() {
        return currentHref;
      },
    };

    return {
      closed: false,
      opener: window,
      focus() {},
      blur() {},
      close() {
        this.closed = true;
      },
      print() {},
      get location() {
        return locObj;
      },
      set location(val) {
        locObj.href = val;
      },
      document: {
        title: "",
        open() {},
        write() {},
        close() {},
      },
    };
  }

  // Перехват URL.createObjectURL
  URL.createObjectURL = function (obj) {
    const url = ORIG_CREATE_OBJECT_URL(obj);
    const token = activeToken;
    const kind = activeKind;
    if (token && obj instanceof Blob) {
      blobRegistry.set(url, obj);
      // Резервная отправка: если сайт создал нужный Blob, но открывает его нестандартно
      setTimeout(() => {
        if (activeToken === token && deliveredToken !== token) {
          emitBlobForToken(token, kind, obj, url, "");
        }
      }, 250);
    }
    return url;
  };

  // Задержка отзыва URL во время захвата
  URL.revokeObjectURL = function (url) {
    if (blobRegistry.has(url)) {
      setTimeout(() => {
        blobRegistry.delete(url);
        try {
          ORIG_REVOKE_OBJECT_URL(url);
        } catch (_) {}
      }, 5000);
      return;
    }
    return ORIG_REVOKE_OBJECT_URL(url);
  };

  // Перехват window.open (только при активном захвате)
  window.open = function (url, target, features) {
    const token = activeToken;
    const kind = activeKind;
    if (!token) {
      return ORIG_WINDOW_OPEN(url, target, features);
    }
    const urlStr = url == null ? "" : String(url).trim();
    if (!urlStr || urlStr === "about:blank") {
      return createStubWindow(token, kind, urlStr);
    }
    captureFromUrl(token, kind, urlStr, "");
    return createStubWindow(token, kind, urlStr);
  };

  // Перехват программного клика по <a href="blob:..." / download>
  HTMLAnchorElement.prototype.click = function () {
    const token = activeToken;
    const kind = activeKind;
    if (token) {
      const href = this.getAttribute("href") || this.href || "";
      const dlName = this.getAttribute("download") || "";
      if (
        href.startsWith("blob:") ||
        this.hasAttribute("download") ||
        /\.(pdf|xlsx|xls|csv)(\?|$)/i.test(href)
      ) {
        captureFromUrl(token, kind, href, dlName);
        return;
      }
    }
    return ORIG_ANCHOR_CLICK.call(this);
  };

  // Доп. перехват fetch-ответов ТОЛЬКО в режиме скачивания отчёта (на случай прямого скачивания)
  if (ORIG_FETCH) {
    window.fetch = function (...args) {
      const token = activeToken;
      const kind = activeKind;
      const promise = ORIG_FETCH(...args);
      if (token && kind === "report") {
        promise
          .then((resp) => {
            if (!resp || !resp.ok || activeToken !== token || deliveredToken === token) return;
            const ct = (resp.headers.get("content-type") || "").toLowerCase();
            const cd = resp.headers.get("content-disposition") || "";
            const fname = extractFilenameFromDisposition(cd);
            if (
              /spreadsheet|excel|ms-excel|octet-stream|csv/.test(ct) ||
              /\.(xlsx|xls|csv)$/i.test(fname)
            ) {
              resp
                .clone()
                .blob()
                .then((blob) => {
                  emitBlobForToken(token, "report", blob, resp.url || "", fname);
                })
                .catch(() => {});
            }
          })
          .catch(() => {});
      }
      return promise;
    };
  }

  // Управление режимом захвата из content.js
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || !data.__puosCmd) return;

    if (data.type === "PUOS_CAPTURE_START") {
      activeToken = data.token || null;
      activeKind = data.kind === "report" ? "report" : "pdf";
      deliveredToken = null;
      blobRegistry.clear();
    } else if (data.type === "PUOS_CAPTURE_STOP") {
      if (!data.token || data.token === activeToken) {
        activeToken = null;
        activeKind = "pdf";
        blobRegistry.clear();
      }
    }
  });
})();

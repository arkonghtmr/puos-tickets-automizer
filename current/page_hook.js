// ============================================================================
// ПУОС — Автопечать Реестра ЭД | MAIN-world перехватчик PDF Blob (page_hook.js)
// Работает ТОЛЬКО в момент, когда расширение нажало «Открыть в формате PDF»
// и ожидает PDF. В обычной работе пользователя полностью прозрачен.
// ============================================================================
(() => {
  if (window.__PUOS_PDF_HOOK_INSTALLED__) return;
  window.__PUOS_PDF_HOOK_INSTALLED__ = true;

  const ORIG_CREATE_OBJECT_URL = URL.createObjectURL.bind(URL);
  const ORIG_REVOKE_OBJECT_URL = URL.revokeObjectURL.bind(URL);
  const ORIG_WINDOW_OPEN = window.open.bind(window);
  const ORIG_ANCHOR_CLICK = HTMLAnchorElement.prototype.click;

  let activeToken = null;
  let deliveredToken = null;
  const blobRegistry = new Map(); // blobUrl -> Blob

  function isPdfBytes(u8) {
    if (!u8 || u8.byteLength < 8) return false;
    // По спецификации PDF сигнатура %PDF- должна находиться в первых 1024 байтах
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

  async function emitBlobForToken(token, blob, sourceUrl) {
    if (!token || token !== activeToken || deliveredToken === token) return false;
    try {
      const buf = await blob.arrayBuffer();
      const u8 = new Uint8Array(buf);
      if (!isPdfBytes(u8)) return false;
      if (token !== activeToken || deliveredToken === token) return false;
      deliveredToken = token;
      window.postMessage(
        {
          __puosHook: true,
          type: "PUOS_PDF_CAPTURED",
          token,
          sourceUrl: String(sourceUrl || ""),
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
            type: "PUOS_PDF_ERROR",
            token,
            error: err && err.message ? err.message : String(err),
          },
          window.location.origin
        );
      }
      return false;
    }
  }

  async function captureFromUrl(token, rawUrl) {
    if (!token || token !== activeToken || deliveredToken === token) return;
    const url = String(rawUrl || "").trim();
    if (!url || url === "about:blank") return;

    // 1. Сначала берём прямой Blob, если он уже был создан через URL.createObjectURL
    if (blobRegistry.has(url)) {
      const blob = blobRegistry.get(url);
      const ok = await emitBlobForToken(token, blob, url);
      if (ok) return;
    }

    // 2. Иначе забираем по fetch (работает и для blob:https://puos.mos.ru/..., и для same-origin URL)
    try {
      const resp = await fetch(url, { credentials: "include" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      await emitBlobForToken(token, blob, url);
    } catch (err) {
      if (token === activeToken && deliveredToken !== token) {
        window.postMessage(
          {
            __puosHook: true,
            type: "PUOS_PDF_ERROR",
            token,
            error: `Не удалось прочитать PDF (${err && err.message ? err.message : String(err)})`,
          },
          window.location.origin
        );
      }
    }
  }

  function createStubWindow(token, initialUrl) {
    let currentHref = String(initialUrl || "about:blank");
    const locObj = {
      get href() {
        return currentHref;
      },
      set href(val) {
        currentHref = String(val || "");
        captureFromUrl(token, currentHref);
      },
      assign(val) {
        currentHref = String(val || "");
        captureFromUrl(token, currentHref);
      },
      replace(val) {
        currentHref = String(val || "");
        captureFromUrl(token, currentHref);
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
    if (token && obj instanceof Blob) {
      blobRegistry.set(url, obj);
      // Резервная отправка: если сайт создал PDF-Blob, но открывает его нестандартно
      setTimeout(() => {
        if (activeToken === token && deliveredToken !== token) {
          emitBlobForToken(token, obj, url);
        }
      }, 250);
    }
    return url;
  };

  // Задержка отзыва URL во время захвата, чтобы избежать гонки при чтении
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

  // Перехват window.open (блокируем открытие лишних вкладок только при активном захвате)
  window.open = function (url, target, features) {
    const token = activeToken;
    if (!token) {
      return ORIG_WINDOW_OPEN(url, target, features);
    }
    const urlStr = url == null ? "" : String(url).trim();
    if (!urlStr || urlStr === "about:blank") {
      return createStubWindow(token, urlStr);
    }
    if (urlStr.startsWith("blob:") || /\.pdf(\?|$)/i.test(urlStr) || /pdf/i.test(urlStr)) {
      captureFromUrl(token, urlStr);
      return createStubWindow(token, urlStr);
    }
    // Если вдруг сайт открывает иной URL в момент нажатия «Открыть в формате PDF» — тоже пробуем перехватить
    captureFromUrl(token, urlStr);
    return createStubWindow(token, urlStr);
  };

  // Перехват программного клика по <a href="blob:..." target="_blank" / download>
  HTMLAnchorElement.prototype.click = function () {
    const token = activeToken;
    if (token) {
      const href = this.getAttribute("href") || this.href || "";
      if (
        href.startsWith("blob:") ||
        this.hasAttribute("download") ||
        /\.pdf(\?|$)/i.test(href)
      ) {
        captureFromUrl(token, href);
        return;
      }
    }
    return ORIG_ANCHOR_CLICK.call(this);
  };

  // Управление режимом захвата из content.js
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || !data.__puosCmd) return;

    if (data.type === "PUOS_CAPTURE_START") {
      activeToken = data.token || null;
      deliveredToken = null;
      blobRegistry.clear();
    } else if (data.type === "PUOS_CAPTURE_STOP") {
      if (!data.token || data.token === activeToken) {
        activeToken = null;
      }
    }
  });
})();

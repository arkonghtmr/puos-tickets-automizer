(() => {
  const DB_NAME = "puos_tickets_pdf_db";
  const DB_VERSION = 1;
  const STORE_NAME = "pdfs";

  const params = new URLSearchParams(window.location.search);
  const jobId = params.get("id");
  const autoPrint = params.get("autoprint") === "1";

  const titleEl = document.getElementById("doc-title");
  const subEl = document.getElementById("doc-sub");
  const warnBar = document.getElementById("warn-bar");
  const overlayEl = document.getElementById("state-overlay");
  const stateTextEl = document.getElementById("state-text");
  const pdfFrame = document.getElementById("pdf-frame");
  const btnPrint = document.getElementById("btn-print");
  const btnDownload = document.getElementById("btn-download");
  const btnRaw = document.getElementById("btn-raw");

  let currentBlobUrl = "";
  let currentFilename = "ПУОС_ЭД.pdf";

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

  async function loadPdfRecord(id) {
    const db = await openPdfDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error || new Error("IndexedDB read error"));
      });
    } finally {
      db.close();
    }
  }

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} Б`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
  }

  function triggerPrint() {
    try {
      if (pdfFrame && pdfFrame.contentWindow) {
        pdfFrame.contentWindow.focus();
        pdfFrame.contentWindow.print();
        return;
      }
    } catch (_) {}
    window.print();
  }

  function triggerDownload() {
    if (!currentBlobUrl) return;
    const a = document.createElement("a");
    a.href = currentBlobUrl;
    a.download = currentFilename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  btnPrint.addEventListener("click", triggerPrint);
  btnDownload.addEventListener("click", triggerDownload);
  btnRaw.addEventListener("click", () => {
    if (currentBlobUrl) {
      window.open(currentBlobUrl, "_blank");
    }
  });

  function deletePdfRecord(id) {
    if (!id) return;
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).delete(id);
          tx.oncomplete = () => db.close();
          tx.onerror = () => db.close();
        } catch (_) {
          db.close();
        }
      };
    } catch (_) {}
  }

  window.addEventListener("beforeunload", () => {
    if (currentBlobUrl) {
      try {
        URL.revokeObjectURL(currentBlobUrl);
      } catch (_) {}
    }
    deletePdfRecord(jobId);
  });

  async function init() {
    if (!jobId) {
      stateTextEl.innerHTML = '<span class="err-text">Не передан идентификатор документа.</span>';
      titleEl.textContent = "Ошибка загрузки";
      subEl.textContent = "Запустите сбор ЭД повторно из панели расширения на сайте ПУОС.";
      return;
    }

    try {
      const rec = await loadPdfRecord(jobId);
      if (!rec || !rec.blob) {
        stateTextEl.innerHTML =
          '<span class="err-text">Объединённый PDF не найден или устарел.</span>';
        titleEl.textContent = "Документ не найден";
        subEl.textContent = "Запустите сбор повторно на вкладке ПУОС.";
        return;
      }

      currentFilename = rec.filename || "ПУОС_ЭД.pdf";
      currentBlobUrl = URL.createObjectURL(rec.blob);

      const docCount = rec.docCount || 0;
      const pageCount = rec.pageCount || docCount;
      const sizeStr = formatSize(rec.blob.size || 0);

      document.title = `ПУОС — Печать (${docCount} ЭД)`;
      titleEl.textContent = `Объединённый PDF: ${docCount} ЭД · ${pageCount} стр. (${sizeStr})`;
      subEl.textContent = rec.periodLabel ? `Период: ${rec.periodLabel}` : currentFilename;

      if (Array.isArray(rec.failedDocs) && rec.failedDocs.length > 0) {
        warnBar.textContent = `Внимание: не удалось загрузить ${rec.failedDocs.length} ЭД (${rec.failedDocs.join(", ")}). Остальные документы включены в общий PDF.`;
        warnBar.classList.add("visible");
      }

      btnPrint.disabled = false;
      btnDownload.disabled = false;
      btnRaw.disabled = false;

      let printedOnce = false;
      pdfFrame.addEventListener("load", () => {
        overlayEl.classList.add("hidden");
        if (autoPrint && !printedOnce) {
          printedOnce = true;
          // Небольшая пауза, чтобы встроенный PDF-просмотрщик Chrome успел смонтировать документ
          setTimeout(() => {
            triggerPrint();
          }, 700);
        }
      });

      pdfFrame.src = currentBlobUrl;

      // Страховка на случай, если load у PDF-iframe не сработал
      setTimeout(() => {
        overlayEl.classList.add("hidden");
      }, 2500);
    } catch (err) {
      stateTextEl.innerHTML = `<span class="err-text">Ошибка чтения PDF: ${err.message || err}</span>`;
      titleEl.textContent = "Ошибка";
      subEl.textContent = "";
    }
  }

  init();
})();

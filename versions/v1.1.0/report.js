(() => {
  const DB_NAME = "puos_tickets_pdf_db";
  const DB_VERSION = 1;
  const STORE_NAME = "pdfs";

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function normHeader(raw) {
    return String(raw || "")
      .toLowerCase()
      .replace(/ё/g, "е")
      .replace(/\s+/g, " ")
      .trim();
  }

  function parseNumber(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
    const s = String(raw || "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, "")
      .replace(",", ".");
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : 0;
  }

  function formatVolumeRu(scaledMilli) {
    const val = Math.round(scaledMilli) / 1000;
    return String(val).replace(".", ",");
  }

  function parsePuosDate(raw, XLSXRef) {
    if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
      return {
        y: raw.getFullYear(),
        m: raw.getMonth() + 1,
        d: raw.getDate(),
        hh: raw.getHours(),
        mm: raw.getMinutes(),
        ss: raw.getSeconds(),
        ts: raw.getTime(),
      };
    }

    if (typeof raw === "number" && raw > 20000 && XLSXRef && XLSXRef.SSF && XLSXRef.SSF.parse_date_code) {
      const dc = XLSXRef.SSF.parse_date_code(raw);
      if (dc && dc.y && dc.m && dc.d) {
        const dt = new Date(dc.y, dc.m - 1, dc.d, dc.H || 0, dc.M || 0, dc.S || 0);
        return {
          y: dc.y,
          m: dc.m,
          d: dc.d,
          hh: dc.H || 0,
          mm: dc.M || 0,
          ss: dc.S || 0,
          ts: dt.getTime(),
        };
      }
    }

    const s = String(raw || "").trim();
    if (!s) return null;

    // 1. ISO: 2026-12-09 14:56:51 или 2026-12-09T14:56:51
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (m) {
      const y = parseInt(m[1], 10);
      const mo = parseInt(m[2], 10);
      const d = parseInt(m[3], 10);
      const hh = parseInt(m[4], 10);
      const mm = parseInt(m[5], 10);
      const ss = parseInt(m[6] || "0", 10);
      return { y, m: mo, d, hh, mm, ss, ts: new Date(y, mo - 1, d, hh, mm, ss).getTime() };
    }

    // 2. RU: 09.12.2026, 14:56:51 или 09.12.2026 14:56
    m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (m) {
      const d = parseInt(m[1], 10);
      const mo = parseInt(m[2], 10);
      const y = parseInt(m[3], 10);
      const hh = parseInt(m[4], 10);
      const mm = parseInt(m[5], 10);
      const ss = parseInt(m[6] || "0", 10);
      return { y, m: mo, d, hh, mm, ss, ts: new Date(y, mo - 1, d, hh, mm, ss).getTime() };
    }

    return null;
  }

  function formatDisplayDateTime(parsedDate, rawFallback) {
    if (!parsedDate) return String(rawFallback || "").trim();
    return `${pad2(parsedDate.d)}.${pad2(parsedDate.m)}.${parsedDate.y} ${pad2(parsedDate.hh)}:${pad2(parsedDate.mm)}`;
  }

  function detectShift(parsedDate, explicitShift) {
    const exp = String(explicitShift || "").trim().toUpperCase();
    if (exp === "ДЕНЬ" || exp === "НОЧЬ") return exp;
    if (!parsedDate) return "ДЕНЬ";
    // День: 07:00 — 18:59:59, Ночь: 19:00 — 06:59:59
    return parsedDate.hh >= 7 && parsedDate.hh < 19 ? "ДЕНЬ" : "НОЧЬ";
  }

  function findColumnIndex(headers, patterns) {
    for (const pat of patterns) {
      const idx = headers.findIndex((h) => (pat instanceof RegExp ? pat.test(h) : h === pat));
      if (idx !== -1) return idx;
    }
    return -1;
  }

  function compareRu(a, b) {
    return String(a || "").localeCompare(String(b || ""), "ru", {
      numeric: true,
      sensitivity: "base",
    });
  }

  function compareShift(a, b) {
    const rank = (v) => (v === "ДЕНЬ" ? 0 : v === "НОЧЬ" ? 1 : 2);
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return compareRu(a, b);
  }

  /**
   * Разбирает массив строк таблицы (aoa — Array of Arrays из SheetJS)
   * и строит иерархию сводной таблицы:
   * Грузополучатель → Смена (ДЕНЬ/НОЧЬ) → Номер заявки → Номер ГРЗ → ССП → (Номер ЭД + Дата)
   */
  function buildPivotFromAoa(aoa, XLSXRef) {
    if (!Array.isArray(aoa) || aoa.length < 2) {
      throw new Error("Файл отчёта пуст или не содержит строк данных.");
    }

    // Ищем строку заголовков (обычно 0-я, но на случай пустых верхних строк проверяем первые 10)
    let headerRowIdx = -1;
    let headersNorm = [];
    for (let i = 0; i < Math.min(10, aoa.length); i++) {
      const row = Array.isArray(aoa[i]) ? aoa[i].map(normHeader) : [];
      if (row.some((c) => c === "номер эд" || c === "номер электронного документа")) {
        headerRowIdx = i;
        headersNorm = row;
        break;
      }
    }
    if (headerRowIdx === -1) {
      throw new Error("В файле отчёта не найдена строка заголовков (ожидался столбец «Номер ЭД»).");
    }

    const colEd = findColumnIndex(headersNorm, [/^номер эд$/, /номер электронного документа/]);
    const colCreated = findColumnIndex(headersNorm, [
      /^дата создания эд$/,
      /дата создания электронного документа/,
      /дата создания/,
    ]);
    const colVol = findColumnIndex(headersNorm, [
      /^общий об[ъь]?ем$/,
      /об[ъь]?ем снега всего/,
      /общий об[ъь]?ем/,
    ]);
    const colSsp = findColumnIndex(headersNorm, [/^ссп$/, /^название ссп$/, /ссп/]);
    const colGrz = findColumnIndex(headersNorm, [/^номер грз$/, /^грз$/, /грз/]);
    const colConsignee = findColumnIndex(headersNorm, [/^грузополучатель$/, /грузополучатель/]);
    const colOrder = findColumnIndex(headersNorm, [
      /^номер заявки на вывоз снега$/,
      /^номер заявки$/,
      /номер заявки/,
    ]);
    const colShift = findColumnIndex(headersNorm, [/^смена$/]);

    if (colEd === -1 || colVol === -1) {
      throw new Error("В файле отчёта отсутствуют обязательные столбцы «Номер ЭД» или «Общий объём».");
    }

    const items = [];
    for (let r = headerRowIdx + 1; r < aoa.length; r++) {
      const row = aoa[r];
      if (!Array.isArray(row)) continue;
      const edNumber = String(row[colEd] ?? "").trim();
      if (!edNumber) continue;

      const parsedDate = colCreated !== -1 ? parsePuosDate(row[colCreated], XLSXRef) : null;
      const displayDt = formatDisplayDateTime(parsedDate, colCreated !== -1 ? row[colCreated] : "");
      const volNum = parseNumber(row[colVol]);
      const volMilli = Math.round(volNum * 1000);
      const shift = detectShift(parsedDate, colShift !== -1 ? row[colShift] : "");
      const consignee =
        (colConsignee !== -1 ? String(row[colConsignee] ?? "").trim() : "") || "(не указан)";
      const orderNum =
        (colOrder !== -1 ? String(row[colOrder] ?? "").trim() : "") || "(без заявки)";
      const grz = (colGrz !== -1 ? String(row[colGrz] ?? "").trim() : "") || "(без ГРЗ)";
      const ssp = (colSsp !== -1 ? String(row[colSsp] ?? "").trim() : "") || "(не указан)";

      items.push({
        edNumber,
        parsedDate,
        ts: parsedDate ? parsedDate.ts : 0,
        displayDt,
        volMilli,
        shift,
        consignee,
        orderNum,
        grz,
        ssp,
      });
    }

    if (items.length === 0) {
      throw new Error("В скачанном отчёте нет ни одного электронного документа.");
    }

    // Группировка: consignee -> shift -> orderNum -> grz -> ssp -> [items]
    const tree = new Map();
    let grandCount = 0;
    let grandVolMilli = 0;

    function getOrCreate(map, key) {
      let node = map.get(key);
      if (!node) {
        node = { count: 0, volMilli: 0, children: new Map(), items: [] };
        map.set(key, node);
      }
      return node;
    }

    for (const it of items) {
      grandCount++;
      grandVolMilli += it.volMilli;

      const nConsignee = getOrCreate(tree, it.consignee);
      nConsignee.count++;
      nConsignee.volMilli += it.volMilli;

      const nShift = getOrCreate(nConsignee.children, it.shift);
      nShift.count++;
      nShift.volMilli += it.volMilli;

      const nOrder = getOrCreate(nShift.children, it.orderNum);
      nOrder.count++;
      nOrder.volMilli += it.volMilli;

      const nGrz = getOrCreate(nOrder.children, it.grz);
      nGrz.count++;
      nGrz.volMilli += it.volMilli;

      const nSsp = getOrCreate(nGrz.children, it.ssp);
      nSsp.count++;
      nSsp.volMilli += it.volMilli;
      nSsp.items.push(it);
    }

    // Разворачиваем дерево в плоский список строк для рендера и экспорта в Excel
    const flatRows = [];
    const consigneeKeys = Array.from(tree.keys()).sort(compareRu);

    for (const cKey of consigneeKeys) {
      const nC = tree.get(cKey);
      flatRows.push({
        level: 1,
        isGroup: true,
        label: cKey,
        edNumber: "",
        displayDt: "",
        count: nC.count,
        volMilli: nC.volMilli,
      });

      const shiftKeys = Array.from(nC.children.keys()).sort(compareShift);
      for (const sKey of shiftKeys) {
        const nS = nC.children.get(sKey);
        flatRows.push({
          level: 2,
          isGroup: true,
          label: sKey,
          edNumber: "",
          displayDt: "",
          count: nS.count,
          volMilli: nS.volMilli,
        });

        const orderKeys = Array.from(nS.children.keys()).sort(compareRu);
        for (const oKey of orderKeys) {
          const nO = nS.children.get(oKey);
          flatRows.push({
            level: 3,
            isGroup: true,
            label: oKey,
            edNumber: "",
            displayDt: "",
            count: nO.count,
            volMilli: nO.volMilli,
          });

          const grzKeys = Array.from(nO.children.keys()).sort(compareRu);
          for (const gKey of grzKeys) {
            const nG = nO.children.get(gKey);
            flatRows.push({
              level: 4,
              isGroup: true,
              label: gKey,
              edNumber: "",
              displayDt: "",
              count: nG.count,
              volMilli: nG.volMilli,
            });

            const sspKeys = Array.from(nG.children.keys()).sort(compareRu);
            for (const sspKey of sspKeys) {
              const nSsp = nG.children.get(sspKey);
              const trips = nSsp.items.slice().sort((a, b) => {
                if (a.ts !== b.ts) return a.ts - b.ts;
                return compareRu(a.edNumber, b.edNumber);
              });

              trips.forEach((trip, idx) => {
                flatRows.push({
                  level: 5,
                  isGroup: false,
                  // Повторяющееся название ССП у той же машины выводится только в первой строке
                  label: idx === 0 ? sspKey : "",
                  edNumber: trip.edNumber,
                  displayDt: trip.displayDt,
                  count: 1,
                  volMilli: trip.volMilli,
                });
              });
            }
          }
        }
      }
    }

    return {
      rows: flatRows,
      grandCount,
      grandVolMilli,
    };
  }

  // Экспорт чистых функций для автотестов в Node
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { buildPivotFromAoa, formatVolumeRu, parsePuosDate, detectShift };
    return;
  }

  // ===========================================================================
  // Логика страницы report.html в браузере
  // ===========================================================================

  const params = new URLSearchParams(window.location.search);
  const jobId = params.get("id");
  const autoPrint = params.get("autoprint") === "1";
  const autoDownload = params.get("autodownload") === "1";

  const titleEl = document.getElementById("rep-title");
  const subEl = document.getElementById("rep-sub");
  const sheetEl = document.getElementById("report-sheet");
  const btnPrint = document.getElementById("btn-print");
  const btnDlPivot = document.getElementById("btn-dl-pivot");
  const btnDlRaw = document.getElementById("btn-dl-raw");

  let rawBlob = null;
  let rawFilename = "ПУОС_Отчет.xlsx";
  let pivotData = null;

  function openDb() {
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

  async function loadRecord(id) {
    const db = await openDb();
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

  function deleteRecord(id) {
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

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderPivotTable(pivot) {
    const tbodyHtml = pivot.rows
      .map((row) => {
        const trCls = `lvl-${row.level}${row.isGroup ? " is-group" : ""}`;
        const edHtml = row.isGroup
          ? ""
          : `<span class="ed-cell"><span class="ed-num">${escapeHtml(row.edNumber)}</span><span class="ed-dt">${escapeHtml(row.displayDt)}</span></span>`;
        return `
          <tr class="${trCls}">
            <td class="col-label">${escapeHtml(row.label)}</td>
            <td class="col-ed">${edHtml}</td>
            <td class="col-cnt">${row.count}</td>
            <td class="col-vol">${formatVolumeRu(row.volMilli)}</td>
          </tr>
        `;
      })
      .join("");

    sheetEl.innerHTML = `
      <table class="pivot-table">
        <thead>
          <tr class="print-spacer-row"><td colspan="4"></td></tr>
          <tr class="header-row">
            <th class="col-label">Названия строк</th>
            <th class="col-ed">Тип ЭД</th>
            <th class="col-cnt">Количество<br>по полю<br>Номер ЭД</th>
            <th class="col-vol">Сумма<br>по полю<br>Общий<br>объём</th>
          </tr>
        </thead>
        <tbody>
          ${tbodyHtml}
        </tbody>
        <tfoot>
          <tr class="total-row">
            <td class="col-label">Общий итог</td>
            <td class="col-ed"></td>
            <td class="col-cnt">${pivot.grandCount}</td>
            <td class="col-vol">${formatVolumeRu(pivot.grandVolMilli)}</td>
          </tr>
          <tr class="print-spacer-row"><td colspan="4"></td></tr>
        </tfoot>
      </table>
    `;
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function downloadPivotAsXlsx() {
    if (!pivotData || typeof XLSX === "undefined") return;
    const indentMap = { 1: "", 2: "  ", 3: "    ", 4: "      ", 5: "        " };
    const aoa = [
      ["Названия строк", "Тип ЭД", "Количество по полю Номер ЭД", "Сумма по полю Общий объём"],
    ];
    for (const r of pivotData.rows) {
      const labelCell = r.label ? `${indentMap[r.level] || ""}${r.label}` : "";
      const edCell = r.isGroup ? "" : `${r.edNumber}    ${r.displayDt}`;
      aoa.push([labelCell, edCell, r.count, Math.round(r.volMilli) / 1000]);
    }
    aoa.push([
      "Общий итог",
      "",
      pivotData.grandCount,
      Math.round(pivotData.grandVolMilli) / 1000,
    ]);

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws["!cols"] = [{ wch: 28 }, { wch: 42 }, { wch: 16 }, { wch: 16 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Сводный отчёт");
    const outArr = XLSX.write(wb, { bookType: "xlsx", type: "array" });
    const outBlob = new Blob([outArr], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const pivotName = rawFilename.replace(/\.(xlsx|xls|csv)$/i, "") + "_сводный.xlsx";
    downloadBlob(outBlob, pivotName);
  }

  btnPrint.addEventListener("click", () => window.print());
  btnDlPivot.addEventListener("click", downloadPivotAsXlsx);
  btnDlRaw.addEventListener("click", () => {
    if (rawBlob) downloadBlob(rawBlob, rawFilename);
  });

  window.addEventListener("beforeunload", () => {
    deleteRecord(jobId);
  });

  async function init() {
    if (!jobId) {
      sheetEl.innerHTML =
        '<div class="state-msg state-err">Не передан идентификатор отчёта.</div>';
      titleEl.textContent = "Ошибка загрузки";
      subEl.textContent = "Запустите формирование отчёта из панели расширения на сайте ПУОС.";
      return;
    }

    try {
      if (typeof XLSX === "undefined") {
        throw new Error("Библиотека xlsx.mini.min.js не загрузилась.");
      }
      const rec = await loadRecord(jobId);
      if (!rec || !rec.blob) {
        throw new Error("Файл отчёта не найден или устарел. Запустите формирование повторно.");
      }

      rawBlob = rec.blob;
      rawFilename = rec.filename || "ПУОС_Отчет.xlsx";

      const buf = await rec.blob.arrayBuffer();
      const wb = XLSX.read(new Uint8Array(buf), { type: "array", cellDates: false });
      const firstSheetName = wb.SheetNames[0];
      if (!firstSheetName) {
        throw new Error("В книге Excel не найдено ни одного листа.");
      }
      const ws = wb.Sheets[firstSheetName];
      const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" });

      pivotData = buildPivotFromAoa(aoa, XLSX);
      renderPivotTable(pivotData);

      const volStr = formatVolumeRu(pivotData.grandVolMilli);
      document.title = `ПУОС — Отчёт (${pivotData.grandCount} ЭД · ${volStr} м³)`;
      titleEl.textContent = `Сводный отчёт ПУОС: ${pivotData.grandCount} ЭД · ${volStr} м³`;
      subEl.textContent = [
        rec.periodLabel ? `Период: ${rec.periodLabel}` : "",
        rec.reportId ? `Отчёт № ${rec.reportId}` : "",
      ]
        .filter(Boolean)
        .join("  ·  ");

      btnPrint.disabled = false;
      btnDlPivot.disabled = false;
      btnDlRaw.disabled = false;

      if (autoDownload) {
        setTimeout(() => {
          downloadPivotAsXlsx();
        }, 250);
      }

      if (autoPrint) {
        setTimeout(() => {
          window.print();
        }, 450);
      }
    } catch (err) {
      sheetEl.innerHTML = `<div class="state-msg state-err">${escapeHtml(err.message || err)}</div>`;
      titleEl.textContent = "Ошибка формирования отчёта";
      subEl.textContent = "";
    }
  }

  init();
})();

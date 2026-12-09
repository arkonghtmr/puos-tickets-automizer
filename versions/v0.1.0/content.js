(() => {
  if (window.__PUOS_AUTO_EXTENSION_LOADED__) return;
  window.__PUOS_AUTO_EXTENSION_LOADED__ = true;

  const STORAGE_KEY_OPTS = "puos_tickets_opts_v1";
  const TEST_MODE_MAX_DOCS = 3;
  const PDF_CAPTURE_TIMEOUT_MS = 22000;
  const CURRENT_VERSION =
    typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest
      ? chrome.runtime.getManifest().version
      : "0.1.0";

  let isRunning = false;
  let stopRequested = false;
  let activeView = "main"; // "main" | "settings"
  let datePreset = "today"; // "today" | "yesterday" | "custom"
  let shiftMode = "day"; // "day" | "night" | ""
  let updateCheckedOnce = false;
  let updateAvailable = false;
  let updateBannerDismissed = false;
  let logLines = [];
  let lastMergedResult = null;
  let ghConfigCache = {
    repo: "arkonghtmr/puos-tickets-automizer",
    branch: "main",
    path: "current",
  };

  // ===========================================================================
  // Утилиты дат, смен, DOM и React
  // ===========================================================================

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function todayIso(offsetDays = 0) {
    const dt = new Date();
    dt.setDate(dt.getDate() + offsetDays);
    return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  }

  function addDaysToIso(isoDate, offsetDays) {
    const m = String(isoDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return todayIso(offsetDays);
    const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + offsetDays);
    return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  }

  function isoToRu(isoDate) {
    const m = String(isoDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return "";
    return `${m[3]}.${m[2]}.${m[1]}`;
  }

  function normalizeTimeHms(raw, fallback = "07:00:00") {
    const s = String(raw || "").trim();
    const m3 = s.match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
    if (m3) {
      const hh = Math.min(23, Math.max(0, parseInt(m3[1], 10)));
      const mm = Math.min(59, Math.max(0, parseInt(m3[2], 10)));
      const ss = Math.min(59, Math.max(0, parseInt(m3[3], 10)));
      return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
    }
    const m2 = s.match(/^(\d{1,2}):(\d{2})$/);
    if (m2) {
      const hh = Math.min(23, Math.max(0, parseInt(m2[1], 10)));
      const mm = Math.min(59, Math.max(0, parseInt(m2[2], 10)));
      return `${pad2(hh)}:${pad2(mm)}:00`;
    }
    return fallback;
  }

  function parseIsoDateTimeMs(isoDate, hms) {
    const dm = String(isoDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const tm = normalizeTimeHms(hms, "00:00:00").match(/^(\d{2}):(\d{2}):(\d{2})$/);
    if (!dm || !tm) return NaN;
    return new Date(
      Number(dm[1]),
      Number(dm[2]) - 1,
      Number(dm[3]),
      Number(tm[1]),
      Number(tm[2]),
      Number(tm[3])
    ).getTime();
  }

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} Б`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isInExtensionUI(el) {
    return Boolean(el && el.closest && (el.closest("#puos-auto-panel") || el.closest("#puos-auto-fab-wrap")));
  }

  function setReactInputValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function triggerMouseClick(el) {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
  }

  async function waitFor(fn, timeoutMs = 15000, intervalMs = 150) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (stopRequested) throw new Error("Остановлено пользователем");
      const res = fn();
      if (res) return res;
      await sleep(intervalMs);
    }
    return null;
  }

  function isAntLoading() {
    const spinners = document.querySelectorAll(".ant-spin-spinning, .ant-table-spin");
    for (const sp of spinners) {
      if (!isInExtensionUI(sp) && isVisible(sp)) return true;
    }
    return false;
  }

  async function waitUntilNotLoading(timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (stopRequested) throw new Error("Остановлено пользователем");
      if (!isAntLoading()) return;
      await sleep(160);
    }
  }

  function findButtonByText(root, matcher) {
    const isRe = matcher instanceof RegExp;
    const candidates = root.querySelectorAll("button, a, [role='button']");
    for (const el of candidates) {
      if (isInExtensionUI(el)) continue;
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      const matched = isRe ? matcher.test(text) : text === matcher;
      if (matched && isVisible(el)) return el;
    }
    return null;
  }

  // ===========================================================================
  // Навигация и работа с разделом «Реестр ЭД» на puos.mos.ru
  // ===========================================================================

  function findRangePickerInputs() {
    // 1. Точный поиск по плейсхолдерам первого RangePicker («Начальная дата» -> «Конечная дата»)
    const startByPh = Array.from(
      document.querySelectorAll("input[placeholder='Начальная дата']")
    ).find((el) => !isInExtensionUI(el) && isVisible(el));

    const endByPh = Array.from(
      document.querySelectorAll("input[placeholder='Конечная дата']")
    ).find((el) => !isInExtensionUI(el) && isVisible(el));

    if (startByPh && endByPh) {
      const container = startByPh.closest(".ant-picker-range, .ant-picker") || startByPh.parentElement;
      return { startInput: startByPh, endInput: endByPh, container };
    }

    // 2. Резерв: первый видимый .ant-picker-range (не «Отправлен: с»)
    const pickers = document.querySelectorAll(".ant-picker-range");
    for (const p of pickers) {
      if (isInExtensionUI(p) || !isVisible(p)) continue;
      const inputs = p.querySelectorAll("input");
      if (inputs.length >= 2) {
        const ph0 = (inputs[0].placeholder || "").toLowerCase();
        if (ph0.includes("отправлен")) continue;
        return { startInput: inputs[0], endInput: inputs[1], container: p };
      }
    }
    return null;
  }

  function findOpenPdfButton() {
    return (
      findButtonByText(document, /^Открыть в формате PDF$/i) ||
      findButtonByText(document, /открыть.*pdf|скачать.*pdf/i)
    );
  }

  function findBackButton() {
    return findButtonByText(document, /^Назад$/i);
  }

  function isOnDetailPage() {
    if (findOpenPdfButton()) return true;
    const headings = document.querySelectorAll("h1, h2, h3, h4, div, span");
    for (const h of headings) {
      if (isInExtensionUI(h) || h.childElementCount > 3) continue;
      const txt = (h.textContent || "").trim();
      if (/^Детальная информация по Электронному Документу/i.test(txt) && isVisible(h)) {
        return true;
      }
    }
    return false;
  }

  function hasActiveVisualOrAttr(node) {
    if (!node) return false;
    if (
      node.getAttribute("aria-selected") === "true" ||
      node.getAttribute("aria-current") === "page" ||
      node.getAttribute("aria-current") === "true"
    ) {
      return true;
    }
    const cls = typeof node.className === "string" ? node.className : "";
    if (/(^|[\s_-])(active|selected|current)($|[\s_-])/i.test(cls)) {
      return true;
    }
    const st = window.getComputedStyle(node);
    const bw = parseFloat(st.borderBottomWidth) || 0;
    if (
      bw >= 1.5 &&
      st.borderBottomStyle !== "none" &&
      st.borderBottomColor !== "rgba(0, 0, 0, 0)" &&
      st.borderBottomColor !== "transparent"
    ) {
      return true;
    }
    const afterSt = window.getComputedStyle(node, "::after");
    if (
      afterSt &&
      afterSt.content &&
      afterSt.content !== "none" &&
      afterSt.display !== "none" &&
      parseFloat(afterSt.opacity || "1") > 0
    ) {
      const abw = parseFloat(afterSt.borderBottomWidth) || 0;
      const ah = parseFloat(afterSt.height) || 0;
      const aw = parseFloat(afterSt.width) || 0;
      const hasBg =
        afterSt.backgroundColor &&
        afterSt.backgroundColor !== "rgba(0, 0, 0, 0)" &&
        afterSt.backgroundColor !== "transparent";
      if ((abw >= 1.5 || (ah >= 1.5 && ah <= 6 && hasBg)) && aw > 15) {
        return true;
      }
    }
    return false;
  }

  function isTabElementActive(el) {
    if (!el) return false;
    if (hasActiveVisualOrAttr(el)) return true;
    const inner = el.querySelector("a, button, [role='tab'], span");
    if (inner && hasActiveVisualOrAttr(inner)) return true;
    return false;
  }

  function getActiveNavTabText() {
    const nav = findRegistryNavTab();
    if (!nav || !nav.container || !nav.container.parentElement) return null;
    const listParent = nav.container.parentElement;
    const siblings = Array.from(listParent.children).filter((ch) => isVisible(ch));
    const activeOnes = siblings.filter((ch) => isTabElementActive(ch));
    if (activeOnes.length === 1) {
      return (activeOnes[0].textContent || "").replace(/\s+/g, " ").trim();
    }
    return null;
  }

  function hasEdRegistryContent() {
    // 1. Счётчик «Нашлось N Электронных Документов» (уникален для «Реестра ЭД»)
    const textEls = document.querySelectorAll("div, span, p");
    for (const el of textEls) {
      if (isInExtensionUI(el) || el.childElementCount > 4) continue;
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (/Нашлось\s+\d+\s+Электронных\s+Документов/i.test(txt) && isVisible(el)) {
        return true;
      }
    }

    // 2. Уникальный заголовок колонки «Дата создания электронного документа»
    const ths = document.querySelectorAll("thead th");
    for (const th of ths) {
      if (isInExtensionUI(th)) continue;
      const txt = (th.textContent || "").replace(/\s+/g, " ").trim();
      if (/дата\s+создания\s+электронного\s+документа/i.test(txt) && isVisible(th)) {
        return true;
      }
    }

    // 3. Фильтры «Реестра ЭД»: «Номер электронного документа» + «Статус/Тип электронного документа»
    const hasEdNumInput = Array.from(document.querySelectorAll("input[placeholder]")).some(
      (inp) =>
        !isInExtensionUI(inp) &&
        /номер\s+электронного\s+документа/i.test(inp.placeholder || "") &&
        isVisible(inp)
    );
    const hasEdSelect = Array.from(
      document.querySelectorAll(".ant-select-selection-placeholder, .ant-select-selection-item")
    ).some((sp) => {
      if (isInExtensionUI(sp)) return false;
      const txt = (sp.textContent || "").replace(/\s+/g, " ").trim();
      return /^(статус|тип)\s+электронного\s+документа$/i.test(txt) && isVisible(sp);
    });
    if (hasEdNumInput && hasEdSelect) return true;

    return false;
  }

  function isOnRegistryPage() {
    if (isOnDetailPage()) return false;
    const activeTabText = getActiveNavTabText();
    if (activeTabText && activeTabText !== "Реестр ЭД") {
      return false;
    }
    if (!findRangePickerInputs()) return false;
    return activeTabText === "Реестр ЭД" || hasEdRegistryContent();
  }

  function findRegistryNavTab() {
    const candidates = document.querySelectorAll(
      "a, button, [role='tab'], .ant-menu-item, .ant-tabs-tab, li, span, div"
    );
    const matches = [];
    for (const el of candidates) {
      if (isInExtensionUI(el)) continue;
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (txt !== "Реестр ЭД") continue;
      if (!isVisible(el)) continue;
      // Верхняя панель навигации сайта (до 240px от верха экрана)
      const rect = el.getBoundingClientRect();
      if (rect.top > 240) continue;
      const isDirectInteractive =
        el.tagName === "A" ||
        el.tagName === "BUTTON" ||
        el.getAttribute("role") === "tab";
      matches.push({ el, depth: getDomDepth(el), isDirectInteractive });
    }
    if (!matches.length) return null;
    matches.sort((a, b) => {
      if (a.isDirectInteractive !== b.isDirectInteractive) {
        return a.isDirectInteractive ? -1 : 1;
      }
      return b.depth - a.depth;
    });
    const el = matches[0].el;
    const container =
      el.closest("a, button, [role='tab'], .ant-menu-item, .ant-tabs-tab, li") || el;
    return { el, container };
  }

  function getDomDepth(el) {
    let d = 0;
    let cur = el;
    while (cur && cur.parentElement) {
      d++;
      cur = cur.parentElement;
    }
    return d;
  }

  async function ensureRegistryPage() {
    await waitUntilNotLoading();
    if (isOnRegistryPage()) return;

    if (isOnDetailPage()) {
      appendLog("Открыта карточка ЭД — возвращаюсь в «Реестр ЭД»...", "info");
      const backBtn = findBackButton();
      if (backBtn) {
        backBtn.click();
        const ok = await waitFor(isOnRegistryPage, 10000, 150);
        if (ok) {
          await waitUntilNotLoading();
          await sleep(250);
          return;
        }
      }
    }

    const nav = findRegistryNavTab();
    if (!nav) {
      throw new Error(
        "Не найден пункт меню «Реестр ЭД». Убедитесь, что вы авторизованы на https://puos.mos.ru."
      );
    }

    const currentTab = getActiveNavTabText();
    appendLog(
      currentTab && currentTab !== "Реестр ЭД"
        ? `Открыта вкладка «${currentTab}» — перехожу в «Реестр ЭД»...`
        : "Открыта другая вкладка — перехожу в «Реестр ЭД»...",
      "info"
    );
    nav.el.scrollIntoView({ block: "nearest", inline: "center" });
    nav.el.click();

    let loaded = await waitFor(isOnRegistryPage, 3500, 150);
    if (!loaded && nav.container && nav.container !== nav.el) {
      nav.container.click();
      triggerMouseClick(nav.container);
      loaded = await waitFor(isOnRegistryPage, 12000, 180);
    } else if (!loaded) {
      triggerMouseClick(nav.el);
      loaded = await waitFor(isOnRegistryPage, 12000, 180);
    }

    if (!loaded) {
      throw new Error("Раздел «Реестр ЭД» не открылся за 15 секунд.");
    }
    await waitUntilNotLoading();
    await sleep(350);
  }

  // ===========================================================================
  // Заполнение Ant Design RangePicker («Начальная дата» → «Конечная дата»)
  // ===========================================================================

  const RU_MONTH_MAP = {
    янв: 1,
    фев: 2,
    мар: 3,
    апр: 4,
    май: 5,
    мая: 5,
    июн: 6,
    июл: 7,
    авг: 8,
    сен: 9,
    сент: 9,
    окт: 10,
    ноя: 11,
    дек: 12,
  };

  function getVisibleAntPickerDropdown() {
    const drops = document.querySelectorAll(
      ".ant-picker-dropdown:not(.ant-picker-dropdown-hidden)"
    );
    for (const d of drops) {
      if (!isInExtensionUI(d) && isVisible(d)) return d;
    }
    return null;
  }

  function getDisplayedCalendarMonthYear(dropdown) {
    // 1. Самый надёжный способ в AntD: взять title="YYYY-MM-DD" у первой ячейки текущего месяца
    const inViewCell = dropdown.querySelector("td.ant-picker-cell-in-view[title]");
    if (inViewCell) {
      const m = (inViewCell.getAttribute("title") || "").match(/^(\d{4})-(\d{2})-\d{2}$/);
      if (m) return { year: parseInt(m[1], 10), month: parseInt(m[2], 10) };
    }

    // 2. Резерв: парсинг заголовка (.ant-picker-header-view, например «дек. 2026»)
    const header = dropdown.querySelector(".ant-picker-header-view");
    if (header) {
      const txt = (header.textContent || "").toLowerCase();
      const ym = txt.match(/\b(20\d{2})\b/);
      let month = 0;
      for (const [prefix, num] of Object.entries(RU_MONTH_MAP)) {
        if (txt.includes(prefix)) {
          month = num;
          break;
        }
      }
      if (ym && month) return { year: parseInt(ym[1], 10), month };
    }
    return null;
  }

  async function navigateCalendarToMonth(dropdown, targetYear, targetMonth) {
    for (let step = 0; step < 48; step++) {
      if (stopRequested) throw new Error("Остановлено пользователем");
      const cur = getDisplayedCalendarMonthYear(dropdown);
      if (!cur) return false;
      const diff = (targetYear - cur.year) * 12 + (targetMonth - cur.month);
      if (diff === 0) return true;

      let btn = null;
      if (diff >= 12) {
        btn = dropdown.querySelector(".ant-picker-header-super-next-btn");
      } else if (diff <= -12) {
        btn = dropdown.querySelector(".ant-picker-header-super-prev-btn");
      } else if (diff > 0) {
        btn = dropdown.querySelector(".ant-picker-header-next-btn");
      } else {
        btn = dropdown.querySelector(".ant-picker-header-prev-btn");
      }

      if (!btn || !isVisible(btn)) return false;
      btn.click();
      await sleep(70);
    }
    return false;
  }

  async function selectDateTimeInAntDropdown(dropdown, targetIso, targetHms) {
    const dm = targetIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const tm = targetHms.match(/^(\d{2}):(\d{2}):(\d{2})$/);
    if (!dm || !tm) throw new Error(`Некорректная дата/время: ${targetIso} ${targetHms}`);

    const targetYear = parseInt(dm[1], 10);
    const targetMonth = parseInt(dm[2], 10);
    const targetDay = parseInt(dm[3], 10);
    const timeParts = [tm[1], tm[2], tm[3]];

    // 1. Переходим к нужному месяцу/году
    await navigateCalendarToMonth(dropdown, targetYear, targetMonth);

    // 2. Кликаем по нужному дню
    let dayCell = dropdown.querySelector(`td.ant-picker-cell-in-view[title="${targetIso}"]`);
    if (!dayCell) {
      const cells = dropdown.querySelectorAll("td.ant-picker-cell-in-view");
      for (const c of cells) {
        const inner = c.querySelector(".ant-picker-cell-inner") || c;
        if ((inner.textContent || "").trim() === String(targetDay)) {
          dayCell = c;
          break;
        }
      }
    }
    if (!dayCell) {
      throw new Error(`Не найдена ячейка дня ${targetIso} в календаре ПУОС.`);
    }
    triggerMouseClick(dayCell.querySelector(".ant-picker-cell-inner") || dayCell);
    await sleep(130);

    // 3. Выставляем часы, минуты, секунды в колонках времени
    const timeCols = Array.from(dropdown.querySelectorAll(".ant-picker-time-panel-column")).filter(
      (col) => isVisible(col)
    );
    for (let i = 0; i < Math.min(timeCols.length, timeParts.length); i++) {
      const want = timeParts[i];
      const cells = timeCols[i].querySelectorAll(".ant-picker-time-panel-cell");
      let targetCell = null;
      for (const cell of cells) {
        if (cell.classList.contains("ant-picker-time-panel-cell-disabled")) continue;
        const inner = cell.querySelector(".ant-picker-time-panel-cell-inner") || cell;
        if ((inner.textContent || "").trim() === want) {
          targetCell = cell;
          break;
        }
      }
      if (targetCell) {
        const clickTarget = targetCell.querySelector(".ant-picker-time-panel-cell-inner") || targetCell;
        targetCell.scrollIntoView({ block: "nearest" });
        await sleep(35);
        clickTarget.click();
        if (!targetCell.classList.contains("ant-picker-time-panel-cell-selected")) {
          triggerMouseClick(clickTarget);
        }
        await sleep(75);
      }
    }

    // 4. Подтверждаем кнопкой «OK»
    const okBtn = await waitFor(() => {
      const b = dropdown.querySelector(".ant-picker-ok button");
      return b && isVisible(b) && !b.disabled ? b : null;
    }, 2000, 80);

    if (okBtn) {
      okBtn.click();
      await sleep(220);
    }
  }

  async function tryDirectTypeRangeInput(inp, ruDate, hms) {
    const candidates = [
      `${ruDate}, ${hms}`,
      `${ruDate} ${hms}`,
      `${ruDate} ${hms.slice(0, 5)}`,
    ];
    for (const val of candidates) {
      inp.focus();
      triggerMouseClick(inp);
      await sleep(80);
      setReactInputValue(inp, "");
      await sleep(40);
      setReactInputValue(inp, val);
      await sleep(100);
      inp.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        })
      );
      await sleep(160);
      const drop = getVisibleAntPickerDropdown();
      if (drop) {
        const okBtn = drop.querySelector(".ant-picker-ok button");
        if (okBtn && isVisible(okBtn) && !okBtn.disabled) {
          okBtn.click();
          await sleep(180);
        }
      }
      if ((inp.value || "").includes(ruDate)) {
        return true;
      }
    }
    return false;
  }

  function parseFoundTotalCount() {
    // 1. «Нашлось 346 Электронных Документов»
    const els = document.querySelectorAll("div, span, p, b, strong");
    for (const el of els) {
      if (isInExtensionUI(el) || el.childElementCount > 4) continue;
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      const m = txt.match(/Нашлось\s+(\d+)\s+Электронных/i);
      if (m && isVisible(el)) return parseInt(m[1], 10);
    }
    // 2. Резерв: «1-20 из 346» в пагинации
    const totalEl = document.querySelector(".ant-pagination-total-text");
    if (totalEl && isVisible(totalEl)) {
      const m = (totalEl.textContent || "").match(/из\s+(\d+)/i);
      if (m) return parseInt(m[1], 10);
    }
    return null;
  }

  function getTableSignature() {
    const total = parseFoundTotalCount();
    const rows = getVisibleTableRows();
    const firstTxt = rows.length ? (rows[0].textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) : "";
    return `${total ?? "?"}|${rows.length}|${firstTxt}`;
  }

  async function resetPuosFiltersIfNeeded() {
    const resetBtn = findButtonByText(document, /^Сбросить фильтры$/i);
    if (resetBtn && !resetBtn.disabled) {
      const before = getTableSignature();
      resetBtn.click();
      await sleep(300);
      await waitUntilNotLoading();
      await waitFor(() => getTableSignature() !== before, 1800, 150);
      await waitUntilNotLoading();
      await sleep(200);
    }

    // Если в RangePicker всё равно остались значения — жмём крестик очистки
    const picker = findRangePickerInputs();
    if (picker && (picker.startInput.value || picker.endInput.value) && picker.container) {
      picker.container.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      picker.container.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await sleep(80);
      const clearBtn = picker.container.querySelector(".ant-picker-clear");
      if (clearBtn && isVisible(clearBtn)) {
        triggerMouseClick(clearBtn);
        await sleep(250);
        await waitUntilNotLoading();
      }
    }
  }

  async function applyPeriodFilter(startIso, startHms, endIso, endHms) {
    await ensureRegistryPage();
    await resetPuosFiltersIfNeeded();

    const picker = findRangePickerInputs();
    if (!picker) {
      throw new Error("Не найдено поле периода «Начальная дата → Конечная дата» в «Реестре ЭД».");
    }

    const { startInput, endInput } = picker;
    const beforeSig = getTableSignature();
    const startRu = isoToRu(startIso);
    const endRu = isoToRu(endIso);

    appendLog(`Устанавливаю период: ${startRu} ${startHms} → ${endRu} ${endHms}`, "info");

    // 1. Открываем календарь по полю «Начальная дата»
    startInput.scrollIntoView({ block: "center" });
    startInput.focus();
    triggerMouseClick(startInput);
    let dropdown = await waitFor(getVisibleAntPickerDropdown, 3500, 100);

    if (dropdown) {
      // Выбираем начальную дату и время + жмём OK
      await selectDateTimeInAntDropdown(dropdown, startIso, startHms);

      // AntD обычно оставляет календарь открытым и переносит фокус на «Конечная дата»
      await sleep(160);
      dropdown = getVisibleAntPickerDropdown();
      if (!dropdown) {
        endInput.focus();
        triggerMouseClick(endInput);
        dropdown = await waitFor(getVisibleAntPickerDropdown, 3000, 100);
      }

      if (dropdown) {
        await selectDateTimeInAntDropdown(dropdown, endIso, endHms);
      }
    }

    await sleep(250);

    // 2. Проверка, что обе даты реально применились; если нет — пробуем прямой ввод текста
    const startOk = (startInput.value || "").includes(startRu);
    const endOk = (endInput.value || "").includes(endRu);
    if (!startOk || !endOk) {
      appendLog("Уточняю период прямым вводом в поля фильтра...", "warn");
      if (!startOk) await tryDirectTypeRangeInput(startInput, startRu, startHms);
      if (!endOk) await tryDirectTypeRangeInput(endInput, endRu, endHms);
    }

    // Закрываем календарь, если вдруг остался открыт
    if (getVisibleAntPickerDropdown()) {
      document.body.click();
      await sleep(150);
    }

    const appliedStart = (startInput.value || "").trim();
    const appliedEnd = (endInput.value || "").trim();
    if (!appliedStart || !appliedEnd) {
      throw new Error(
        `Не удалось заполнить поля периода (получено: "${appliedStart}" → "${appliedEnd}").`
      );
    }

    appendLog(`Фильтр принят сайтом: ${appliedStart} → ${appliedEnd}`, "ok");

    // 3. Ждём перезагрузку таблицы после применения фильтра
    await sleep(450);
    await waitUntilNotLoading();
    await waitFor(
      () => isAntLoading() || getTableSignature() !== beforeSig,
      3000,
      150
    );
    await waitUntilNotLoading();
    await sleep(350);

    const total = parseFoundTotalCount();
    const rows = getVisibleTableRows();
    appendLog(
      total !== null
        ? `Найдено ЭД за период: ${total} (на текущей странице строк: ${rows.length})`
        : `Строк ЭД на странице: ${rows.length}`,
      "info"
    );
    return { total, visibleRows: rows.length, appliedStart, appliedEnd };
  }

  // ===========================================================================
  // Таблица ЭД, пагинация, открытие карточки и возврат «Назад»
  // ===========================================================================

  function getVisibleTableRows() {
    const rows = Array.from(document.querySelectorAll("tbody tr"));
    return rows.filter((tr) => {
      if (isInExtensionUI(tr)) return false;
      if (tr.classList.contains("ant-table-measure-row")) return false;
      if (tr.classList.contains("ant-table-placeholder")) return false;
      if (tr.getAttribute("aria-hidden") === "true") return false;
      if (tr.querySelector(".ant-empty")) return false;
      if (tr.querySelectorAll("td").length < 2) return false;
      return isVisible(tr);
    });
  }

  function getEdNumberColIndex() {
    const ths = Array.from(document.querySelectorAll("thead th")).filter(
      (th) => !isInExtensionUI(th)
    );
    for (let i = 0; i < ths.length; i++) {
      const txt = (ths[i].textContent || "").replace(/\s+/g, " ").trim();
      if (/номер\s+электронного\s+документа/i.test(txt)) return i;
    }
    return 1;
  }

  function extractRowMeta(row) {
    const tds = Array.from(row.querySelectorAll("td"));
    const edColIdx = getEdNumberColIndex();
    const createdAt = tds[0] ? (tds[0].textContent || "").replace(/\s+/g, " ").trim() : "";

    let edNumber =
      tds[edColIdx] ? (tds[edColIdx].textContent || "").replace(/\s+/g, " ").trim() : "";

    // Если колонка сдвинулась (например, из-за чекбокса), ищем формат номера ЭД вида 36/09/12/26/4116121
    if (!/\d+\/\d{2}\/\d{2}\/\d{2}\/\d+/.test(edNumber)) {
      for (const td of tds) {
        const t = (td.textContent || "").replace(/\s+/g, " ").trim();
        if (/\d+\/\d{2}\/\d{2}\/\d{2}\/\d+/.test(t)) {
          edNumber = t;
          break;
        }
      }
    }

    const rowKey = row.getAttribute("data-row-key") || "";
    const key = edNumber || rowKey || `${createdAt}|${(row.textContent || "").trim().slice(0, 60)}`;
    return {
      key,
      edNumber: edNumber || key,
      createdAt,
      clickCell: tds[edColIdx] || tds[1] || tds[0] || row,
    };
  }

  function getCurrentPageNumber() {
    const active = document.querySelector(".ant-pagination-item-active");
    if (active && !isInExtensionUI(active)) {
      const n = parseInt((active.textContent || "").trim(), 10);
      if (!Number.isNaN(n) && n > 0) return n;
    }
    return 1;
  }

  function findNextPageItem() {
    const nextLi = document.querySelector(".ant-pagination-next");
    if (!nextLi || isInExtensionUI(nextLi) || !isVisible(nextLi)) return null;
    if (nextLi.classList.contains("ant-pagination-disabled")) return null;
    if (nextLi.getAttribute("aria-disabled") === "true") return null;
    const innerBtn = nextLi.querySelector("button");
    if (innerBtn && innerBtn.disabled) return null;
    return innerBtn || nextLi;
  }

  async function goToPage(targetPage) {
    if (getCurrentPageNumber() === targetPage) return true;

    const beforeFirst = (() => {
      const r = getVisibleTableRows();
      return r.length ? (r[0].textContent || "").trim() : "";
    })();

    // 1. Прямой клик по кнопке с номером страницы
    const directItem = Array.from(document.querySelectorAll(".ant-pagination-item")).find(
      (li) =>
        !isInExtensionUI(li) &&
        isVisible(li) &&
        (li.getAttribute("title") === String(targetPage) ||
          (li.textContent || "").trim() === String(targetPage))
    );
    if (directItem) {
      triggerMouseClick(directItem);
    } else {
      // 2. Поле быстрого перехода «Перейти [  ]»
      const jumperInput = document.querySelector(".ant-pagination-options-quick-jumper input");
      if (jumperInput && !isInExtensionUI(jumperInput) && isVisible(jumperInput)) {
        jumperInput.focus();
        setReactInputValue(jumperInput, String(targetPage));
        await sleep(80);
        jumperInput.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
          })
        );
        jumperInput.dispatchEvent(new Event("blur", { bubbles: true }));
      } else {
        // 3. Пошагово через «Вперёд»
        let guard = 0;
        while (getCurrentPageNumber() < targetPage && guard < 100) {
          const nextBtn = findNextPageItem();
          if (!nextBtn) break;
          nextBtn.click();
          await sleep(250);
          await waitUntilNotLoading();
          guard++;
        }
      }
    }

    await waitFor(
      () => getCurrentPageNumber() === targetPage,
      10000,
      150
    );
    await waitUntilNotLoading();
    await waitFor(() => {
      const r = getVisibleTableRows();
      return r.length > 0 && (r[0].textContent || "").trim() !== beforeFirst;
    }, 3000, 150);
    await waitUntilNotLoading();
    await sleep(220);

    return getCurrentPageNumber() === targetPage;
  }

  async function openRowDetail(row, meta) {
    await waitUntilNotLoading();
    row.scrollIntoView({ block: "center" });
    await sleep(100);

    // Если внутри строки есть прямая ссылка — кликаем её, иначе ячейку номера ЭД
    const link = row.querySelector("a");
    const targetEl = link && isVisible(link) ? link : meta.clickCell || row;
    triggerMouseClick(targetEl);

    // Ждём реакции на одиночный клик
    let opened = await waitFor(() => isOnDetailPage() || isAntLoading(), 2200, 120);
    if (!opened) {
      // Резерв: двойной клик по строке
      row.dispatchEvent(
        new MouseEvent("dblclick", { bubbles: true, cancelable: true, view: window })
      );
    }

    const detailReady = await waitFor(
      () => isOnDetailPage() && Boolean(findOpenPdfButton()),
      15000,
      150
    );
    await waitUntilNotLoading();

    if (!detailReady) {
      throw new Error(`Карточка ЭД ${meta.edNumber} не открылась.`);
    }
    await sleep(180);
  }

  async function returnToRegistry(expectedPage) {
    const backBtn = findBackButton();
    if (backBtn) {
      backBtn.click();
    } else {
      const nav = findRegistryNavTab();
      if (nav) {
        nav.el.click();
        triggerMouseClick(nav.container);
      } else {
        window.history.back();
      }
    }

    const backOk = await waitFor(isOnRegistryPage, 15000, 150);
    if (!backOk) {
      throw new Error("Не удалось вернуться в таблицу «Реестр ЭД».");
    }
    await waitUntilNotLoading();
    await sleep(220);

    // Если при возврате сбросилась текущая страница пагинации — возвращаемся на нужную
    if (expectedPage > 1 && getCurrentPageNumber() !== expectedPage) {
      await goToPage(expectedPage);
    }
  }

  // ===========================================================================
  // Перехват PDF через page_hook.js (world: MAIN) и склейка через PDFLib
  // ===========================================================================

  function capturePdfOnce(pdfBtn, timeoutMs = PDF_CAPTURE_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const token = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      let settled = false;
      let timer = null;
      let stopPoll = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (stopPoll) clearInterval(stopPoll);
        window.removeEventListener("message", onMessage);
        window.postMessage(
          { __puosCmd: true, type: "PUOS_CAPTURE_STOP", token },
          window.location.origin
        );
      };

      const finishOk = (bytes) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(bytes);
      };

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const onMessage = (event) => {
        if (event.source !== window || event.origin !== window.location.origin) return;
        const data = event.data;
        if (!data || !data.__puosHook || data.token !== token) return;

        if (data.type === "PUOS_PDF_CAPTURED" && data.buffer) {
          const u8 =
            data.buffer instanceof ArrayBuffer
              ? new Uint8Array(data.buffer)
              : new Uint8Array(data.buffer.buffer || data.buffer);
          finishOk(u8);
        } else if (data.type === "PUOS_PDF_ERROR") {
          finishErr(new Error(data.error || "Ошибка перехвата PDF"));
        }
      };

      window.addEventListener("message", onMessage);

      // Включаем режим перехвата в MAIN-world скрипте перед кликом
      window.postMessage(
        { __puosCmd: true, type: "PUOS_CAPTURE_START", token },
        window.location.origin
      );

      stopPoll = setInterval(() => {
        if (stopRequested) {
          finishErr(new Error("Остановлено пользователем"));
        }
      }, 150);

      timer = setTimeout(() => {
        finishErr(new Error("Таймаут ожидания PDF (22 сек.)"));
      }, timeoutMs);

      // Небольшая пауза, чтобы MAIN-world успел обработать PUOS_CAPTURE_START
      setTimeout(() => {
        if (settled) return;
        try {
          pdfBtn.scrollIntoView({ block: "center" });
          pdfBtn.click();
        } catch (err) {
          finishErr(err);
        }
      }, 45);
    });
  }

  async function capturePdfFromDetailPage(edNumber) {
    const pdfBtn = findOpenPdfButton();
    if (!pdfBtn) {
      throw new Error(`На карточке ${edNumber} не найдена кнопка «Открыть в формате PDF».`);
    }

    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (stopRequested) throw new Error("Остановлено пользователем");
      try {
        const bytes = await capturePdfOnce(pdfBtn, PDF_CAPTURE_TIMEOUT_MS);
        if (!bytes || bytes.byteLength < 100) {
          throw new Error("Получен пустой PDF-файл");
        }
        return bytes;
      } catch (err) {
        lastErr = err;
        if (stopRequested) throw err;
        if (attempt === 1) {
          appendLog(`[ПОВТОР] ${edNumber}: ${err.message} — пробую ещё раз...`, "warn");
          await sleep(800);
          await waitUntilNotLoading();
        }
      }
    }
    throw lastErr || new Error("Не удалось получить PDF");
  }

  async function mergeCollectedPdfs(collectedDocs) {
    if (!window.PDFLib || !window.PDFLib.PDFDocument) {
      throw new Error("Библиотека pdf-lib не загружена. Перезагрузите расширение.");
    }

    const mergedDoc = await window.PDFLib.PDFDocument.create();
    let totalPages = 0;
    let mergedCount = 0;
    const mergeFailed = [];

    for (const item of collectedDocs) {
      try {
        const srcDoc = await window.PDFLib.PDFDocument.load(item.bytes, {
          ignoreEncryption: true,
        });
        const pageIndices = srcDoc.getPageIndices();
        const copiedPages = await mergedDoc.copyPages(srcDoc, pageIndices);
        copiedPages.forEach((p) => mergedDoc.addPage(p));
        totalPages += copiedPages.length;
        mergedCount++;
      } catch (err) {
        mergeFailed.push(item.edNumber);
        appendLog(`[ОШИБКА СКЛЕЙКИ] ${item.edNumber}: ${err.message || err}`, "err");
      }
    }

    if (mergedCount === 0) {
      throw new Error("Не удалось объединить ни один PDF-документ.");
    }

    const bytes = await mergedDoc.save();
    return { bytes, docCount: mergedCount, pageCount: totalPages, mergeFailed };
  }

  function uint8ToBase64(u8) {
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < u8.length; i += step) {
      const slice = u8.subarray(i, Math.min(i + step, u8.length));
      bin += String.fromCharCode.apply(null, slice);
    }
    return btoa(bin);
  }

  function sendMergedPdfToPrintTab(result, autoPrint) {
    return new Promise((resolve, reject) => {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.connect) {
        reject(new Error("Нет связи с background.js расширения."));
        return;
      }

      const port = chrome.runtime.connect({ name: "PUOS_PDF_UPLOAD" });
      let done = false;

      port.onMessage.addListener((resp) => {
        if (done) return;
        done = true;
        try {
          port.disconnect();
        } catch (_) {}
        if (resp && resp.ok) {
          resolve(resp);
        } else {
          reject(new Error((resp && resp.error) || "Не удалось открыть страницу печати."));
        }
      });

      port.onDisconnect.addListener(() => {
        if (!done) {
          done = true;
          const errMsg =
            chrome.runtime.lastError ? chrome.runtime.lastError.message : "Канал передачи PDF закрыт";
          reject(new Error(errMsg));
        }
      });

      port.postMessage({
        type: "INIT",
        meta: {
          filename: result.filename,
          periodLabel: result.periodLabel,
          docCount: result.docCount,
          pageCount: result.pageCount,
          failedDocs: result.failedDocs || [],
        },
      });

      // Передаём чанками по 1.5 МБ (надёжно даже для 100+ документов)
      const CHUNK_SIZE = 1500 * 1024;
      const bytes = result.bytes;
      for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
        const slice = bytes.subarray(offset, Math.min(offset + CHUNK_SIZE, bytes.length));
        port.postMessage({
          type: "CHUNK",
          data: uint8ToBase64(slice),
        });
      }

      port.postMessage({
        type: "COMMIT",
        autoPrint: Boolean(autoPrint),
      });
    });
  }

  function downloadPdfBytes(bytes, filename) {
    const blob = new Blob([bytes], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // ===========================================================================
  // Основные сценарии: «Только фильтр» и «Собрать и распечатать ЭД»
  // ===========================================================================

  function readFormOptions() {
    const startDate = document.getElementById("puos-start-date").value;
    const endDate = document.getElementById("puos-end-date").value;
    const startTime = normalizeTimeHms(document.getElementById("puos-start-time").value, "07:00:00");
    const endTime = normalizeTimeHms(document.getElementById("puos-end-time").value, "19:00:00");
    const autoPrint = Boolean(document.getElementById("puos-auto-print").checked);
    const saveFile = Boolean(document.getElementById("puos-save-file").checked);
    const testMode = Boolean(document.getElementById("puos-test-mode").checked);

    if (!startDate || !endDate) {
      throw new Error("Выберите начальную и конечную даты периода.");
    }
    const startMs = parseIsoDateTimeMs(startDate, startTime);
    const endMs = parseIsoDateTimeMs(endDate, endTime);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      throw new Error("Некорректный формат даты или времени.");
    }
    if (startMs > endMs) {
      throw new Error("Начальная дата/время не может быть позже конечной.");
    }

    const startRu = isoToRu(startDate);
    const endRu = isoToRu(endDate);
    const periodLabel = `${startRu} ${startTime.slice(0, 5)} — ${endRu} ${endTime.slice(0, 5)}`;
    const safeFileName = `ПУОС_ЭД_${startDate}_${startTime.slice(0, 5).replace(":", "-")}_${endDate}_${endTime.slice(0, 5).replace(":", "-")}.pdf`;

    return {
      startDate,
      endDate,
      startTime,
      endTime,
      autoPrint,
      saveFile,
      testMode,
      periodLabel,
      safeFileName,
    };
  }

  async function runFilterOnly() {
    if (isRunning) return;
    let opts;
    try {
      opts = readFormOptions();
    } catch (err) {
      openLogPanel();
      appendLog(`[ОШИБКА] ${err.message}`, "err");
      return;
    }

    isRunning = true;
    stopRequested = false;
    clearLog();
    openLogPanel();
    updateProgressUI(0, 0, 0, 0, 0);
    setControlsRunningState(true);

    try {
      const res = await applyPeriodFilter(
        opts.startDate,
        opts.startTime,
        opts.endDate,
        opts.endTime
      );
      appendLog(
        `Готово! В «Реестре ЭД» выставлен период ${opts.periodLabel}.` +
          (res.total !== null ? ` Найдено ЭД: ${res.total}.` : ""),
        "ok"
      );
    } catch (err) {
      appendLog(`[ОШИБКА] ${err.message || err}`, "err");
    } finally {
      isRunning = false;
      stopRequested = false;
      setControlsRunningState(false);
    }
  }

  async function runCollectAndPrint() {
    if (isRunning) return;
    let opts;
    try {
      opts = readFormOptions();
    } catch (err) {
      openLogPanel();
      appendLog(`[ОШИБКА] ${err.message}`, "err");
      return;
    }

    isRunning = true;
    stopRequested = false;
    clearLog();
    openLogPanel();
    updateProgressUI(0, 0, 0, 0, 0);
    setControlsRunningState(true);

    const collected = [];
    const failedDocs = [];
    const processedKeys = new Set();
    let okCount = 0;
    let skipCount = 0;
    let errCount = 0;
    let plannedTotal = 0;

    try {
      appendLog(
        `Старт сбора ЭД: ${opts.periodLabel}` +
          (opts.testMode ? ` [ТЕСТ: макс. ${TEST_MODE_MAX_DOCS} док., без автопечати]` : ""),
        "info"
      );

      const filterRes = await applyPeriodFilter(
        opts.startDate,
        opts.startTime,
        opts.endDate,
        opts.endTime
      );

      if (filterRes.total === 0 || filterRes.visibleRows === 0) {
        appendLog("За выбранный период электронных документов не найдено.", "warn");
        return;
      }

      plannedTotal =
        opts.testMode && filterRes.total !== null
          ? Math.min(filterRes.total, TEST_MODE_MAX_DOCS)
          : opts.testMode
          ? TEST_MODE_MAX_DOCS
          : filterRes.total || filterRes.visibleRows;

      updateProgressUI(0, plannedTotal, 0, 0, 0);

      let currentPage = getCurrentPageNumber();
      let maxLimitReached = false;

      while (!stopRequested && !maxLimitReached) {
        await ensureRegistryPage();
        if (getCurrentPageNumber() !== currentPage) {
          await goToPage(currentPage);
        }

        // Ищем первую необработанную строку на текущей странице
        let nextTarget = null;
        const rows = getVisibleTableRows();
        for (const r of rows) {
          const meta = extractRowMeta(r);
          if (!processedKeys.has(meta.key)) {
            nextTarget = { row: r, meta };
            break;
          }
        }

        if (!nextTarget) {
          // Все строки на этой странице обработаны — пробуем перейти на следующую
          const nextBtn = findNextPageItem();
          if (!nextBtn) {
            break;
          }
          const nextPageNum = currentPage + 1;
          appendLog(`Переход на страницу ${nextPageNum}...`, "info");
          const moved = await goToPage(nextPageNum);
          if (!moved) {
            appendLog(`Не удалось перейти на страницу ${nextPageNum}, завершаю обход.`, "warn");
            break;
          }
          currentPage = nextPageNum;
          continue;
        }

        const { row, meta } = nextTarget;
        processedKeys.add(meta.key);

        const doneSoFar = okCount + skipCount + errCount;
        if (doneSoFar >= plannedTotal) {
          plannedTotal = doneSoFar + 1;
        }

        try {
          appendLog(
            `[${doneSoFar + 1}/${plannedTotal}] Открываю ЭД ${meta.edNumber}...`,
            "info"
          );
          await openRowDetail(row, meta);

          const pdfBytes = await capturePdfFromDetailPage(meta.edNumber);
          collected.push({
            edNumber: meta.edNumber,
            createdAt: meta.createdAt,
            bytes: pdfBytes,
          });
          okCount++;
          appendLog(
            `[OK] ${meta.edNumber} (${formatSize(pdfBytes.byteLength)})`,
            "ok"
          );
        } catch (err) {
          if (stopRequested) break;
          errCount++;
          failedDocs.push(meta.edNumber);
          appendLog(`[ОШИБКА] ${meta.edNumber}: ${err.message || err}`, "err");
        } finally {
          updateProgressUI(okCount + skipCount + errCount, plannedTotal, okCount, skipCount, errCount);
          if (!stopRequested && isOnDetailPage()) {
            try {
              await returnToRegistry(currentPage);
            } catch (backErr) {
              appendLog(`[ОШИБКА] Возврат в реестр: ${backErr.message || backErr}`, "err");
              throw backErr;
            }
          }
        }

        if (opts.testMode && okCount + errCount >= TEST_MODE_MAX_DOCS) {
          maxLimitReached = true;
          appendLog(`Тестовый режим: достигнут лимит ${TEST_MODE_MAX_DOCS} ЭД.`, "warn");
        }
      }

      if (stopRequested) {
        appendLog(
          `Остановлено пользователем. Собрано PDF до остановки: ${collected.length}.`,
          "warn"
        );
      }

      if (collected.length === 0) {
        appendLog("Не собрано ни одного PDF — объединять и печатать нечего.", "warn");
        return;
      }

      appendLog(`Объединяю ${collected.length} PDF в один общий документ...`, "info");
      const merged = await mergeCollectedPdfs(collected);
      const allFailed = [...failedDocs, ...merged.mergeFailed];

      lastMergedResult = {
        bytes: merged.bytes,
        filename: opts.safeFileName,
        periodLabel: opts.periodLabel,
        docCount: merged.docCount,
        pageCount: merged.pageCount,
        failedDocs: allFailed,
      };
      renderReadyPdfCard();

      appendLog(
        `Общий PDF готов: ${merged.docCount} ЭД · ${merged.pageCount} стр. (${formatSize(merged.bytes.byteLength)})`,
        "ok"
      );

      if (opts.saveFile) {
        downloadPdfBytes(merged.bytes, opts.safeFileName);
        appendLog(`Сохранён файл: ${opts.safeFileName}`, "ok");
      }

      if (!stopRequested) {
        const shouldAutoPrint = opts.autoPrint && !opts.testMode;
        appendLog(
          shouldAutoPrint
            ? "Открываю объединённый PDF и окно печати..."
            : "Открываю предпросмотр объединённого PDF...",
          "info"
        );
        await sendMergedPdfToPrintTab(lastMergedResult, shouldAutoPrint);
      }
    } catch (err) {
      appendLog(`[ОШИБКА] ${err.message || err}`, "err");
    } finally {
      isRunning = false;
      stopRequested = false;
      setControlsRunningState(false);
    }
  }

  // ===========================================================================
  // UI сайдбара и круглой кнопки FAB (в стиле ПУОС + ets-waybill-automizer)
  // ===========================================================================

  function setPanelOpen(open) {
    const panel = document.getElementById("puos-auto-panel");
    const fabWrap = document.getElementById("puos-auto-fab-wrap");
    if (!panel || !fabWrap) return;
    panel.classList.toggle("open", open);
    fabWrap.classList.toggle("hidden", open);
    document.documentElement.classList.toggle("puos-sidebar-open", open);

    if (open) {
      syncLayoutGeometry();
      if (!updateCheckedOnce) {
        updateCheckedOnce = true;
        checkForUpdates(true);
      }
    }
  }

  function syncLayoutGeometry() {
    // 1. Выравниваем высоту шапки сайдбара под шапку ПУОС
    const header = document.querySelector("header, .ant-layout-header, [class*='header' i]");
    const panelHeader = document.querySelector("#puos-auto-panel .puos-p-header");
    if (header && panelHeader && !isInExtensionUI(header) && isVisible(header)) {
      const h = Math.round(header.getBoundingClientRect().height);
      if (h >= 44 && h <= 80) {
        panelHeader.style.minHeight = `${h}px`;
        panelHeader.style.height = `${h}px`;
      }
    }

    // 2. Позиционируем FAB прямо над круглой кнопкой чата в правом нижнем углу ПУОС
    const fabWrap = document.getElementById("puos-auto-fab-wrap");
    if (!fabWrap) return;

    const fixedCandidates = Array.from(
      document.querySelectorAll("button, a, div, iframe")
    ).filter((el) => {
      if (isInExtensionUI(el) || !isVisible(el)) return false;
      const st = window.getComputedStyle(el);
      if (st.position !== "fixed") return false;
      const r = el.getBoundingClientRect();
      return (
        r.width >= 38 &&
        r.width <= 84 &&
        r.height >= 38 &&
        r.height <= 84 &&
        window.innerWidth - r.right <= 50 &&
        window.innerHeight - r.bottom <= 50
      );
    });

    if (fixedCandidates.length > 0) {
      // Берём самый правый/нижний элемент (виджет чата ПУОС)
      fixedCandidates.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
      const chatRect = fixedCandidates[0].getBoundingClientRect();
      const rightGap = Math.max(8, Math.round(window.innerWidth - chatRect.right + (chatRect.width - 56) / 2));
      const bottomPos = Math.round(window.innerHeight - chatRect.top + 14);
      fabWrap.style.right = `${rightGap}px`;
      fabWrap.style.bottom = `${bottomPos}px`;
    }
  }

  function switchView(view) {
    activeView = view;
    const secMain = document.getElementById("puos-sec-main");
    const secSettings = document.getElementById("puos-sec-settings");
    const verBtn = document.getElementById("puos-ver-btn");
    const footerRowStart = document.getElementById("puos-footer-row-start");
    const filterOnlyBtn = document.getElementById("puos-filter-only-btn");
    const backMainBtn = document.getElementById("puos-btn-back-main");

    if (secMain) secMain.classList.toggle("puos-p-section-hidden", view !== "main");
    if (secSettings) secSettings.classList.toggle("puos-p-section-hidden", view !== "settings");
    if (verBtn) verBtn.classList.toggle("active", view === "settings");
    if (footerRowStart) footerRowStart.classList.toggle("hidden", view !== "main");
    if (filterOnlyBtn) filterOnlyBtn.style.display = view === "main" ? "" : "none";
    if (backMainBtn) backMainBtn.style.display = view === "settings" ? "" : "none";
  }

  function syncPeriodInputsLock() {
    const locked =
      isRunning ||
      datePreset !== "custom" ||
      shiftMode === "day" ||
      shiftMode === "night";
    ["puos-start-date", "puos-end-date", "puos-start-time", "puos-end-time"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = locked;
    });
  }

  function setControlsRunningState(running) {
    const startBtn = document.getElementById("puos-start-btn");
    const filterOnlyBtn = document.getElementById("puos-filter-only-btn");
    const inputs = document.querySelectorAll(
      "#puos-sec-main input, #puos-sec-main button.puos-quick-btn, #puos-sec-main button.puos-p-seg-btn"
    );

    inputs.forEach((el) => {
      el.disabled = running;
    });
    if (!running) {
      syncPeriodInputsLock();
    }
    if (filterOnlyBtn) filterOnlyBtn.disabled = running;

    if (startBtn) {
      if (running) {
        startBtn.textContent = "■ Остановить";
        startBtn.className = "puos-p-btn puos-p-btn-red";
      } else {
        startBtn.textContent = "Собрать и распечатать ЭД";
        startBtn.className = "puos-p-btn puos-p-btn-blue";
      }
    }
  }

  function updateProgressUI(done, total, okCount, skipCount, errCount) {
    const box = document.getElementById("puos-prog-box");
    const fill = document.getElementById("puos-prog-fill");
    const pctEl = document.getElementById("puos-prog-pct");
    const labelEl = document.getElementById("puos-prog-label");
    const cOk = document.getElementById("puos-cnt-ok");
    const cSkip = document.getElementById("puos-cnt-skip");
    const cErr = document.getElementById("puos-cnt-err");

    if (box) box.style.display = total > 0 ? "block" : "none";
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    if (fill) fill.style.width = `${pct}%`;
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (labelEl) labelEl.textContent = `${done} / ${total}`;
    if (cOk) cOk.textContent = `✓ ${okCount}`;
    if (cSkip) cSkip.textContent = `⏭ ${skipCount}`;
    if (cErr) cErr.textContent = `✕ ${errCount}`;
  }

  function renderReadyPdfCard() {
    const card = document.getElementById("puos-ready-card");
    const title = document.getElementById("puos-ready-title");
    if (!card || !title) return;
    if (!lastMergedResult) {
      card.classList.remove("visible");
      return;
    }
    title.textContent = `Готов PDF: ${lastMergedResult.docCount} ЭД · ${lastMergedResult.pageCount} стр. (${formatSize(lastMergedResult.bytes.byteLength)})`;
    card.classList.add("visible");
  }

  function openLogPanel() {
    const logEl = document.getElementById("puos-log");
    const btn = document.getElementById("puos-toggle-log-btn");
    if (logEl && !logEl.classList.contains("open")) {
      logEl.classList.add("open");
      if (btn) btn.textContent = "Скрыть журнал";
    }
  }

  function appendLog(msg, level = "info") {
    const now = new Date().toTimeString().slice(0, 8);
    const line = `${now} | ${msg}`;
    logLines.push(line);

    const logEl = document.getElementById("puos-log");
    if (!logEl) return;
    const div = document.createElement("div");
    div.className = `puos-log-${level}`;
    div.textContent = line;
    logEl.appendChild(div);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function clearLog() {
    logLines = [];
    const logEl = document.getElementById("puos-log");
    if (logEl) logEl.innerHTML = "";
  }

  // ===========================================================================
  // Обновления с GitHub (1 клик через Native Messaging, как в ЕТС)
  // ===========================================================================

  function reloadExtensionAndPage() {
    const updStatus = document.getElementById("puos-upd-status");
    if (updStatus) updStatus.textContent = "Перезапуск расширения...";
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      try {
        chrome.runtime.sendMessage({ type: "PUOS_RELOAD_EXTENSION" }, () => {
          void chrome.runtime.lastError;
        });
      } catch (_) {}
    }
    setTimeout(() => {
      window.location.reload();
    }, 750);
  }

  function setUpdateIndicators(hasUpdate, remoteVersion) {
    updateAvailable = Boolean(hasUpdate);
    const banner = document.getElementById("puos-update-banner");
    const txt = document.getElementById("puos-update-text");
    const fabDot = document.getElementById("puos-fab-dot");
    const verDot = document.getElementById("puos-ver-dot");
    const settingsBtn = document.getElementById("puos-btn-check-update");

    if (banner && txt) {
      if (hasUpdate) {
        txt.textContent = `Доступно обновление v${remoteVersion}`;
        if (!updateBannerDismissed) {
          banner.classList.add("visible");
        }
      } else {
        banner.classList.remove("visible");
      }
    }
    if (settingsBtn) {
      if (hasUpdate) {
        settingsBtn.textContent = "Обновить";
        settingsBtn.className = "puos-p-btn puos-p-btn-green";
      } else {
        settingsBtn.textContent = "Проверить обновления";
        settingsBtn.className = "puos-p-btn puos-p-btn-navy";
      }
    }
    if (fabDot) fabDot.classList.toggle("visible", hasUpdate);
    if (verDot) verDot.classList.toggle("visible", hasUpdate);
  }

  function runOneClickUpdate() {
    const btn = document.getElementById("puos-update-reload-btn");
    const settingsBtn = document.getElementById("puos-btn-check-update");
    const updStatus = document.getElementById("puos-upd-status");
    const bannerTxt = document.getElementById("puos-update-text");

    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      return;
    }

    const setBusy = (busy) => {
      if (btn) {
        btn.disabled = busy;
        btn.textContent = busy ? "Обновление..." : "Обновить";
      }
      if (settingsBtn && updateAvailable) {
        settingsBtn.disabled = busy;
        settingsBtn.textContent = busy ? "Обновление..." : "Обновить";
      }
    };

    setBusy(true);
    if (updStatus) updStatus.textContent = "Скачивание и установка обновления...";

    chrome.runtime.sendMessage(
      {
        type: "PUOS_RUN_NATIVE_UPDATE",
        repo: ghConfigCache.repo,
        branch: ghConfigCache.branch,
        path: ghConfigCache.path,
      },
      (resp) => {
        if (chrome.runtime.lastError || !resp) {
          const msg = chrome.runtime.lastError ? chrome.runtime.lastError.message : "нет ответа";
          setBusy(false);
          if (updStatus) updStatus.textContent = `Ошибка обновления: ${msg}`;
          appendLog(`[ОШИБКА] Обновление: ${msg}`, "err");
          openLogPanel();
          return;
        }
        if (!resp.ok) {
          setBusy(false);
          const hint = resp.needsInstall
            ? "Запустите 1 раз install_updater.bat (Windows) или install_updater_mac.sh (Mac)."
            : resp.error;
          if (updStatus) updStatus.textContent = hint;
          appendLog(`[ОБНОВЛЕНИЕ] ${hint}`, "warn");
          openLogPanel();
          return;
        }

        const verStr = resp.version ? `v${resp.version}` : "новой версии";
        if (bannerTxt) bannerTxt.textContent = `Обновлено до ${verStr}! Перезагрузка...`;
        if (updStatus) updStatus.textContent = `Обновлено до ${verStr}! Перезагрузка страницы...`;
        setTimeout(() => {
          window.location.reload();
        }, 900);
      }
    );
  }

  function checkForUpdates(silent = false) {
    const updStatus = document.getElementById("puos-upd-status");
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      if (!silent && updStatus) updStatus.textContent = "Доступно только в установленном расширении.";
      return;
    }

    if (!silent && updStatus) updStatus.textContent = "Проверка обновлений...";

    chrome.runtime.sendMessage(
      {
        type: "PUOS_CHECK_UPDATE",
        repo: ghConfigCache.repo,
        branch: ghConfigCache.branch,
        path: ghConfigCache.path,
      },
      (resp) => {
        if (chrome.runtime.lastError || !resp) {
          if (!silent && updStatus) updStatus.textContent = "Не удалось проверить обновления.";
          return;
        }
        if (!resp.ok) {
          if (!silent && updStatus) updStatus.textContent = `Ошибка проверки: ${resp.error}`;
          return;
        }

        if (resp.hasUpdate) {
          setUpdateIndicators(true, resp.remoteVersion);
          if (updStatus) updStatus.textContent = `Доступно обновление v${resp.remoteVersion}.`;
        } else {
          setUpdateIndicators(false, "");
          if (!silent && updStatus) updStatus.textContent = "У вас установлена актуальная версия.";
        }
      }
    );
  }

  // ===========================================================================
  // Построение UI панели
  // ===========================================================================

  function createPanelUI() {
    if (document.getElementById("puos-auto-panel")) return;

    // Круглая кнопка FAB над чатом ПУОС
    const fabWrap = document.createElement("div");
    fabWrap.id = "puos-auto-fab-wrap";
    fabWrap.innerHTML = `
      <div id="puos-auto-fab-tip">Автопечать ЭД · v${CURRENT_VERSION}</div>
      <button id="puos-auto-fab" type="button" aria-label="Открыть панель ПУОС Автопечать ЭД">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="6 9 6 2 18 2 18 9"></polyline>
          <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path>
          <rect x="6" y="14" width="12" height="8"></rect>
        </svg>
        <span id="puos-fab-dot"></span>
      </button>
    `;
    document.body.appendChild(fabWrap);

    // Боковая панель
    const panel = document.createElement("div");
    panel.id = "puos-auto-panel";
    panel.innerHTML = `
      <div class="puos-p-header">
        <div class="puos-p-title">
          <span class="puos-p-badge">ПУОС</span>
          <span>Автопечать ЭД</span>
        </div>
        <div class="puos-p-header-actions">
          <button class="puos-p-ver-btn" id="puos-ver-btn" type="button" title="Обновление расширения">
            <span>v${CURRENT_VERSION}</span>
            <span class="puos-ver-dot" id="puos-ver-dot"></span>
          </button>
        </div>
      </div>

      <div class="puos-p-update-banner" id="puos-update-banner">
        <span id="puos-update-text" style="font-weight:700;"></span>
        <div class="puos-p-update-actions">
          <button class="puos-p-btn puos-p-btn-blue" id="puos-update-reload-btn" type="button" style="padding:4px 10px; font-size:12px;">
            Обновить
          </button>
          <button class="puos-p-update-close" id="puos-update-close-btn" type="button" title="Скрыть уведомление" aria-label="Скрыть уведомление">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      </div>

      <div class="puos-p-body">
        <!-- Основной экран -->
        <div id="puos-sec-main" style="display:flex; flex-direction:column; gap:11px;">
          <div class="puos-p-card">
            <div class="puos-p-row" style="justify-content:space-between;">
              <span class="puos-p-label">Период выездок (дата создания ЭД)</span>
            </div>

            <!-- Быстрые пресеты дат -->
            <div class="puos-quick-grid">
              <button class="puos-quick-btn active" id="puos-q-today" type="button">Сегодня</button>
              <button class="puos-quick-btn" id="puos-q-yesterday" type="button">Вчера</button>
              <button class="puos-quick-btn" id="puos-q-custom" type="button">Свой</button>
            </div>

            <!-- Переключатель смен -->
            <div class="puos-p-seg">
              <button class="puos-p-seg-btn active" id="puos-shift-day" type="button">☀ День 07–19</button>
              <button class="puos-p-seg-btn" id="puos-shift-night" type="button">☾ Ночь 19–07</button>
            </div>

            <!-- Дата и время От / До -->
            <div class="puos-dt-grid">
              <div class="puos-dt-row">
                <span class="puos-dt-tag">От</span>
                <input class="puos-p-input" id="puos-start-date" type="date" />
                <input class="puos-p-input" id="puos-start-time" type="text" value="07:00:00" placeholder="07:00:00" />
              </div>
              <div class="puos-dt-row">
                <span class="puos-dt-tag">До</span>
                <input class="puos-p-input" id="puos-end-date" type="date" />
                <input class="puos-p-input" id="puos-end-time" type="text" value="19:00:00" placeholder="19:00:00" />
              </div>
            </div>
          </div>

          <!-- Опции -->
          <div class="puos-p-checks">
            <label class="puos-p-check-row">
              <input type="checkbox" id="puos-auto-print" checked />
              <span>Сразу открыть окно печати после склейки PDF</span>
            </label>
            <label class="puos-p-check-row">
              <input type="checkbox" id="puos-save-file" />
              <span>Скачать общий PDF</span>
            </label>
            <label class="puos-p-check-row" title="Соберёт максимум ${TEST_MODE_MAX_DOCS} первых ЭД и откроет предпросмотр без автопечати">
              <input type="checkbox" id="puos-test-mode" />
              <span>Тестовый режим (макс. ${TEST_MODE_MAX_DOCS} ЭД, без автопечати)</span>
            </label>
          </div>

          <!-- Плашка последнего собранного PDF -->
          <div class="puos-ready-card" id="puos-ready-card">
            <div class="puos-ready-title" id="puos-ready-title"></div>
            <div class="puos-p-row">
              <button class="puos-p-btn puos-p-btn-green" id="puos-btn-reprint" type="button" style="flex:1; padding:6px 8px; font-size:12px;">
                Открыть печать
              </button>
              <button class="puos-p-btn puos-p-btn-soft" id="puos-btn-redownload" type="button" style="flex:1; padding:6px 8px; font-size:12px;">
                Скачать PDF
              </button>
            </div>
          </div>

          <!-- Памятка -->
          <details class="puos-p-guide">
            <summary>Как работает расширение</summary>
            <ol class="puos-p-guide-steps">
              <li>Выберите дату (<b>Сегодня</b>, <b>Вчера</b> или <b>Свой</b>) и смену (<b>День 07–19</b> или <b>Ночь 19–07</b>).</li>
              <li>Нажмите <b>«Собрать и распечатать ЭД»</b> — расширение само откроет <b>«Реестр ЭД»</b> и выставит фильтр.</li>
              <li>Пройдёт по всем страницам, заберёт PDF каждого документа без лишних вкладок и склеит их в <b>один PDF</b>.</li>
              <li>Откроется предпросмотр и одно окно печати для всего пакета.</li>
            </ol>
          </details>

          <!-- Прогресс и сворачиваемый журнал -->
          <div class="puos-p-progress-wrap">
            <div id="puos-prog-box" style="display:none;">
              <div class="puos-p-row" style="justify-content:space-between; font-size:11.5px; margin-bottom:4px;">
                <span id="puos-prog-label" style="font-weight:600; color:#263240;">0 / 0</span>
                <span id="puos-prog-pct" style="font-weight:700; color:#0958d9;">0%</span>
              </div>
              <div class="puos-p-prog-track"><div class="puos-p-prog-fill" id="puos-prog-fill"></div></div>
            </div>

            <div class="puos-p-counters">
              <div class="puos-p-pills">
                <span class="puos-pill puos-pill-ok" id="puos-cnt-ok" title="Собрано PDF">✓ 0</span>
                <span class="puos-pill puos-pill-warn" id="puos-cnt-skip" title="Пропущено">⏭ 0</span>
                <span class="puos-pill puos-pill-err" id="puos-cnt-err" title="Ошибки">✕ 0</span>
              </div>
              <button class="puos-p-link-btn" id="puos-toggle-log-btn" type="button">Показать журнал</button>
            </div>

            <div class="puos-p-log" id="puos-log"></div>
          </div>
        </div>

        <!-- Вкладка: Обновление (по клику на версию в шапке) -->
        <div id="puos-sec-settings" class="puos-p-section-hidden" style="display:flex; flex-direction:column; gap:10px;">
          <div class="puos-p-info-card" style="display:flex; flex-direction:column; gap:8px;">
            <div class="puos-p-row" style="justify-content:space-between;">
              <span class="puos-p-label">Обновление с GitHub</span>
              <span style="font-size:12px; font-weight:700; color:#0958d9;">v${CURRENT_VERSION}</span>
            </div>
            <div id="puos-upd-status" style="font-size:12px; color:#555;">Нажмите «Проверить обновления».</div>
            <div class="puos-p-row">
              <button class="puos-p-btn puos-p-btn-navy" id="puos-btn-check-update" type="button" style="flex:1; padding:6px 8px; font-size:12px;">
                Проверить обновления
              </button>
              <button class="puos-p-btn puos-p-btn-gray" id="puos-btn-reload-ext" type="button" style="padding:6px 10px; font-size:12px;" title="Перезапустить расширение">
                ↻ Перезапуск
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Закреплённый футер -->
      <div class="puos-p-footer" id="puos-p-footer">
        <div class="puos-p-footer-row" id="puos-footer-row-start">
          <button class="puos-p-btn puos-p-btn-blue" id="puos-start-btn" type="button" style="flex:1;">
            Собрать и распечатать ЭД
          </button>
        </div>
        <div class="puos-p-footer-row">
          <button class="puos-p-btn puos-p-btn-soft" id="puos-filter-only-btn" type="button" style="flex:1; padding:7px 8px; font-size:12px;">
            Только применить фильтр
          </button>
          <button class="puos-p-btn puos-p-btn-soft" id="puos-btn-back-main" type="button" style="flex:1; padding:7px 8px; font-size:12px; display:none;">
            ← Вернуться к панели печати
          </button>
          <button class="puos-p-btn puos-p-btn-gray" id="puos-footer-close-btn" type="button" title="Закрыть панель" aria-label="Закрыть панель" style="width:38px; height:34px; padding:0; flex:none;">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(panel);

    // -------------------------------------------------------------------------
    // Состояние и привязка контролов периода
    // -------------------------------------------------------------------------
    const startDateEl = document.getElementById("puos-start-date");
    const endDateEl = document.getElementById("puos-end-date");
    const startTimeEl = document.getElementById("puos-start-time");
    const endTimeEl = document.getElementById("puos-end-time");
    const autoPrintEl = document.getElementById("puos-auto-print");
    const saveFileEl = document.getElementById("puos-save-file");
    const testModeEl = document.getElementById("puos-test-mode");

    const btnToday = document.getElementById("puos-q-today");
    const btnYesterday = document.getElementById("puos-q-yesterday");
    const btnCustom = document.getElementById("puos-q-custom");

    const segDay = document.getElementById("puos-shift-day");
    const segNight = document.getElementById("puos-shift-night");

    function syncPeriodUI() {
      btnToday.classList.toggle("active", datePreset === "today");
      btnYesterday.classList.toggle("active", datePreset === "yesterday");
      btnCustom.classList.toggle("active", datePreset === "custom");

      segDay.classList.toggle("active", shiftMode === "day");
      segNight.classList.toggle("active", shiftMode === "night");

      syncPeriodInputsLock();
    }

    function saveOptions() {
      syncPeriodUI();
      try {
        localStorage.setItem(
          STORAGE_KEY_OPTS,
          JSON.stringify({
            datePreset,
            shiftMode,
            autoPrint: autoPrintEl.checked,
            saveFile: saveFileEl.checked,
            testMode: testModeEl.checked,
          })
        );
      } catch (_) {}
    }

    function applyShiftToBaseDate(baseIso, mode) {
      shiftMode = mode === "night" ? "night" : "day";
      if (shiftMode === "day") {
        startDateEl.value = baseIso;
        endDateEl.value = baseIso;
        startTimeEl.value = "07:00:00";
        endTimeEl.value = "19:00:00";
      } else {
        startDateEl.value = baseIso;
        endDateEl.value = addDaysToIso(baseIso, 1);
        startTimeEl.value = "19:00:00";
        endTimeEl.value = "07:00:00";
      }
      saveOptions();
    }

    // Восстановление настроек: по умолчанию «Сегодня» + сохранённая смена (поля заблокированы)
    datePreset = "today";
    shiftMode = "day";
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY_OPTS) || "{}");
      if (typeof saved.autoPrint === "boolean") autoPrintEl.checked = saved.autoPrint;
      if (typeof saved.saveFile === "boolean") saveFileEl.checked = saved.saveFile;
      if (typeof saved.testMode === "boolean") testModeEl.checked = saved.testMode;
      if (saved.shiftMode === "day" || saved.shiftMode === "night") {
        shiftMode = saved.shiftMode;
      }
    } catch (_) {}
    applyShiftToBaseDate(todayIso(0), shiftMode);

    // Быстрые кнопки дат: Сегодня / Вчера / Свой
    btnToday.addEventListener("click", () => {
      datePreset = "today";
      applyShiftToBaseDate(todayIso(0), shiftMode === "night" ? "night" : "day");
    });

    btnYesterday.addEventListener("click", () => {
      datePreset = "yesterday";
      applyShiftToBaseDate(todayIso(-1), shiftMode === "night" ? "night" : "day");
    });

    btnCustom.addEventListener("click", () => {
      datePreset = "custom";
      shiftMode = "";
      saveOptions();
    });

    // Переключатель смен: День 07–19 / Ночь 19–07 (всегда блокирует поля)
    segDay.addEventListener("click", () => {
      const baseIso =
        datePreset === "today"
          ? todayIso(0)
          : datePreset === "yesterday"
          ? todayIso(-1)
          : startDateEl.value || todayIso(0);
      if (datePreset === "custom") {
        if (baseIso === todayIso(0)) datePreset = "today";
        else if (baseIso === todayIso(-1)) datePreset = "yesterday";
      }
      applyShiftToBaseDate(baseIso, "day");
    });

    segNight.addEventListener("click", () => {
      const baseIso =
        datePreset === "today"
          ? todayIso(0)
          : datePreset === "yesterday"
          ? todayIso(-1)
          : startDateEl.value || todayIso(0);
      if (datePreset === "custom") {
        if (baseIso === todayIso(0)) datePreset = "today";
        else if (baseIso === todayIso(-1)) datePreset = "yesterday";
      }
      applyShiftToBaseDate(baseIso, "night");
    });

    // Ручное редактирование (доступно только при активной кнопке «Свой»)
    [startDateEl, endDateEl, startTimeEl, endTimeEl].forEach((inp) => {
      inp.addEventListener("change", saveOptions);
    });

    [autoPrintEl, saveFileEl, testModeEl].forEach((cb) => {
      cb.addEventListener("change", saveOptions);
    });

    // Загрузка github.json
    (async () => {
      try {
        if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL) {
          const resp = await fetch(chrome.runtime.getURL("github.json"));
          if (resp.ok) {
            const parsed = await resp.json();
            ghConfigCache = { ...ghConfigCache, ...parsed };
          }
        }
      } catch (_) {}
    })();

    // Открытие / закрытие панели и навигация
    document.getElementById("puos-auto-fab").addEventListener("click", () => setPanelOpen(true));
    document.getElementById("puos-footer-close-btn").addEventListener("click", () => setPanelOpen(false));
    document.getElementById("puos-ver-btn").addEventListener("click", () => {
      switchView(activeView === "settings" ? "main" : "settings");
    });
    document.getElementById("puos-btn-back-main").addEventListener("click", () => switchView("main"));

    // Журнал
    document.getElementById("puos-toggle-log-btn").addEventListener("click", () => {
      const logEl = document.getElementById("puos-log");
      if (!logEl) return;
      const isOpen = logEl.classList.toggle("open");
      const btn = document.getElementById("puos-toggle-log-btn");
      if (btn) btn.textContent = isOpen ? "Скрыть журнал" : "Показать журнал";
    });

    // Главная кнопка «Собрать и распечатать ЭД» / «■ Остановить»
    document.getElementById("puos-start-btn").addEventListener("click", () => {
      if (isRunning) {
        stopRequested = true;
        appendLog("Запрошена остановка...", "warn");
        return;
      }
      runCollectAndPrint();
    });

    // Кнопка «Только применить фильтр»
    document.getElementById("puos-filter-only-btn").addEventListener("click", () => {
      if (isRunning) return;
      runFilterOnly();
    });

    // Повторная печать / скачивание последнего собранного PDF
    document.getElementById("puos-btn-reprint").addEventListener("click", async () => {
      if (!lastMergedResult) return;
      try {
        await sendMergedPdfToPrintTab(lastMergedResult, true);
      } catch (err) {
        appendLog(`[ОШИБКА] Повторная печать: ${err.message || err}`, "err");
        openLogPanel();
      }
    });

    document.getElementById("puos-btn-redownload").addEventListener("click", () => {
      if (!lastMergedResult) return;
      downloadPdfBytes(lastMergedResult.bytes, lastMergedResult.filename);
    });

    // Обновления
    document.getElementById("puos-btn-check-update").addEventListener("click", () => {
      if (updateAvailable) {
        runOneClickUpdate();
      } else {
        checkForUpdates(false);
      }
    });
    document.getElementById("puos-btn-reload-ext").addEventListener("click", reloadExtensionAndPage);
    document.getElementById("puos-update-reload-btn").addEventListener("click", runOneClickUpdate);
    document.getElementById("puos-update-close-btn").addEventListener("click", () => {
      updateBannerDismissed = true;
      const banner = document.getElementById("puos-update-banner");
      if (banner) banner.classList.remove("visible");
    });

    // Автовыравнивание относительно шапки и чата ПУОС
    syncLayoutGeometry();
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(syncLayoutGeometry, 150);
    });
    let alignAttempts = 0;
    const alignTimer = setInterval(() => {
      syncLayoutGeometry();
      alignAttempts++;
      if (alignAttempts >= 12) clearInterval(alignTimer);
    }, 500);
  }

  // Слушаем клик по иконке расширения в панели браузера
  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "PUOS_TOGGLE_PANEL") {
        createPanelUI();
        const panel = document.getElementById("puos-auto-panel");
        const isOpen = Boolean(panel && panel.classList.contains("open"));
        setPanelOpen(!isOpen);
      }
    });
  }

  function boot() {
    if (!document.body) {
      setTimeout(boot, 200);
      return;
    }
    createPanelUI();
  }

  boot();
})();

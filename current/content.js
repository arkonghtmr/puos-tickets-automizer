(() => {
  if (window.__PUOS_AUTO_EXTENSION_LOADED__) return;
  window.__PUOS_AUTO_EXTENSION_LOADED__ = true;

  const STORAGE_KEY_OPTS = "puos_tickets_opts_v1";
  const STORAGE_KEY_LAYOUT = "puos_tickets_layout_v1";
  const TEST_MODE_MAX_DOCS = 3;
  const PDF_CAPTURE_TIMEOUT_MS = 22000;
  const CURRENT_VERSION =
    typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest
      ? chrome.runtime.getManifest().version
      : "1.0.0";

  let isRunning = false;
  let stopRequested = false;
  let activeView = "main"; // "main" | "settings"
  let layoutMode = "wizard"; // "wizard" | "classic"
  let wizardOpenStep = 1; // 1 | 2
  let datePreset = "today"; // "today" | "yesterday" | "custom"
  let shiftMode = "day"; // "day" | "night" | ""
  let updateCheckedOnce = false;
  let updateAvailable = false;
  let updateBannerDismissed = false;
  let latestRemoteVersion = "";
  let logLines = [];
  let lastMergedResult = null;
  let notifyAudioCtx = null;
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

  function findTopNavTab(matcher) {
    const isRe = matcher instanceof RegExp;
    const candidates = document.querySelectorAll(
      "a, button, [role='tab'], .ant-menu-item, .ant-tabs-tab, li, span, div"
    );
    const matches = [];
    for (const el of candidates) {
      if (isInExtensionUI(el)) continue;
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      const ok = isRe ? matcher.test(txt) : txt === matcher;
      if (!ok) continue;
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

  function findRegistryNavTab() {
    return findTopNavTab("Реестр ЭД");
  }

  function findReportsNavTab() {
    return findTopNavTab(/^Отч[её]ты$/i);
  }

  function hasReportsTableContent() {
    const ths = document.querySelectorAll("thead th");
    for (const th of ths) {
      if (isInExtensionUI(th)) continue;
      const txt = (th.textContent || "").replace(/\s+/g, " ").trim();
      if (/^(номер\s*\(id\)\s*отч[её]та|вид\s+отч[её]та|статус\s+отч[её]та)$/i.test(txt) && isVisible(th)) {
        return true;
      }
    }
    const textEls = document.querySelectorAll("div, span, p");
    for (const el of textEls) {
      if (isInExtensionUI(el) || el.childElementCount > 4) continue;
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (/Нашлось\s+\d+\s+отч[её]т/i.test(txt) && isVisible(el)) {
        return true;
      }
    }
    return false;
  }

  function findFormedReportsSubTab() {
    const els = document.querySelectorAll("a, button, li, div, span");
    const found = [];
    for (const el of els) {
      if (isInExtensionUI(el)) continue;
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (!/^Сформированные\s+отч[её]ты$/i.test(txt)) continue;
      if (!isVisible(el)) continue;
      found.push({ el, depth: getDomDepth(el) });
    }
    if (!found.length) return null;
    found.sort((a, b) => b.depth - a.depth);
    return found[0].el;
  }

  function isOnReportsPage() {
    const activeTabText = getActiveNavTabText();
    if (activeTabText && !/^Отч[её]ты$/i.test(activeTabText)) {
      return false;
    }
    return hasReportsTableContent() || Boolean(findFormedReportsSubTab());
  }

  async function ensureReportsPage() {
    await waitUntilNotLoading();
    if (!isOnReportsPage()) {
      const nav = findReportsNavTab();
      if (!nav) {
        throw new Error("Не найден пункт меню «Отчёты» в верхней навигации ПУОС.");
      }
      appendLog("Перехожу во вкладку «Отчёты»...", "info");
      nav.el.scrollIntoView({ block: "nearest", inline: "center" });
      nav.el.click();

      let loaded = await waitFor(isOnReportsPage, 3500, 150);
      if (!loaded && nav.container && nav.container !== nav.el) {
        nav.container.click();
        triggerMouseClick(nav.container);
        loaded = await waitFor(isOnReportsPage, 12000, 180);
      } else if (!loaded) {
        triggerMouseClick(nav.el);
        loaded = await waitFor(isOnReportsPage, 12000, 180);
      }
      if (!loaded) {
        throw new Error("Раздел «Отчёты» не открылся за 15 секунд.");
      }
      await waitUntilNotLoading();
      await sleep(250);
    }

    // Если открыт другой подраздел «Отчётов» (не «Сформированные отчёты») — переключаемся
    if (!hasReportsTableContent()) {
      const subTab = findFormedReportsSubTab();
      if (subTab) {
        subTab.click();
        triggerMouseClick(subTab);
        await waitFor(hasReportsTableContent, 10000, 150);
        await waitUntilNotLoading();
        await sleep(250);
      }
    }

    if (!hasReportsTableContent()) {
      throw new Error("Не удалось открыть таблицу «Сформированные отчёты».");
    }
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

  // ===========================================================================
  // Звуковой сигнал и браузерные уведомления об окончании работы
  // ===========================================================================

  function unlockNotificationAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!notifyAudioCtx) {
        notifyAudioCtx = new AC();
      }
      if (notifyAudioCtx.state === "suspended") {
        notifyAudioCtx.resume().catch(() => {});
      }
    } catch (_) {}
  }

  async function playCompletionChime(isError = false) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!notifyAudioCtx) {
        notifyAudioCtx = new AC();
      }
      if (notifyAudioCtx.state === "suspended") {
        await notifyAudioCtx.resume();
      }

      const ctx = notifyAudioCtx;
      const now = ctx.currentTime + 0.015;
      // Мягкий лёгкий двухнотный звон: C5 → G5 (успех) или мягкий спад A4 → F4 (ошибка)
      const notes = isError
        ? [
            { freq: 440.0, start: 0, dur: 0.22, gain: 0.1 },
            { freq: 349.23, start: 0.14, dur: 0.3, gain: 0.1 },
          ]
        : [
            { freq: 523.25, start: 0, dur: 0.34, gain: 0.12 },
            { freq: 783.99, start: 0.11, dur: 0.44, gain: 0.13 },
          ];

      for (const n of notes) {
        const osc = ctx.createOscillator();
        const overtone = ctx.createOscillator();
        const env = ctx.createGain();
        const overtoneGain = ctx.createGain();

        osc.type = "sine";
        osc.frequency.setValueAtTime(n.freq, now + n.start);

        overtone.type = "sine";
        overtone.frequency.setValueAtTime(n.freq * 2, now + n.start);
        overtoneGain.gain.setValueAtTime(0.14, now + n.start);

        env.gain.setValueAtTime(0.0001, now + n.start);
        env.gain.linearRampToValueAtTime(n.gain, now + n.start + 0.016);
        env.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);

        osc.connect(env);
        overtone.connect(overtoneGain);
        overtoneGain.connect(env);
        env.connect(ctx.destination);

        osc.start(now + n.start);
        overtone.start(now + n.start);
        osc.stop(now + n.start + n.dur + 0.02);
        overtone.stop(now + n.start + n.dur + 0.02);
      }
    } catch (_) {}
  }

  function isUserAwayFromTab() {
    return Boolean(document.hidden || !document.hasFocus());
  }

  function notifyTaskFinished({ title, message, isError = false, wasAway = false, preferResultTab = false }) {
    playCompletionChime(isError);

    if (!wasAway) return;
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      try {
        chrome.runtime.sendMessage(
          {
            type: "PUOS_SHOW_NOTIFICATION",
            title: title || "ПУОС — Автопечать ЭД",
            message: message || "Работа выполнена.",
            preferResultTab: Boolean(preferResultTab),
          },
          () => {
            void chrome.runtime.lastError;
          }
        );
      } catch (_) {}
    }
  }

  // ===========================================================================
  // Сценарий: «Сформировать и распечатать отчёт» (Реестр ЭД → Отчёты → Сводная)
  // ===========================================================================

  function parseRuDateTimeMs(raw) {
    const m = String(raw || "")
      .trim()
      .match(/(\d{2})\.(\d{2})\.(\d{4})[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return NaN;
    return new Date(
      parseInt(m[3], 10),
      parseInt(m[2], 10) - 1,
      parseInt(m[1], 10),
      parseInt(m[4], 10),
      parseInt(m[5], 10),
      parseInt(m[6] || "0", 10)
    ).getTime();
  }

  function findVisibleReportFieldsModal() {
    const modals = document.querySelectorAll(".ant-modal-content, [role='dialog']");
    for (const m of modals) {
      if (isInExtensionUI(m) || !isVisible(m)) continue;
      const txt = (m.textContent || "").replace(/\s+/g, " ");
      if (/выбор\s+полей\s+для\s+отч[её]та/i.test(txt)) {
        return m;
      }
      const btn = findButtonByText(m, /^Сформировать\s+отч[её]т$/i);
      if (btn) return m;
    }
    return null;
  }

  async function requestEdReportFromRegistry() {
    // Находим кнопку «Сформировать отчёт» на самой странице (не внутри модалки)
    const buttons = document.querySelectorAll("button, [role='button']");
    let triggerBtn = null;
    for (const b of buttons) {
      if (isInExtensionUI(b)) continue;
      if (b.closest(".ant-modal-content, .ant-modal, [role='dialog']")) continue;
      const txt = (b.textContent || "").replace(/\s+/g, " ").trim();
      if (/^Сформировать\s+отч[её]т$/i.test(txt) && isVisible(b) && !b.disabled) {
        triggerBtn = b;
        break;
      }
    }

    if (!triggerBtn) {
      throw new Error("Не найдена кнопка «Сформировать отчёт» на странице «Реестр ЭД».");
    }

    appendLog("Нажимаю «Сформировать отчёт»...", "info");
    triggerBtn.scrollIntoView({ block: "center" });
    triggerBtn.click();

    const modal = await waitFor(findVisibleReportFieldsModal, 7000, 140);
    if (!modal) {
      // На случай, если модалка не показалась и отчёт сразу ушёл в очередь
      appendLog("Окно выбора полей не появилось — перехожу проверять раздел «Отчёты»...", "warn");
      return Date.now();
    }

    await sleep(220);
    const confirmBtn = findButtonByText(modal, /^Сформировать\s+отч[её]т$/i);
    if (!confirmBtn) {
      throw new Error("В окне «Выбор полей для отчета» не найдена кнопка «Сформировать отчет».");
    }

    const requestedAtMs = Date.now();
    appendLog("Подтверждаю формирование отчёта (все выбранные поля сохранены)...", "info");
    confirmBtn.click();

    await waitFor(() => !findVisibleReportFieldsModal(), 12000, 160);
    await waitUntilNotLoading();
    await sleep(600);
    return requestedAtMs;
  }

  function getReportsTableColumnMap() {
    const ths = Array.from(document.querySelectorAll("thead th")).filter(
      (th) => !isInExtensionUI(th)
    );
    const map = { id: 0, type: 1, requestedAt: 2, readyAt: 3, status: 4, actions: 5 };
    ths.forEach((th, i) => {
      const t = (th.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (/номер.*отч[её]та/.test(t)) map.id = i;
      else if (/вид\s+отч[её]та/.test(t)) map.type = i;
      else if (/запрошен/.test(t)) map.requestedAt = i;
      else if (/готов/.test(t)) map.readyAt = i;
      else if (/статус/.test(t)) map.status = i;
      else if (/действия/.test(t)) map.actions = i;
    });
    return map;
  }

  function parseReportRows() {
    const cols = getReportsTableColumnMap();
    const rows = getVisibleTableRows();
    const result = [];

    for (const tr of rows) {
      const tds = Array.from(tr.querySelectorAll("td"));
      const getText = (idx) => (tds[idx] ? (tds[idx].textContent || "").replace(/\s+/g, " ").trim() : "");
      const reportId = getText(cols.id);
      const reportType = getText(cols.type);
      const requestedText = getText(cols.requestedAt);
      const status = getText(cols.status);
      const actionRoot = tds[cols.actions] || tr;

      // Ищем строго кнопку «Скачать» (и никогда не «Удалить»)
      const downloadBtn = Array.from(actionRoot.querySelectorAll("button, a, [role='button']")).find(
        (b) => {
          const txt = (b.textContent || "").replace(/\s+/g, " ").trim();
          return /^Скачать$/i.test(txt) && !/удалить/i.test(txt) && isVisible(b) && !b.disabled;
        }
      );

      result.push({
        row: tr,
        reportId,
        reportIdNum: parseInt(reportId, 10) || 0,
        reportType,
        requestedText,
        requestedMs: parseRuDateTimeMs(requestedText),
        status,
        downloadBtn: downloadBtn || null,
      });
    }
    return result;
  }

  async function waitForReadyEdReport(requestedAtMs) {
    const maxWaitMs = 90000;
    const startLoop = Date.now();
    let lockedReportId = null;
    let refreshClicks = 0;

    while (Date.now() - startLoop < maxWaitMs) {
      if (stopRequested) throw new Error("Остановлено пользователем");
      await waitUntilNotLoading();

      const allRows = parseReportRows();
      const edRows = allRows.filter((r) =>
        /отч[её]т\s+по\s+электронным\s+документам/i.test(r.reportType)
      );

      let target = null;
      if (lockedReportId) {
        target = edRows.find((r) => r.reportId === lockedReportId) || null;
      }

      if (!target && edRows.length > 0) {
        // 1. Сначала ищем отчёт, запрошенный в момент нашего запуска (допуск ±2 мин на расхождение часов ПК)
        const recent = edRows.filter(
          (r) =>
            !Number.isNaN(r.requestedMs) &&
            r.requestedMs >= requestedAtMs - 120000 &&
            r.requestedMs <= requestedAtMs + 600000
        );
        if (recent.length > 0) {
          recent.sort((a, b) => b.reportIdNum - a.reportIdNum || b.requestedMs - a.requestedMs);
          target = recent[0];
        } else {
          // 2. Если есть строка в процессе генерации — фиксируемся на ней
          const pending = edRows.find((r) => !/^Готов$/i.test(r.status) && !/ошибк|отмен/i.test(r.status));
          if (pending) {
            target = pending;
          } else if (refreshClicks >= 1 && Date.now() - startLoop >= 2500) {
            // 3. Резерв при сильном расхождении часов ПК и сервера: берём самую верхнюю (свежую) строку
            target = edRows[0];
            appendLog(
              `Внимание: время ПК отличается от сервера — выбран последний отчёт № ${target.reportId} (${target.requestedText}).`,
              "warn"
            );
          }
        }
      }

      if (target) {
        lockedReportId = target.reportId;
        if (/ошибк|отмен|error|fail/i.test(target.status)) {
          throw new Error(`Отчёт № ${target.reportId} завершился со статусом «${target.status}».`);
        }
        if (/^Готов$/i.test(target.status) && target.downloadBtn) {
          appendLog(
            `Отчёт № ${target.reportId} готов (${target.requestedText}). Скачиваю файл...`,
            "ok"
          );
          return target;
        }
        appendLog(
          `Отчёт № ${target.reportId}: статус «${target.status || "в обработке"}», жду готовности...`,
          "info"
        );
      } else {
        appendLog("Ожидаю появления нового отчёта в списке...", "info");
      }

      await sleep(1800);
      if (stopRequested) throw new Error("Остановлено пользователем");

      const refreshBtn = findButtonByText(document, /^Обновить данные$/i);
      if (refreshBtn && !refreshBtn.disabled) {
        refreshBtn.click();
        refreshClicks++;
        await sleep(350);
        await waitUntilNotLoading();
        await sleep(300);
      } else {
        refreshClicks++;
      }
    }

    throw new Error("Отчёт не перешёл в статус «Готов» за 90 секунд.");
  }

  function captureReportOnce(downloadBtn, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const token = `rep_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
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

      const finishOk = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(payload);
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

        if (data.type === "PUOS_REPORT_CAPTURED" && data.buffer) {
          const u8 =
            data.buffer instanceof ArrayBuffer
              ? new Uint8Array(data.buffer)
              : new Uint8Array(data.buffer.buffer || data.buffer);
          finishOk({
            bytes: u8,
            filename: data.filename || "",
            mimeType: data.mimeType || "",
          });
        } else if (data.type === "PUOS_REPORT_ERROR") {
          finishErr(new Error(data.error || "Ошибка перехвата файла отчёта"));
        }
      };

      window.addEventListener("message", onMessage);

      window.postMessage(
        { __puosCmd: true, type: "PUOS_CAPTURE_START", kind: "report", token },
        window.location.origin
      );

      stopPoll = setInterval(() => {
        if (stopRequested) {
          finishErr(new Error("Остановлено пользователем"));
        }
      }, 150);

      timer = setTimeout(() => {
        finishErr(new Error("Таймаут скачивания отчёта (25 сек.)"));
      }, timeoutMs);

      setTimeout(() => {
        if (settled) return;
        try {
          downloadBtn.scrollIntoView({ block: "center" });
          downloadBtn.click();
        } catch (err) {
          finishErr(err);
        }
      }, 45);
    });
  }

  async function downloadReportFromRow(target) {
    const btn = target.downloadBtn;
    // Если кнопка сама является <a href="/api/..."> — забираем файл напрямую по fetch
    const anchor = btn.tagName === "A" ? btn : btn.closest("a");
    const rawHref = anchor ? (anchor.getAttribute("href") || "").trim() : "";
    if (rawHref && rawHref !== "#" && !rawHref.startsWith("javascript:")) {
      try {
        const absUrl = new URL(rawHref, window.location.origin).href;
        const resp = await fetch(absUrl, { credentials: "include" });
        if (resp.ok) {
          const buf = await resp.arrayBuffer();
          const u8 = new Uint8Array(buf);
          if (u8.byteLength > 32) {
            return {
              bytes: u8,
              filename: (anchor.getAttribute("download") || "").trim(),
              mimeType: resp.headers.get("content-type") || "",
            };
          }
        }
      } catch (_) {}
    }

    // Стандартный путь: клик по «Скачать» с перехватом Blob / fetch / a.click через page_hook.js
    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (stopRequested) throw new Error("Остановлено пользователем");
      try {
        const res = await captureReportOnce(btn, 25000);
        if (!res || !res.bytes || res.bytes.byteLength < 32) {
          throw new Error("Получен пустой файл отчёта.");
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (stopRequested) throw err;
        if (attempt === 1) {
          appendLog(`[ПОВТОР] Скачивание отчёта: ${err.message} — пробую ещё раз...`, "warn");
          await sleep(800);
        }
      }
    }
    throw lastErr || new Error("Не удалось скачать файл отчёта.");
  }

  function sendReportToPreviewTab(bytes, meta, autoPrint) {
    return new Promise((resolve, reject) => {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.connect) {
        reject(new Error("Нет связи с background.js расширения."));
        return;
      }

      const port = chrome.runtime.connect({ name: "PUOS_REPORT_UPLOAD" });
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
          reject(new Error((resp && resp.error) || "Не удалось открыть страницу отчёта."));
        }
      });

      port.onDisconnect.addListener(() => {
        if (!done) {
          done = true;
          const errMsg =
            chrome.runtime.lastError ? chrome.runtime.lastError.message : "Канал передачи отчёта закрыт";
          reject(new Error(errMsg));
        }
      });

      port.postMessage({ type: "INIT", meta });

      const CHUNK_SIZE = 1500 * 1024;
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

  async function runCreateAndPrintReport() {
    if (isRunning) return;
    unlockNotificationAudio();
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
    updateProgressUI(0, 4, 0, 0, 0);
    setControlsRunningState(true);

    try {
      appendLog(`Старт формирования отчёта: ${opts.periodLabel}`, "info");

      // Шаг 1: Переходим в «Реестр ЭД» и выставляем период
      const filterRes = await applyPeriodFilter(
        opts.startDate,
        opts.startTime,
        opts.endDate,
        opts.endTime
      );
      if (filterRes.total === 0 || filterRes.visibleRows === 0) {
        appendLog("За выбранный период электронных документов не найдено — отчёт пуст.", "warn");
        updateProgressUI(0, 0, 0, 1, 0);
        return;
      }
      updateProgressUI(1, 4, 1, 0, 0);

      // Шаг 2: Нажимаем «Сформировать отчёт» и подтверждаем окно выбора полей
      const requestedAtMs = await requestEdReportFromRegistry();
      updateProgressUI(2, 4, 2, 0, 0);

      // Шаг 3: Открываем «Отчёты» и ждём готовности сформированного отчёта
      await ensureReportsPage();
      const readyReport = await waitForReadyEdReport(requestedAtMs);
      updateProgressUI(3, 4, 3, 0, 0);

      // Шаг 4: Скачиваем .xlsx и открываем оформленный сводный отчёт на печать
      const fileRes = await downloadReportFromRow(readyReport);
      appendLog(
        `Файл отчёта загружен (${formatSize(fileRes.bytes.byteLength)}). Формирую сводную таблицу...`,
        "ok"
      );
      updateProgressUI(4, 4, 4, 0, 0);

      const fallbackName = `ПУОС_Отчет_${opts.startDate}_${opts.startTime.slice(0, 5).replace(":", "-")}_${opts.endDate}_${opts.endTime.slice(0, 5).replace(":", "-")}.xlsx`;
      const shouldAutoPrint = opts.autoPrint && !opts.testMode;
      const wasAway = isUserAwayFromTab();

      await sendReportToPreviewTab(
        fileRes.bytes,
        {
          filename: fileRes.filename || fallbackName,
          mimeType: fileRes.mimeType || "",
          periodLabel: opts.periodLabel,
          reportId: readyReport.reportId,
        },
        shouldAutoPrint
      );

      appendLog(
        shouldAutoPrint
          ? "Открыт сводный отчёт и окно печати!"
          : "Открыт предпросмотр сводного отчёта (без автопечати).",
        "ok"
      );

      notifyTaskFinished({
        title: "ПУОС — Сводный отчёт готов",
        message: `Отчёт № ${readyReport.reportId} (${opts.periodLabel}) сформирован и готов к печати.`,
        wasAway,
        preferResultTab: true,
      });
    } catch (err) {
      const msg = err.message || String(err);
      appendLog(`[ОШИБКА] ${msg}`, "err");
      updateProgressUI(0, 0, 0, 0, 1);
      if (!stopRequested) {
        notifyTaskFinished({
          title: "ПУОС — Ошибка формирования отчёта",
          message: msg,
          isError: true,
          wasAway: isUserAwayFromTab(),
        });
      }
    } finally {
      isRunning = false;
      stopRequested = false;
      setControlsRunningState(false);
    }
  }

  async function runFilterOnly() {
    if (isRunning) return;
    unlockNotificationAudio();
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
      const summaryText =
        `В «Реестре ЭД» выставлен период ${opts.periodLabel}.` +
        (res.total !== null ? ` Найдено ЭД: ${res.total}.` : "");
      appendLog(`Готово! ${summaryText}`, "ok");
      notifyTaskFinished({
        title: "ПУОС — Фильтр применён",
        message: summaryText,
        wasAway: isUserAwayFromTab(),
      });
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
    unlockNotificationAudio();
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
        const wasAway = isUserAwayFromTab();
        appendLog(
          shouldAutoPrint
            ? "Открываю объединённый PDF и окно печати..."
            : "Открываю предпросмотр объединённого PDF...",
          "info"
        );
        await sendMergedPdfToPrintTab(lastMergedResult, shouldAutoPrint);
        notifyTaskFinished({
          title: "ПУОС — Талоны ЭД готовы к печати",
          message: `Собрано ${merged.docCount} ЭД (${merged.pageCount} стр.) за период ${opts.periodLabel}.`,
          wasAway,
          preferResultTab: true,
        });
      }
    } catch (err) {
      const msg = err.message || String(err);
      appendLog(`[ОШИБКА] ${msg}`, "err");
      if (!stopRequested) {
        notifyTaskFinished({
          title: "ПУОС — Ошибка сбора ЭД",
          message: msg,
          isError: true,
          wasAway: isUserAwayFromTab(),
        });
      }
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

  const ICON_LAYOUT_WIZARD_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><circle cx="4" cy="6" r="1"></circle><circle cx="4" cy="12" r="1"></circle><circle cx="4" cy="18" r="1"></circle></svg>';
  const ICON_LAYOUT_CLASSIC_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="7" rx="1"></rect><rect x="3" y="14" width="18" height="7" rx="1"></rect></svg>';

  function getSavedLayout() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_LAYOUT);
      if (saved === "classic" || saved === "wizard") return saved;
    } catch (_) {}
    return "wizard";
  }

  function openWizardStep(step) {
    wizardOpenStep = Number(step) === 2 ? 2 : 1;
    document.querySelectorAll("#puos-sec-wizard .puos-acc-item").forEach((item) => {
      const s = Number(item.getAttribute("data-acc"));
      item.classList.toggle("open", s === wizardOpenStep);
      const badge = item.querySelector(".puos-step-num");
      if (badge) {
        badge.classList.toggle("active", s === wizardOpenStep);
      }
    });
  }

  function syncLayoutAndFooterVisibility() {
    const isMain = activeView === "main";
    const isWiz = layoutMode === "wizard";

    const secMain = document.getElementById("puos-sec-main");
    const secSettings = document.getElementById("puos-sec-settings");
    const secWizard = document.getElementById("puos-sec-wizard");
    const wizardPinned = document.getElementById("puos-wizard-pinned");
    const guideEl = document.getElementById("puos-guide-classic");
    const verBtn = document.getElementById("puos-ver-btn");

    const footerRowStart = document.getElementById("puos-footer-row-start");
    const footerRowReport = document.getElementById("puos-footer-row-report");
    const filterOnlyBtn = document.getElementById("puos-filter-only-btn");
    const backMainBtn = document.getElementById("puos-btn-back-main");
    const wizStopBtn = document.getElementById("puos-wiz-stop-btn");
    const countersRow = document.getElementById("puos-counters-row");

    if (secMain) secMain.classList.toggle("puos-p-section-hidden", !isMain);
    if (secSettings) secSettings.classList.toggle("puos-p-section-hidden", isMain);
    if (verBtn) verBtn.classList.toggle("active", !isMain);

    if (wizardPinned) wizardPinned.classList.toggle("visible", isMain && isWiz);
    if (secWizard) secWizard.classList.toggle("puos-p-section-hidden", !isWiz);
    if (guideEl) guideEl.classList.toggle("puos-p-section-hidden", isWiz);

    // Футер: классический вид vs пошаговый мастер vs настройки
    if (footerRowStart) footerRowStart.classList.toggle("hidden", !isMain || isWiz);
    if (footerRowReport) footerRowReport.classList.toggle("hidden", !isMain || isWiz);
    if (filterOnlyBtn) filterOnlyBtn.style.display = isMain && !isWiz ? "" : "none";
    if (backMainBtn) backMainBtn.style.display = !isMain ? "" : "none";
    if (wizStopBtn) wizStopBtn.style.display = isMain && isWiz && isRunning ? "" : "none";
    if (countersRow && isWiz) {
      countersRow.style.display = isMain && !isRunning ? "" : "none";
    } else if (countersRow) {
      countersRow.style.display = "";
    }
  }

  function applyLayout(nextMode) {
    layoutMode = nextMode === "classic" ? "classic" : "wizard";
    try {
      localStorage.setItem(STORAGE_KEY_LAYOUT, layoutMode);
    } catch (_) {}

    const panel = document.getElementById("puos-auto-panel");
    const layoutBtn = document.getElementById("puos-layout-btn");
    const secMain = document.getElementById("puos-sec-main");
    const wizardPinned = document.getElementById("puos-wizard-pinned");
    const periodCard = document.getElementById("puos-period-card");
    const checksBlock = document.getElementById("puos-checks-block");
    const readyCard = document.getElementById("puos-ready-card");
    const wizStep1Options = document.getElementById("puos-wiz-step1-options");
    const progressWrap = document.getElementById("puos-progress-wrap");
    const countersRow = document.getElementById("puos-counters-row");
    const logEl = document.getElementById("puos-log");
    const footerRowBottom = document.getElementById("puos-footer-row-bottom");
    const footerCloseBtn = document.getElementById("puos-footer-close-btn");

    if (panel) panel.classList.toggle("puos-layout-wizard", layoutMode === "wizard");
    if (layoutBtn) {
      layoutBtn.innerHTML =
        layoutMode === "wizard" ? ICON_LAYOUT_CLASSIC_SVG : ICON_LAYOUT_WIZARD_SVG;
      layoutBtn.title =
        layoutMode === "wizard"
          ? "Переключить на классический вид"
          : "Переключить на пошаговый вид";
      layoutBtn.classList.toggle("active", layoutMode === "wizard");
    }

    if (layoutMode === "wizard") {
      if (wizardPinned && periodCard) wizardPinned.appendChild(periodCard);
      if (wizStep1Options && checksBlock) wizStep1Options.appendChild(checksBlock);
      if (wizStep1Options && readyCard) wizStep1Options.appendChild(readyCard);
      if (footerRowBottom && countersRow && footerCloseBtn) {
        footerRowBottom.insertBefore(countersRow, footerCloseBtn);
      }
      openWizardStep(wizardOpenStep);
    } else {
      if (secMain && periodCard) secMain.insertBefore(periodCard, secMain.firstChild);
      if (secMain && checksBlock && periodCard) {
        periodCard.insertAdjacentElement("afterend", checksBlock);
      }
      if (secMain && readyCard && checksBlock) {
        checksBlock.insertAdjacentElement("afterend", readyCard);
      }
      if (progressWrap && countersRow && logEl) {
        progressWrap.insertBefore(countersRow, logEl);
      }
    }

    syncLayoutAndFooterVisibility();
  }

  function switchView(view) {
    activeView = view;
    syncLayoutAndFooterVisibility();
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
    const reportBtn = document.getElementById("puos-report-btn");
    const filterOnlyBtn = document.getElementById("puos-filter-only-btn");
    const wizCollectBtn = document.getElementById("puos-wiz-btn-collect");
    const wizFilterBtn = document.getElementById("puos-wiz-btn-filter");
    const wizReportBtn = document.getElementById("puos-wiz-btn-report");

    const inputs = document.querySelectorAll(
      "#puos-auto-panel input, #puos-auto-panel button.puos-quick-btn, #puos-auto-panel button.puos-p-seg-btn"
    );

    inputs.forEach((el) => {
      el.disabled = running;
    });
    if (!running) {
      syncPeriodInputsLock();
    }
    if (reportBtn) reportBtn.disabled = running;
    if (filterOnlyBtn) filterOnlyBtn.disabled = running;
    if (wizCollectBtn) wizCollectBtn.disabled = running;
    if (wizFilterBtn) wizFilterBtn.disabled = running;
    if (wizReportBtn) wizReportBtn.disabled = running;

    if (startBtn) {
      if (running) {
        startBtn.textContent = "■ Остановить";
        startBtn.className = "puos-p-btn puos-p-btn-red";
      } else {
        startBtn.textContent = "Собрать и распечатать ЭД";
        startBtn.className = "puos-p-btn puos-p-btn-blue";
      }
    }
    syncLayoutAndFooterVisibility();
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

  function dismissUpdateBannerForSession() {
    updateBannerDismissed = true;
    const banner = document.getElementById("puos-update-banner");
    if (banner) banner.classList.remove("visible");
    if (
      latestRemoteVersion &&
      typeof chrome !== "undefined" &&
      chrome.runtime &&
      chrome.runtime.sendMessage
    ) {
      try {
        chrome.runtime.sendMessage(
          { type: "PUOS_DISMISS_UPDATE_BANNER", version: latestRemoteVersion },
          () => {
            void chrome.runtime.lastError;
          }
        );
      } catch (_) {}
    }
  }

  function renderChangelogBox(hasUpdate, changelog) {
    const box = document.getElementById("puos-changelog-box");
    const titleEl = document.getElementById("puos-changelog-title");
    const listEl = document.getElementById("puos-changelog-list");
    if (!box || !titleEl || !listEl) return;

    const items = changelog && Array.isArray(changelog.items) ? changelog.items : [];
    const title = changelog && changelog.title ? String(changelog.title).trim() : "";

    if (!hasUpdate || (!title && items.length === 0)) {
      box.classList.remove("visible");
      listEl.innerHTML = "";
      return;
    }

    titleEl.textContent = title ? `Что нового — ${title}:` : "Что нового:";
    listEl.innerHTML = "";
    items.forEach((txt) => {
      const li = document.createElement("li");
      li.textContent = txt;
      listEl.appendChild(li);
    });
    box.classList.add("visible");
  }

  function setUpdateIndicators(hasUpdate, remoteVersion, changelog = null, dismissedInSession = false) {
    updateAvailable = Boolean(hasUpdate);
    latestRemoteVersion = hasUpdate ? String(remoteVersion || "") : "";
    if (dismissedInSession) {
      updateBannerDismissed = true;
    }

    const banner = document.getElementById("puos-update-banner");
    const txt = document.getElementById("puos-update-text");
    const fabDot = document.getElementById("puos-fab-dot");
    const verDot = document.getElementById("puos-ver-dot");
    const settingsBtn = document.getElementById("puos-btn-check-update");
    const remoteVerEl = document.getElementById("puos-upd-remote-ver");

    if (banner && txt) {
      if (hasUpdate) {
        txt.textContent = `Доступно обновление v${remoteVersion}`;
        if (!updateBannerDismissed) {
          banner.classList.add("visible");
        } else {
          banner.classList.remove("visible");
        }
      } else {
        banner.classList.remove("visible");
      }
    }
    if (remoteVerEl) {
      if (hasUpdate && remoteVersion) {
        remoteVerEl.textContent = `v${remoteVersion}`;
        remoteVerEl.style.display = "";
      } else {
        remoteVerEl.textContent = "";
        remoteVerEl.style.display = "none";
      }
    }
    renderChangelogBox(hasUpdate, changelog);

    if (settingsBtn) {
      if (hasUpdate) {
        settingsBtn.textContent = "Обновить";
        settingsBtn.className = "puos-p-btn puos-p-btn-blue";
      } else {
        settingsBtn.textContent = "Проверить обновления";
        settingsBtn.className = "puos-p-btn puos-p-btn-navy";
      }
    }
    if (fabDot) fabDot.classList.toggle("visible", hasUpdate);
    if (verDot) verDot.classList.toggle("visible", hasUpdate);
  }

  function runOneClickUpdate() {
    const settingsBtn = document.getElementById("puos-btn-check-update");
    const updStatus = document.getElementById("puos-upd-status");

    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      return;
    }

    const setBusy = (busy) => {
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
          setUpdateIndicators(
            true,
            resp.remoteVersion,
            resp.changelog || null,
            Boolean(resp.bannerDismissed)
          );
          if (updStatus) updStatus.textContent = "Доступно обновление.";
        } else {
          setUpdateIndicators(false, "", null, false);
          if (updStatus) updStatus.textContent = "У вас установлена актуальная версия.";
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
          <button class="puos-p-icon-btn active" id="puos-layout-btn" type="button" title="Переключить на классический вид" aria-label="Сменить оформление">
            ${ICON_LAYOUT_CLASSIC_SVG}
          </button>
          <button class="puos-p-ver-btn" id="puos-ver-btn" type="button" title="Обновление расширения">
            <span>v${CURRENT_VERSION}</span>
            <span class="puos-ver-dot" id="puos-ver-dot"></span>
          </button>
        </div>
      </div>

      <div class="puos-p-update-banner" id="puos-update-banner">
        <span id="puos-update-text" style="font-weight:700;"></span>
        <div class="puos-p-update-actions">
          <button class="puos-p-btn puos-p-btn-blue" id="puos-update-details-btn" type="button" style="padding:4px 10px; font-size:12px;">
            Подробнее
          </button>
          <button class="puos-p-update-close" id="puos-update-close-btn" type="button" title="Скрыть уведомление" aria-label="Скрыть уведомление">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      </div>

      <!-- Закреплённый верхний блок периода (для пошагового вида) -->
      <div class="puos-wizard-pinned" id="puos-wizard-pinned"></div>

      <div class="puos-p-body">
        <!-- Основной экран -->
        <div id="puos-sec-main" style="display:flex; flex-direction:column; gap:10px;">
          <div class="puos-p-card" id="puos-period-card">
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

          <!-- Пошаговый мастер (Аккордеон, без галочек на этапах) -->
          <div id="puos-sec-wizard" class="puos-sec-wizard">
            <div class="puos-acc-item open" data-acc="1">
              <div class="puos-acc-head" data-acc-toggle="1">
                <div class="puos-acc-head-left">
                  <span class="puos-step-num active">1</span>
                  <span class="puos-acc-title">Фильтрация и печать талонов ЭД</span>
                </div>
                <span class="puos-acc-chev">▾</span>
              </div>
              <div class="puos-acc-body">
                <div class="puos-wiz-muted">Откроет «Реестр ЭД», выставит выбранный период, соберёт все PDF без лишних вкладок и склеит в один файл на печать.</div>
                <div id="puos-wiz-step1-options" style="display:flex; flex-direction:column; gap:8px;"></div>
                <button class="puos-p-btn puos-p-btn-blue" id="puos-wiz-btn-collect" type="button" style="width:100%;">
                  Собрать и распечатать ЭД
                </button>
                <button class="puos-p-btn puos-p-btn-soft" id="puos-wiz-btn-filter" type="button" style="width:100%; padding:7px 10px; font-size:12px;">
                  Только применить фильтр
                </button>
              </div>
            </div>

            <div class="puos-acc-item" data-acc="2">
              <div class="puos-acc-head" data-acc-toggle="2">
                <div class="puos-acc-head-left">
                  <span class="puos-step-num">2</span>
                  <span class="puos-acc-title">Сводный отчёт за смену</span>
                </div>
                <span class="puos-acc-chev">▾</span>
              </div>
              <div class="puos-acc-body">
                <div class="puos-wiz-muted">Закажет отчёт в «Реестре ЭД», дождётся готовности в «Отчётах», скачает .xlsx, оформит сводную таблицу и откроет печать.</div>
                <button class="puos-p-btn puos-p-btn-navy" id="puos-wiz-btn-report" type="button" style="width:100%;">
                  Сформировать и распечатать отчёт
                </button>
              </div>
            </div>
          </div>

          <!-- Опции -->
          <div class="puos-p-checks" id="puos-checks-block">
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

          <!-- Памятка (для классического вида) -->
          <details class="puos-p-guide" id="puos-guide-classic">
            <summary>Как работает расширение</summary>
            <ol class="puos-p-guide-steps">
              <li>Выберите дату (<b>Сегодня</b>, <b>Вчера</b> или <b>Свой</b>) и смену (<b>День 07–19</b> или <b>Ночь 19–07</b>).</li>
              <li><b>«Собрать и распечатать ЭД»</b> — откроет «Реестр ЭД», выставит фильтр, соберёт все PDF и склеит их в <b>один PDF</b> на печать.</li>
              <li><b>«Сформировать и распечатать отчёт»</b> — закажет отчёт по периоду, скачает его из «Отчётов», соберёт <b>сводную таблицу</b> и откроет на печать.</li>
            </ol>
          </details>

          <!-- Прогресс и сворачиваемый журнал -->
          <div class="puos-p-progress-wrap" id="puos-progress-wrap">
            <div id="puos-prog-box" style="display:none;">
              <div class="puos-p-row" style="justify-content:space-between; font-size:11.5px; margin-bottom:4px;">
                <span id="puos-prog-label" style="font-weight:600; color:#263240;">0 / 0</span>
                <span id="puos-prog-pct" style="font-weight:700; color:#0958d9;">0%</span>
              </div>
              <div class="puos-p-prog-track"><div class="puos-p-prog-fill" id="puos-prog-fill"></div></div>
            </div>

            <div class="puos-p-counters" id="puos-counters-row">
              <div class="puos-p-pills">
                <span class="puos-pill puos-pill-ok" id="puos-cnt-ok" title="Собрано">✓ 0</span>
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
          <div class="puos-p-info-card" style="display:flex; flex-direction:column; gap:10px;">
            <div class="puos-p-row" style="justify-content:space-between;">
              <span class="puos-p-label" style="font-size:13px;">Обновление</span>
              <span id="puos-upd-remote-ver" style="font-size:12.5px; font-weight:700; color:#0958d9; display:none;"></span>
            </div>
            <div id="puos-upd-status" style="font-size:12.5px; color:#4b5563;">Нажмите «Проверить обновления».</div>
            <div class="puos-changelog-box" id="puos-changelog-box">
              <div class="puos-changelog-title" id="puos-changelog-title"></div>
              <ul class="puos-changelog-list" id="puos-changelog-list"></ul>
            </div>
            <div class="puos-p-row" style="gap:8px;">
              <button class="puos-p-btn puos-p-btn-navy" id="puos-btn-check-update" type="button" style="flex:1; padding:8px 10px; font-size:12.5px;">
                Проверить обновления
              </button>
              <button class="puos-p-btn puos-p-btn-gray" id="puos-btn-reload-ext" type="button" style="padding:8px 12px; font-size:12.5px;" title="Перезапустить расширение">
                Перезапуск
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
        <div class="puos-p-footer-row" id="puos-footer-row-report">
          <button class="puos-p-btn puos-p-btn-navy" id="puos-report-btn" type="button" style="flex:1; padding:7px 10px; font-size:12.5px;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
              <polyline points="14 2 14 8 20 8"></polyline>
              <line x1="8" y1="13" x2="16" y2="13"></line>
              <line x1="8" y1="17" x2="16" y2="17"></line>
            </svg>
            <span>Сформировать и распечатать отчёт</span>
          </button>
        </div>
        <div class="puos-p-footer-row" id="puos-footer-row-bottom">
          <button class="puos-p-btn puos-p-btn-red" id="puos-wiz-stop-btn" type="button" style="flex:1; padding:7px 8px; font-size:12.5px; display:none;">
            ■ Остановить
          </button>
          <button class="puos-p-btn puos-p-btn-soft" id="puos-filter-only-btn" type="button" style="flex:1; padding:7px 8px; font-size:12px;">
            Только применить фильтр
          </button>
          <button class="puos-p-btn puos-p-btn-gray" id="puos-btn-back-main" type="button" style="flex:1; padding:7px 8px; font-size:12.5px; display:none;">
            ← Вернуться к работе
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
      if (updateAvailable) {
        dismissUpdateBannerForSession();
      }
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

    // Кнопка «Сформировать и распечатать отчёт»
    document.getElementById("puos-report-btn").addEventListener("click", () => {
      if (isRunning) return;
      runCreateAndPrintReport();
    });

    // Кнопка «Только применить фильтр» (классический вид)
    document.getElementById("puos-filter-only-btn").addEventListener("click", () => {
      if (isRunning) return;
      runFilterOnly();
    });

    // Кнопки пошагового мастера (Аккордеон) и переключатель вида
    document.querySelectorAll("#puos-sec-wizard [data-acc-toggle]").forEach((head) => {
      head.addEventListener("click", () => {
        openWizardStep(head.getAttribute("data-acc-toggle"));
      });
    });
    document.getElementById("puos-wiz-btn-collect").addEventListener("click", () => {
      if (isRunning) return;
      runCollectAndPrint();
    });
    document.getElementById("puos-wiz-btn-filter").addEventListener("click", () => {
      if (isRunning) return;
      runFilterOnly();
    });
    document.getElementById("puos-wiz-btn-report").addEventListener("click", () => {
      if (isRunning) return;
      runCreateAndPrintReport();
    });
    document.getElementById("puos-wiz-stop-btn").addEventListener("click", () => {
      if (!isRunning) return;
      stopRequested = true;
      appendLog("Запрошена остановка...", "warn");
    });

    applyLayout(getSavedLayout());
    document.getElementById("puos-layout-btn").addEventListener("click", () => {
      if (isRunning) return;
      applyLayout(layoutMode === "wizard" ? "classic" : "wizard");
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
    document.getElementById("puos-update-details-btn").addEventListener("click", () => {
      dismissUpdateBannerForSession();
      switchView("settings");
    });
    document.getElementById("puos-update-close-btn").addEventListener("click", () => {
      dismissUpdateBannerForSession();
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

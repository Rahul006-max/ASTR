(() => {
  if (!/(^|\.)pesuacademy\.com$/i.test(window.location.hostname)) {
    return;
  }

  const MSG_SOURCE = "PESU_PDF_GRABBER";
  const URL_PATTERN = /(\.pdf\b|blob:|download|getSlide|viewer)/i;
  const IGNORED_LABEL_PATTERN =
    /^(slides?|notes?|av\s*summary|live\s*videos?|forums?|assignments?|qb|qa|faqs?|mcqs?|references?|pesu(\s*academy)?|home|dashboard|pdf|viewer|download|loading\.{0,3})$/i;
  const TOAST_ID = "pesu-pdf-toast";
  const BATCH_DRAWER_ID = "pesu-batch-drawer";
  const ALLOWED_PDF_CATEGORIES = [
    "slides",
    "notes",
    "assignments",
    "qb",
    "qa"
  ];
  const EXCLUDED_COLUMNS = new Set([
    "mcqs",
    "mcq",
    "av summary",
    "live videos",
    "live video",
    "forums",
    "forum",
    "faqs",
    "faq",
    "references",
    "reference",
    "class",
    "topic",
    "unit",
    "session",
    "sl. no",
    "sl no"
  ]);
  const EXCLUDED_TAB_PATTERN =
    /^(mcqs?|av\s*summary|live\s*videos?|forums?|faqs?|references?)$/i;
  const IS_TOP = window === window.top;

  let lastDetectedUrl = null;
  let activePdfUrl = null;
  let activeSourceFrame = null;
  let activeIframeElement = null;
  let hideTimer = null;
  let isBatchResolving = false;
  let batchCancelled = false;
  let batchAbortController = null;
  let batchScanTimer = null;
  let lastBatchSignature = "";

  const batchState = {
    items: [],
    categories: [],
    activeCategories: new Set(),
    selectedIds: new Set(),
    itemStatuses: new Map(),
    expanded: false,
    downloading: false,
    progressPct: 0,
    progressLabel: ""
  };

  /**
   * Resolve a potentially relative URL against a base URL.
   */
  function resolveUrl(rawUrl, baseUrl = window.location.href) {
    if (!rawUrl) return "";
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed === "about:blank") return "";
    try {
      return new URL(trimmed, baseUrl).href;
    } catch {
      return trimmed;
    }
  }

  /**
   * Unwrap PDF.js / ViewerJS wrapper URLs (e.g., viewer.html?file=...) to get the underlying PDF URL.
   */
  function unwrapViewerUrl(resolvedUrl) {
    if (!resolvedUrl) return "";
    try {
      const parsed = new URL(resolvedUrl);
      const fileParam = parsed.searchParams.get("file");
      if (fileParam) {
        return new URL(fileParam, resolvedUrl).href;
      }
    } catch {
      // Ignore malformed URLs and return as-is.
    }
    return resolvedUrl;
  }

  /**
   * Check whether an element is an embedded PDF/slide container and return its resolved URL.
   */
  function extractMatchingUrl(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return null;
    const tag = el.tagName;
    if (tag !== "IFRAME" && tag !== "EMBED" && tag !== "OBJECT") return null;

    // Inspect inside same-origin iframes first for nested <embed type="application/pdf"> or <object>.
    if (tag === "IFRAME") {
      try {
        const innerDoc = el.contentDocument;
        if (innerDoc) {
          const nestedPdf = innerDoc.querySelector(
            'embed[type="application/pdf"], embed[src], object[type="application/pdf"], object[data]'
          );
          if (nestedPdf) {
            const nestedRaw =
              nestedPdf.tagName === "OBJECT"
                ? nestedPdf.getAttribute("data") || nestedPdf.getAttribute("src")
                : nestedPdf.getAttribute("src") || nestedPdf.getAttribute("data");
            if (nestedRaw) {
              return unwrapViewerUrl(resolveUrl(nestedRaw, innerDoc.location.href));
            }
          }
        }
      } catch {
        // Cross-origin iframe; fall through to checking the iframe's own src.
      }
    }

    const typeAttr = (el.getAttribute("type") || "").toLowerCase();
    const raw =
      tag === "OBJECT"
        ? el.getAttribute("data") || el.getAttribute("src")
        : el.getAttribute("src") || el.getAttribute("data");

    if (!raw) return null;
    if (typeAttr !== "application/pdf" && !URL_PATTERN.test(raw)) return null;

    return unwrapViewerUrl(resolveUrl(raw));
  }

  /**
   * Scan a root node (or the whole document) for matching PDF/slide elements.
   * Returns { url, element } or null.
   */
  function scanForPdfElement(root = document) {
    if (!root || typeof root.querySelectorAll !== "function") return null;

    if (root.nodeType === Node.ELEMENT_NODE) {
      const direct = extractMatchingUrl(root);
      if (direct) return { url: direct, element: root };
    }

    const candidates = root.querySelectorAll(
      'iframe, embed[type="application/pdf"], embed, object'
    );
    for (const el of candidates) {
      const matched = extractMatchingUrl(el);
      if (matched) return { url: matched, element: el };
    }
    return null;
  }

  /**
   * Attach a one-time load listener to same-origin iframes so dynamically loaded nested PDFs are caught.
   */
  function watchIframeLoads(root = document) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    const iframes =
      root.nodeType === Node.ELEMENT_NODE && root.tagName === "IFRAME"
        ? [root]
        : root.querySelectorAll("iframe");

    for (const iframe of iframes) {
      if (iframe.dataset.pesuPdfWatched) continue;
      iframe.dataset.pesuPdfWatched = "1";
      iframe.addEventListener("load", () => {
        const matched = extractMatchingUrl(iframe);
        if (matched) {
          handleDetectedUrl(matched, iframe);
        }
      });
    }
  }

  /**
   * Normalize and validate a candidate label, rejecting generic PESU UI tab/section names.
   */
  function normalizeValidLabel(rawText) {
    if (!rawText) return "";
    const text = rawText.replace(/\s+/g, " ").trim();
    if (!text || text.length < 2 || text.length > 140) return "";
    if (!/[a-zA-Z0-9]/.test(text)) return "";
    if (IGNORED_LABEL_PATTERN.test(text)) return "";
    return text;
  }

  /**
   * Extract direct text of an element (preferring leaf/header text without unrelated nested clutter).
   */
  function getElementLabelText(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return "";
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return "";
    return normalizeValidLabel(el.textContent);
  }

  /**
   * Extract the exact slide/document title using the 3-tier priority order:
   * 1. Direct header above the slide frame (walking up 1-4 parent levels)
   * 2. Viewer / iframe attributes (title, aria-label)
   * 3. Topic breadcrumb fallback
   */
  function extractSlideTitle(iframeElement) {
    // 1. Direct header above the slide frame (walk up 1-4 parent levels).
    if (iframeElement && iframeElement.nodeType === Node.ELEMENT_NODE) {
      const iframeRect = iframeElement.getBoundingClientRect();
      let current = iframeElement;

      for (let depth = 0; depth < 4 && current && current.parentElement; depth++) {
        const parent = current.parentElement;

        // Check immediately preceding sibling elements at this level.
        let prev = current.previousElementSibling;
        while (prev) {
          const headerSelectors = "h4, h5, h3, .panel-title, .box-title, a, span, div";
          const innerCandidates = [prev, ...prev.querySelectorAll(headerSelectors)];
          for (const candidate of innerCandidates) {
            if (candidate.contains(iframeElement)) continue;
            const label = getElementLabelText(candidate);
            if (label) return label;
          }
          prev = prev.previousElementSibling;
        }

        // Check header/title elements inside this parent positioned above the iframe.
        const candidates = parent.querySelectorAll(
          'h4, h5, h3, .panel-title, .box-title, [class*="title"], [class*="header"], a, span, div'
        );
        let bestLabel = "";
        let bestDistance = Infinity;

        for (const candidate of candidates) {
          if (candidate === iframeElement || candidate.contains(iframeElement)) continue;
          const rect = candidate.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          // Must sit above (or in the header row just above) the iframe.
          if (iframeRect.height > 0 && rect.top > iframeRect.top + 8) continue;

          const label = getElementLabelText(candidate);
          if (!label) continue;

          const distance = Math.abs(iframeRect.top - rect.bottom);
          if (distance < bestDistance) {
            bestDistance = distance;
            bestLabel = label;
          }
        }

        if (bestLabel) return bestLabel;
        current = parent;
      }

      // 2. Viewer / iframe attributes (title, aria-label).
      const attrTitle =
        normalizeValidLabel(iframeElement.getAttribute("title")) ||
        normalizeValidLabel(iframeElement.getAttribute("aria-label"));
      if (attrTitle) return attrTitle;
    }

    // 3. Topic breadcrumb fallback.
    const breadcrumbSelectors = [
      ".breadcrumb li.active",
      ".breadcrumb > li:last-child",
      "[class*='breadcrumb'] li:last-child",
      ".nav-tabs li.active a",
      "#courseContentTitle",
      "h2.page-title",
      "h1",
      "h2"
    ];

    for (const selector of breadcrumbSelectors) {
      const elements = document.querySelectorAll(selector);
      for (const el of elements) {
        const label = normalizeValidLabel(el && el.textContent);
        if (label) return label;
      }
    }

    const docTitle = normalizeValidLabel(document.title);
    return docTitle || "PESU Slides";
  }

  /**
   * Build a clean, OS-safe PDF filename from the extracted slide title.
   */
  function getCleanFilename(iframeElement) {
    const rawTitle = extractSlideTitle(iframeElement);
    const cleaned = (rawTitle || "PESU Slides")
      .replace(/[\\/:*?"<>|\x00-\x1F]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);

    const base = cleaned || "PESU Slides";
    return base.toLowerCase().endsWith(".pdf") ? base : `${base}.pdf`;
  }

  /**
   * Trigger a browser download directly from a Blob using an object URL and <a download>.
   */
  function downloadBlobDirectly(blob, filename) {
    const blobUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = blobUrl;
    anchor.download = filename;
    anchor.style.display = "none";
    (document.body || document.documentElement).appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
  }

  /**
   * Perform the download:
   * - For blob: URLs, fetch in the owning frame and trigger <a download> directly.
   * - For http(s):// URLs, send directly to background.js (chrome.downloads.download) to bypass CORS.
   */
  async function performDownload(pdfUrl, filename) {
    if (pdfUrl.startsWith("blob:")) {
      const response = await fetch(pdfUrl);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} while fetching blob PDF (${pdfUrl}).`);
      }
      const blob = await response.blob();
      if (!blob || blob.size === 0) {
        throw new Error("Fetched PDF blob is empty.");
      }
      downloadBlobDirectly(blob, filename);
      return { ok: true };
    }

    return new Promise((resolve) => {
      chrome.runtime.sendMessage(
        { action: "DOWNLOAD_PDF", url: pdfUrl, filename },
        (res) => {
          if (chrome.runtime.lastError) {
            console.error("[PESU-PDF]", chrome.runtime.lastError);
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          if (!res || !res.ok) {
            console.error("[PESU-PDF]", (res && res.error) || "Download failed.");
          }
          resolve(res || { ok: false, error: "No response from background worker." });
        }
      );
    });
  }

  /**
   * Remove or fade out the floating toast.
   */
  function dismissToast(immediate = false) {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    const existing = document.getElementById(TOAST_ID);
    if (!existing) return;

    if (immediate) {
      existing.remove();
      syncDrawerOffset();
      return;
    }

    existing.classList.add("pesu-toast-hiding");
    setTimeout(() => {
      existing.remove();
      syncDrawerOffset();
    }, 260);
  }

  /**
   * Locate the <iframe> element in the top document that hosts a given child Window.
   */
  function findIframeByWindow(targetWindow) {
    if (!targetWindow || targetWindow === window) return null;
    const iframes = document.querySelectorAll("iframe");
    for (const iframe of iframes) {
      try {
        if (iframe.contentWindow === targetWindow) return iframe;
      } catch {
        // Ignore inaccessible frames.
      }
    }
    return null;
  }

  /**
   * Render or update the floating popup toast in the top-level window.
   */
  function showToast(pdfUrl, sourceFrame, iframeElement) {
    if (!IS_TOP || isBatchResolving) return;
    if (parseCourseUnitsTable().length > 0) {
      dismissToast(true);
      return;
    }
    if (pdfUrl === lastDetectedUrl) return;

    lastDetectedUrl = pdfUrl;
    activePdfUrl = pdfUrl;
    activeSourceFrame = sourceFrame || window;
    activeIframeElement = iframeElement || findIframeByWindow(sourceFrame);

    dismissToast(true);

    const slideTitle = extractSlideTitle(activeIframeElement);
    const filename = getCleanFilename(activeIframeElement);

    const toast = document.createElement("div");
    toast.id = TOAST_ID;
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");

    const header = document.createElement("div");
    header.className = "pesu-toast-header";

    const meta = document.createElement("div");
    meta.className = "pesu-toast-meta";

    const hudDot = document.createElement("span");
    hudDot.className = "pesu-hud-dot";

    const badge = document.createElement("span");
    badge.className = "pesu-toast-badge";
    badge.textContent = "ASTR // TARGET LOCKED";

    meta.appendChild(hudDot);
    meta.appendChild(badge);

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "pesu-toast-dismiss";
    dismissBtn.setAttribute("aria-label", "Dismiss");
    dismissBtn.title = "Dismiss";
    dismissBtn.textContent = "×";
    dismissBtn.addEventListener("click", () => dismissToast(false));

    header.appendChild(meta);
    header.appendChild(dismissBtn);

    const body = document.createElement("div");
    body.className = "pesu-toast-body";

    const title = document.createElement("p");
    title.className = "pesu-toast-title";
    title.title = filename;
    title.textContent = filename.toUpperCase();
    body.appendChild(title);

    const actions = document.createElement("div");
    actions.className = "pesu-toast-actions";

    const downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.className = "pesu-toast-download";
    downloadBtn.textContent = "[ DOWNLOAD PDF ↗ ]";

    downloadBtn.addEventListener("click", async () => {
      if (downloadBtn.disabled) return;
      downloadBtn.disabled = true;
      downloadBtn.classList.remove("pesu-toast-error", "pesu-toast-saved");
      downloadBtn.textContent = "[ EXTRACTING... ]";

      try {
        const currentFilename = getCleanFilename(activeIframeElement);
        const result = await triggerDownloadInOwnerFrame(
          activePdfUrl,
          currentFilename || filename,
          activeSourceFrame
        );

        if (result && result.ok) {
          downloadBtn.classList.add("pesu-toast-saved");
          downloadBtn.textContent = "[ SAVED // OK ]";
          hideTimer = setTimeout(() => dismissToast(false), 1800);
        } else {
          throw new Error((result && result.error) || "Download failed.");
        }
      } catch (err) {
        console.error("[PESU-PDF]", err);
        downloadBtn.classList.add("pesu-toast-error");
        downloadBtn.textContent = "[ FAILED // RETRY ]";
        downloadBtn.disabled = false;
      }
    });

    const signature = document.createElement("div");
    signature.className = "pesu-toast-signature";
    signature.textContent = "MADE BY RON4N";

    actions.appendChild(downloadBtn);
    toast.appendChild(header);
    toast.appendChild(body);
    toast.appendChild(actions);
    toast.appendChild(signature);

    (document.body || document.documentElement).appendChild(toast);
    syncDrawerOffset();
  }

  /**
   * Dispatch the download to the frame that detected the PDF (or run locally if top).
   */
  function triggerDownloadInOwnerFrame(pdfUrl, filename, sourceFrame) {
    if (!sourceFrame || sourceFrame === window) {
      return performDownload(pdfUrl, filename);
    }

    return new Promise((resolve) => {
      const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const timeout = setTimeout(() => {
        window.removeEventListener("message", onReply);
        performDownload(pdfUrl, filename)
          .then(resolve)
          .catch((err) => {
            console.error("[PESU-PDF]", err);
            resolve({ ok: false, error: err && err.message ? err.message : "Download failed." });
          });
      }, 15000);

      function onReply(event) {
        const data = event.data;
        if (
          !data ||
          data.source !== MSG_SOURCE ||
          data.type !== "DOWNLOAD_RESULT" ||
          data.requestId !== requestId
        ) {
          return;
        }
        clearTimeout(timeout);
        window.removeEventListener("message", onReply);
        resolve(data.result);
      }

      window.addEventListener("message", onReply);
      sourceFrame.postMessage(
        {
          source: MSG_SOURCE,
          type: "FETCH_AND_DOWNLOAD",
          pdfUrl,
          filename,
          requestId
        },
        "*"
      );
    });
  }

  /**
   * Return true if the currently active PESU Academy course tab is a non-PDF tab
   * (MCQs, AV Summary, Live Videos, Forums).
   */
  function isExcludedTabActive() {
    if (!IS_TOP) return false;
    const tabSelectors = [
      ".nav-tabs li.active",
      ".nav-pills li.active",
      'ul.nav li.active',
      '[role="tab"][aria-selected="true"]',
      ".course-tabs .active"
    ];
    for (const selector of tabSelectors) {
      const activeTabs = document.querySelectorAll(selector);
      for (const tab of activeTabs) {
        const text = tab && tab.textContent ? tab.textContent.replace(/\s+/g, " ").trim() : "";
        if (text && EXCLUDED_TAB_PATTERN.test(text)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Handle a newly detected PDF URL in either top or child frame.
   */
  function handleDetectedUrl(pdfUrl, iframeElement = null) {
    if (!pdfUrl) return;
    if (IS_TOP) {
      if (isExcludedTabActive()) {
        lastDetectedUrl = null;
        dismissToast(true);
        return;
      }
      showToast(pdfUrl, window, iframeElement);
    } else if (pdfUrl !== lastDetectedUrl) {
      lastDetectedUrl = pdfUrl;
      window.top.postMessage(
        {
          source: MSG_SOURCE,
          type: "PDF_DETECTED",
          pdfUrl
        },
        "*"
      );
    }
  }

  // Listen for cross-frame messages.
  window.addEventListener("message", async (event) => {
    const data = event.data;
    if (!data || data.source !== MSG_SOURCE) return;

    if (IS_TOP && data.type === "PDF_DETECTED" && data.pdfUrl) {
      if (isExcludedTabActive()) {
        lastDetectedUrl = null;
        dismissToast(true);
        return;
      }
      showToast(data.pdfUrl, event.source, findIframeByWindow(event.source));
      return;
    }

    if (!IS_TOP && data.type === "FETCH_AND_DOWNLOAD") {
      let result;
      try {
        result = await performDownload(data.pdfUrl, data.filename);
      } catch (err) {
        console.error("[PESU-PDF]", err);
        result = { ok: false, error: err && err.message ? err.message : "Download failed." };
      }
      if (event.source) {
        event.source.postMessage(
          {
            source: MSG_SOURCE,
            type: "DOWNLOAD_RESULT",
            requestId: data.requestId,
            result
          },
          "*"
        );
      }
    }
  });

  // ==========================================================================
  // Course Units Table Detection, Batch Filter Drawer & AJAX Resolver
  // ==========================================================================

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Shift #pesu-batch-drawer upward whenever #pesu-pdf-toast is visible so they never overlap.
   */
  function syncDrawerOffset() {
    if (!IS_TOP) return;
    const drawer = document.getElementById(BATCH_DRAWER_ID);
    if (!drawer) return;
    const hasToast = Boolean(document.getElementById(TOAST_ID));
    drawer.classList.toggle("pesu-batch-shifted", hasToast);
  }

  /**
   * Parse PESU Academy's Course Units table and return downloadable resource items.
   */
  function parseCourseUnitsTable() {
    if (!IS_TOP) return [];

    const tables = document.querySelectorAll("table");
    for (const table of tables) {
      if (table.closest(`#${BATCH_DRAWER_ID}`) || table.closest(`#${TOAST_ID}`)) continue;
      if (table.offsetParent === null) continue;

      const headerRow =
        table.querySelector("thead tr") || (table.rows && table.rows.length > 0 ? table.rows[0] : null);
      if (!headerRow || headerRow.cells.length < 3) continue;

      const columnMap = [];
      let hasPdfColumn = false;
      let hasClassColumn = false;

      for (let colIdx = 0; colIdx < headerRow.cells.length; colIdx++) {
        const headerText = headerRow.cells[colIdx].textContent.replace(/\s+/g, " ").trim();
        const normalizedHeader = headerText.toLowerCase();
        if (/^(class|topic|unit|session)$/i.test(headerText)) {
          hasClassColumn = true;
        }
        if (EXCLUDED_COLUMNS.has(normalizedHeader)) {
          continue;
        }
        const isAllowedCategory = ALLOWED_PDF_CATEGORIES.some(
          (cat) => normalizedHeader === cat || normalizedHeader === cat.replace(/s$/, "")
        );
        if (isAllowedCategory) {
          hasPdfColumn = true;
          columnMap.push({ colIdx, category: headerText });
        }
      }

      if (!hasPdfColumn || (!hasClassColumn && columnMap.length < 2)) continue;

      const bodyRows = table.tBodies && table.tBodies.length > 0
        ? Array.from(table.tBodies[0].rows)
        : Array.from(table.rows).slice(1);

      const items = [];
      for (let rowIdx = 0; rowIdx < bodyRows.length; rowIdx++) {
        const row = bodyRows[rowIdx];
        if (!row.cells || row.cells.length === 0) continue;

        const topicText = row.cells[0].textContent.replace(/\s+/g, " ").trim();
        if (!topicText) continue;

        for (const { colIdx, category } of columnMap) {
          const cell = row.cells[colIdx];
          if (!cell) continue;

          const rawCountText = cell.textContent.replace(/\s+/g, " ").trim();
          if (!rawCountText || rawCountText === "-" || rawCountText === "0") continue;

          const numericMatch = rawCountText.match(/\d+/);
          const count = numericMatch ? parseInt(numericMatch[0], 10) : 0;
          if (!count || count <= 0) continue;

          const clickableEl = cell.querySelector("a, button, [onclick]") || cell;
          const onclick =
            cell.getAttribute("onclick") || clickableEl.getAttribute("onclick") || "";
          const match = onclick.match(
            /handleclasscoursecontentunit\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*,\s*['"]?(\d+)['"]?/
          );
          if (!match) continue;

          const href = clickableEl.getAttribute("href") || "";
          const dataset = { ...cell.dataset, ...clickableEl.dataset };

          items.push({
            id: `${rowIdx}:${colIdx}:${category}:${topicText}`,
            topic: topicText,
            category,
            count,
            courseunitid: match[1],
            subjectid: match[2],
            coursecontentid: match[3],
            classNo: match[4],
            type: match[5],
            cellEl: cell,
            clickableEl,
            onclick,
            href,
            dataset
          });
        }
      }

      if (items.length > 0) {
        return items;
      }
    }

    return [];
  }

  /**
   * Build a structured, OS-safe batch PDF filename:
   * <Category> - <Topic> - <SlideTitle>.pdf (or <Category> - <Topic>.pdf).
   */
  function buildBatchFilename(item, fileTitle, indexInCell, totalInCell) {
    const parts = [item.category, item.topic];
    const cleanTitle = normalizeValidLabel(fileTitle);
    const normalizedTopic = item.topic.replace(/\s+/g, " ").trim().toLowerCase();
    if (cleanTitle && cleanTitle.toLowerCase() !== normalizedTopic) {
      parts.push(cleanTitle);
    } else if (totalInCell > 1) {
      parts.push(`Part ${indexInCell + 1}`);
    }

    const combined = parts
      .join(" - ")
      .replace(/[\\/:*?"<>|\x00-\x1F]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 150);

    return `${combined || "PESU_Slide"}.pdf`;
  }

  /**
   * Strict URL validation: reject blank, anchor, javascript:, and PESU HTML shell URLs.
   */
  function isValidPdfCandidateUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    const trimmed = rawUrl.trim();
    if (!trimmed || /^about:blank$/i.test(trimmed) || trimmed.startsWith("#") || /^javascript:/i.test(trimmed)) {
      return false;
    }
    try {
      const parsed = new URL(trimmed, window.location.href);
      if (/\/Academy\/s\/studentProfilePESU\/?$/i.test(parsed.pathname)) {
        return false;
      }
      return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "blob:";
    } catch {
      return false;
    }
  }

  /**
   * For same-origin URLs, verify via HEAD that the response is not text/html before downloading.
   */
  async function verifyNotHtmlIfSameOrigin(url, signal) {
    if (!isValidPdfCandidateUrl(url)) return false;
    if (url.startsWith("blob:")) return true;

    try {
      const parsed = new URL(url, window.location.href);
      if (parsed.origin !== window.location.origin) {
        return true;
      }
      const res = await fetch(url, {
        method: "HEAD",
        credentials: "include",
        signal
      });
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (res.ok && ct.includes("text/html")) {
        console.warn("[PESU-BATCH] Rejected text/html URL from download:", url);
        return false;
      }
    } catch (err) {
      if (err && err.name === "AbortError") throw err;
    }
    return true;
  }

  /**
   * Extract all embedded PDF URLs and their adjacent header/.link-preview titles from a Document.
   */
  function extractPdfsFromDocument(doc, baseUrl) {
    const results = [];
    const seenUrls = new Set();
    const elements = doc.querySelectorAll(
      '.content-type-area iframe, .content-type-area embed, .content-type-area object, .link-preview a, iframe, embed[type="application/pdf"], embed, object, a[href$=".pdf" i], a[href*=".pdf?" i]'
    );

    for (const el of elements) {
      let rawUrl = "";
      const tag = el.tagName;
      if (tag === "A") {
        const href = el.getAttribute("href") || "";
        const onclickAttr = el.getAttribute("onclick") || "";
        const loadMatch = onclickAttr.match(/loadIframe\s*\(\s*['"]([^'"]+)['"]/i);
        rawUrl =
          (loadMatch && loadMatch[1]) ||
          (href && !href.startsWith("#") && !/^javascript:/i.test(href) ? href : "");
      } else if (tag === "OBJECT") {
        rawUrl = el.getAttribute("data") || el.getAttribute("src") || "";
      } else {
        rawUrl = el.getAttribute("src") || el.getAttribute("data") || "";
      }

      const typeAttr = (el.getAttribute("type") || "").toLowerCase();
      if (!rawUrl) continue;
      if (tag !== "A" && typeAttr !== "application/pdf" && !URL_PATTERN.test(rawUrl)) {
        continue;
      }

      const resolved = unwrapViewerUrl(resolveUrl(rawUrl, baseUrl)).split("#")[0];
      if (!resolved || seenUrls.has(resolved)) continue;
      seenUrls.add(resolved);

      let title = "";
      const previewContainer = el.closest(".link-preview");
      if (previewContainer) {
        const previewHeader = previewContainer.querySelector(
          "h4, h5, h3, .title, .link-title, span, a"
        );
        if (previewHeader && !previewHeader.contains(el)) {
          title = normalizeValidLabel(previewHeader.textContent);
        }
      }

      if (!title && tag === "A") {
        title = normalizeValidLabel(el.textContent) || normalizeValidLabel(el.getAttribute("title"));
      } else if (!title) {
        title =
          normalizeValidLabel(el.getAttribute("title")) ||
          normalizeValidLabel(el.getAttribute("aria-label"));
        if (!title && el.ownerDocument === document) {
          const extracted = extractSlideTitle(el);
          if (extracted && extracted !== "PESU Slides") {
            title = extracted;
          }
        } else if (!title && el.parentElement) {
          let prev = el.previousElementSibling;
          while (prev && !title) {
            title = normalizeValidLabel(prev.textContent);
            prev = prev.previousElementSibling;
          }
        }
      }

      results.push({ url: resolved, title });
    }

    return results;
  }

  /**
   * Fetch a URL with PESU session credentials and extract PDFs from either a direct PDF or HTML response.
   */
  async function fetchAndExtractPdfs(targetUrl, signal) {
    const resolved = resolveUrl(targetUrl);
    if (!resolved) return [];

    if (/\.pdf(\?|$)/i.test(resolved)) {
      return [{ url: resolved, title: "" }];
    }

    const response = await fetch(resolved, { credentials: "include", signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${resolved}`);
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("application/pdf")) {
      return [{ url: resolved, title: "" }];
    }

    const html = await response.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    return extractPdfsFromDocument(doc, resolved);
  }

  /**
   * Inspect page-level CSRF token and handleclasscoursecontentunit parameters in MAIN world.
   */
  function mainWorldInspect() {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: "MAIN_WORLD_INSPECT" }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          const csrfMeta = document.querySelector('meta[name="_csrf"], meta[name="csrf-token"]');
          resolve({
            csrfToken: (csrfMeta && csrfMeta.getAttribute("content")) || "",
            menuId: "653",
            subType: "2",
            controllerMode: "6403"
          });
          return;
        }
        resolve(res);
      });
    });
  }

  /**
   * Parse handleclasscoursecontentunit(uuid, subjectId, courseContentId, typeId, classNo, event) args.
   */
  function parseHandleClassArgs(onclickStr) {
    if (!onclickStr) return null;
    const match = onclickStr.match(/handleclasscoursecontentunit\s*\(([^)]+)\)/i);
    if (!match) return null;

    const rawArgs = match[1]
      .split(",")
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ""));

    if (rawArgs.length < 5) return null;
    return {
      uuid: rawArgs[0],
      subjectId: rawArgs[1],
      courseContentId: rawArgs[2],
      typeId: rawArgs[3],
      classNo: rawArgs[4]
    };
  }

  /**
   * Extract .link-preview title from a preview container.
   */
  function getLinkPreviewTitle(previewEl) {
    if (!previewEl) return "";
    const titleEl = previewEl.querySelector("h4, h5, h3, .title, .link-title, a, span");
    return titleEl ? normalizeValidLabel(titleEl.textContent) : "";
  }

  /**
   * Inspect window.handleclasscoursecontentunit.toString(), _csrf, menuId, subType, and controllerMode
   * in MAIN world via background.js (cached per batch run).
   */
  let cachedBatchContext = null;

  function mainWorldInspect() {
    if (cachedBatchContext) {
      return Promise.resolve(cachedBatchContext);
    }
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: "MAIN_WORLD_INSPECT" }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          const csrfMeta = document.querySelector('meta[name="_csrf"], meta[name="csrf-token"]');
          const menuIdInput = document.querySelector('input[name="menuId"], #menuId');
          const subTypeInput = document.getElementById("subType");
          const rawSubType = subTypeInput && typeof subTypeInput.value === "string" ? subTypeInput.value : "";
          const fallback = {
            csrfToken: (csrfMeta && csrfMeta.getAttribute("content")) || "",
            menuId: (menuIdInput && menuIdInput.value) || "",
            subType: rawSubType === "[object HTMLCollection]" ? "" : rawSubType,
            controllerMode: "6403",
            fnSource: ""
          };
          cachedBatchContext = fallback;
          resolve(fallback);
          return;
        }
        console.info("[PESU-BATCH] FN_SRC", res.fnSource || "(unavailable)");
        cachedBatchContext = res;
        resolve(res);
      });
    });
  }

  /**
   * Extract .link-preview a[onclick*="loadIframe"] and any /downloadslidecoursedoc/ links from a parsed Document.
   */
  function extractLinkPreviewPdfsFromDocument(doc) {
    const resolvedPdfs = [];
    const seen = new Set();
    const links = doc.querySelectorAll(
      '.link-preview a[onclick*="loadIframe"], a[onclick*="downloadslidecoursedoc"], a[href*="downloadslidecoursedoc"]'
    );

    for (const link of links) {
      const onclickAttr = link.getAttribute("onclick") || "";
      const hrefAttr = link.getAttribute("href") || "";
      const loadMatch =
        onclickAttr.match(/loadIframe\(\s*['"]([^'"]+)['"]/i) ||
        onclickAttr.match(/['"]([^'"]*downloadslidecoursedoc[^'"]*)['"]/i) ||
        hrefAttr.match(/([^'"]*downloadslidecoursedoc[^'"]*)/i);

      if (!loadMatch || !loadMatch[1]) continue;

      const cleanPath = loadMatch[1].split("#")[0].trim();
      if (!cleanPath) continue;

      let fullUrl = "";
      try {
        fullUrl = new URL(cleanPath, window.location.origin).href;
      } catch {
        continue;
      }

      if (!isValidPdfCandidateUrl(fullUrl) || seen.has(fullUrl)) continue;
      seen.add(fullUrl);

      const title =
        normalizeValidLabel(link.textContent) || getLinkPreviewTitle(link.closest(".link-preview"));
      resolvedPdfs.push({ url: fullUrl, title });
    }

    return resolvedPdfs;
  }

  /**
   * Parse returned HTML and verify #contentType matches expectedContentTypeId before extracting PDFs.
   */
  function parseAndVerifyContentHtml(html, expectedContentTypeId, item) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const returnedType = doc.querySelector("#contentType, input[name='contentType']")?.value;
    if (returnedType && String(returnedType).trim() !== String(expectedContentTypeId).trim()) {
      console.warn(
        `[PESU-BATCH] ContentType mismatch for "${item.topic}" (${item.category}): expected ${expectedContentTypeId}, got ${returnedType}.`
      );
      return { matched: false, returnedType, pdfs: [] };
    }
    return { matched: true, returnedType: returnedType || expectedContentTypeId, pdfs: extractLinkPreviewPdfsFromDocument(doc) };
  }

  /**
   * Execute one round of studentProfilePESUAdmin requests using the item's exact onclick parameters.
   */
  async function fetchUnitContentOnce(item, ctx, signal) {
    const fnSource = ctx.fnSource || "";
    const actionMatches = fnSource
      ? Array.from(fnSource.matchAll(/actionType\s*[=:]\s*['"]?(\d+)['"]?/gi)).map((m) => m[1])
      : [];
    const primaryAction = actionMatches[0] || "44";
    const secondaryAction = actionMatches[1] || "60";

    const headers = {
      "x-requested-with": "XMLHttpRequest"
    };
    if (ctx.csrfToken) {
      headers["x-csrf-token"] = ctx.csrfToken;
    }

    const base = "/Academy/s/studentProfilePESUAdmin";
    const ctrl = encodeURIComponent(ctx.controllerMode || "6403");
    const rawMenuId = ctx.menuId === "[object HTMLCollection]" ? "" : (ctx.menuId || "");
    const rawSubType = ctx.subType === "[object HTMLCollection]" ? "" : (ctx.subType || "");
    const menuId = encodeURIComponent(rawMenuId);
    const subType = encodeURIComponent(rawSubType);

    // Request 1: primary actionType (44) matching handleclasscoursecontentunit(e, t, a, n, s, l)
    const urlPrimary =
      `${base}?controllerMode=${ctrl}&actionType=${encodeURIComponent(primaryAction)}` +
      `&courseunitid=${encodeURIComponent(item.courseunitid)}` +
      `&subjectid=${encodeURIComponent(item.subjectid)}` +
      `&coursecontentid=${encodeURIComponent(item.coursecontentid)}` +
      `&classNo=${encodeURIComponent(item.classNo)}` +
      `&type=${encodeURIComponent(item.type)}` +
      `&menuId=${menuId}&subType=${subType}`;

    const resPrimary = await fetch(urlPrimary, { credentials: "include", headers, signal });
    if (batchCancelled || (signal && signal.aborted)) return { matched: false, pdfs: [] };

    if (resPrimary.ok) {
      const htmlPrimary = await resPrimary.text();
      const parsedPrimary = parseAndVerifyContentHtml(htmlPrimary, item.type, item);
      if (parsedPrimary.matched && parsedPrimary.pdfs.length > 0) {
        return parsedPrimary;
      }
    }

    // Request 2: secondary actionType (60)
    const urlSecondary =
      `${base}?controllerMode=${ctrl}&actionType=${encodeURIComponent(secondaryAction)}` +
      `&selectedData=${encodeURIComponent(item.subjectid)}` +
      `&id=${encodeURIComponent(item.type)}` +
      `&unitid=${encodeURIComponent(item.courseunitid)}` +
      `&coursecontentid=${encodeURIComponent(item.coursecontentid)}` +
      `&classno=${encodeURIComponent(item.classNo)}` +
      `&menuId=${menuId}&subType=${subType}&_=${Date.now()}`;

    const resSecondary = await fetch(urlSecondary, { credentials: "include", headers, signal });
    if (!resSecondary.ok) {
      throw new Error(`HTTP ${resSecondary.status} on actionType=${secondaryAction}`);
    }

    const htmlSecondary = await resSecondary.text();
    return parseAndVerifyContentHtml(htmlSecondary, item.type, item);
  }

  /**
   * Replay PESU Academy's studentProfilePESUAdmin requests in the background without leaving the table.
   * Retries once on contentType mismatch or on cold-start empty links for item #1.
   */
  async function resolveViaBackgroundXhr(item, signal, isFirstItem = false) {
    if (batchCancelled || (signal && signal.aborted)) return [];

    if (!item.courseunitid || !item.type) {
      console.warn(`[PESU-BATCH] Missing parsed onclick args for "${item.topic}"`);
      return [];
    }

    const ctx = await mainWorldInspect();
    if (batchCancelled || (signal && signal.aborted)) return [];

    let result = await fetchUnitContentOnce(item, ctx, signal);
    if (batchCancelled || (signal && signal.aborted)) return [];

    // Retry once if returned #contentType mismatched OR if item #1 returned 0 links on session warm-up
    if (!result.matched || (isFirstItem && result.pdfs.length === 0)) {
      await sleep(isFirstItem && result.pdfs.length === 0 ? 400 : 350);
      if (batchCancelled || (signal && signal.aborted)) return [];
      result = await fetchUnitContentOnce(item, ctx, signal);
    }

    return result.matched ? result.pdfs : [];
  }

  /**
   * Resolve all PDFs for a selected Course Units table cell 100% in the background.
   */
  async function resolveCellPdfs(item, signal, isFirstItem = false) {
    if (batchCancelled || (signal && signal.aborted)) return [];

    if (item.courseunitid && item.type) {
      return resolveViaBackgroundXhr(item, signal, isFirstItem);
    }

    const directCandidate =
      (item.href && !item.href.startsWith("#") && !/^javascript:/i.test(item.href) ? item.href : "") ||
      item.dataset.url ||
      item.dataset.href ||
      item.dataset.src ||
      "";

    if (directCandidate && isValidPdfCandidateUrl(directCandidate)) {
      const pdfs = await fetchAndExtractPdfs(directCandidate, signal);
      const validated = [];
      for (const entry of pdfs) {
        if (await verifyNotHtmlIfSameOrigin(entry.url, signal)) validated.push(entry);
      }
      return validated;
    }

    return [];
  }

  /**
   * Get the currently visible items matching the active category filter.
   */
  function getFilteredBatchItems() {
    if (batchState.activeCategories.size === 0) {
      return batchState.items;
    }
    return batchState.items.filter((item) => batchState.activeCategories.has(item.category));
  }

  /**
   * Render or update #pesu-batch-drawer in the bottom-right corner.
   */
  function renderBatchDrawer() {
    if (!IS_TOP) return;

    let drawer = document.getElementById(BATCH_DRAWER_ID);
    if (batchState.items.length === 0) {
      if (drawer) drawer.remove();
      return;
    }

    if (!drawer) {
      drawer = document.createElement("div");
      drawer.id = BATCH_DRAWER_ID;
      (document.body || document.documentElement).appendChild(drawer);
    }

    drawer.innerHTML = "";
    syncDrawerOffset();

    let pillIdleTimer = null;

    function schedulePillIdle(pill, delayMs = 3500) {
      if (pillIdleTimer) clearTimeout(pillIdleTimer);
      if (batchState.downloading) {
        pill.classList.remove("pesu-pill-idle");
        return;
      }
      pillIdleTimer = setTimeout(() => {
        if (!batchState.downloading && !pill.matches(":hover")) {
          pill.classList.add("pesu-pill-idle");
        }
      }, delayMs);
    }

    function createBatchPill(onClick, showProgress = false) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "pesu-batch-pill";

      const topRow = document.createElement("div");
      topRow.className = "pesu-batch-pill-top";

      const dot = document.createElement("span");
      dot.className = "pesu-batch-pill-dot";

      const brand = document.createElement("span");
      brand.className = "pesu-batch-pill-brand";
      brand.textContent = "ASTR";

      const detail = document.createElement("span");
      detail.className = "pesu-batch-pill-detail";
      detail.textContent = showProgress
        ? batchState.progressLabel || "// EXTRACTING 0%"
        : `// ${batchState.items.length} RESOURCES DETECTED ↗`;

      topRow.appendChild(dot);
      topRow.appendChild(brand);
      topRow.appendChild(detail);
      pill.appendChild(topRow);

      if (showProgress) {
        const track = document.createElement("div");
        track.className = "pesu-pill-progress-track";
        const bar = document.createElement("div");
        bar.className = "pesu-pill-progress-bar";
        bar.style.width = `${batchState.progressPct || 0}%`;
        track.appendChild(bar);
        pill.appendChild(track);
      } else {
        schedulePillIdle(pill, 3500);
        pill.addEventListener("mouseenter", () => {
          if (pillIdleTimer) clearTimeout(pillIdleTimer);
          pill.classList.remove("pesu-pill-idle");
        });
        pill.addEventListener("mouseleave", () => {
          schedulePillIdle(pill, 1500);
        });
      }

      pill.addEventListener("click", onClick);
      return pill;
    }

    function syncMinimizedPill(labelText, pct) {
      const pill = drawer.querySelector(".pesu-batch-pill");
      if (!pill) return;
      pill.classList.remove("pesu-pill-idle");
      const detailEl = pill.querySelector(".pesu-batch-pill-detail");
      const barEl = pill.querySelector(".pesu-pill-progress-bar");
      if (detailEl && labelText) {
        detailEl.textContent = labelText.replace(/^ASTR\s*/i, "");
      }
      if (barEl && typeof pct === "number") barEl.style.width = `${pct}%`;
    }

    if (!batchState.expanded) {
      const pill = createBatchPill(() => {
        batchState.expanded = true;
        renderBatchDrawer();
      }, batchState.downloading);
      drawer.appendChild(pill);
      return;
    }

    const panel = document.createElement("div");
    panel.className = "pesu-batch-panel";

    // Header
    const header = document.createElement("div");
    header.className = "pesu-batch-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "pesu-batch-title-wrap";

    const title = document.createElement("p");
    title.className = "pesu-batch-title";
    title.textContent = "ASTR // UNIT ARCHIVE";

    const subtitle = document.createElement("p");
    subtitle.className = "pesu-batch-subtitle";
    subtitle.textContent = `${batchState.items.length} RESOURCE NODES INDEXED`;

    titleWrap.appendChild(title);
    titleWrap.appendChild(subtitle);

    const headerActions = document.createElement("div");
    headerActions.className = "pesu-batch-header-actions";

    const helpBtn = document.createElement("button");
    helpBtn.type = "button";
    helpBtn.className = "pesu-batch-help";
    helpBtn.setAttribute("aria-label", "Start ASTR walkthrough");
    helpBtn.title = "Quick Tour";
    helpBtn.textContent = "?";
    helpBtn.addEventListener("click", () => {
      startAstrTour(true);
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "pesu-batch-close";
    closeBtn.setAttribute("aria-label", "Minimize batch drawer");
    closeBtn.textContent = "−";
    closeBtn.addEventListener("click", () => {
      batchState.expanded = false;
      if (batchState.downloading) {
        const pill = createBatchPill(() => {
          batchState.expanded = true;
          pill.remove();
          panel.hidden = false;
        }, true);
        drawer.appendChild(pill);
        panel.hidden = true;
        return;
      }
      renderBatchDrawer();
    });

    headerActions.appendChild(helpBtn);
    headerActions.appendChild(closeBtn);
    header.appendChild(titleWrap);
    header.appendChild(headerActions);
    panel.appendChild(header);

    // Category filter chips
    const chipsWrap = document.createElement("div");
    chipsWrap.className = "pesu-batch-chips";

    const chipButtons = new Map();

    function syncActiveChipClasses() {
      const allSelected = batchState.activeCategories.size === 0;
      for (const [catKey, btn] of chipButtons.entries()) {
        const isActive = catKey === "ALL" ? allSelected : batchState.activeCategories.has(catKey);
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-pressed", String(isActive));
      }
    }

    const allChip = document.createElement("button");
    allChip.type = "button";
    allChip.className = `pesu-batch-chip${batchState.activeCategories.size === 0 ? " active" : ""}`;
    allChip.textContent = `ALL (${batchState.items.length})`;
    allChip.addEventListener("click", () => {
      if (batchState.downloading || batchState.activeCategories.size === 0) return;
      batchState.activeCategories.clear();
      syncActiveChipClasses();
      renderListItems(true);
    });
    chipButtons.set("ALL", allChip);
    chipsWrap.appendChild(allChip);

    for (const { name, count } of batchState.categories) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `pesu-batch-chip${batchState.activeCategories.has(name) ? " active" : ""}`;
      chip.textContent = `${name.toUpperCase()} (${count})`;
      chip.addEventListener("click", () => {
        if (batchState.downloading) return;
        if (batchState.activeCategories.has(name)) {
          batchState.activeCategories.delete(name);
        } else {
          batchState.activeCategories.add(name);
        }
        syncActiveChipClasses();
        renderListItems(true);
      });
      chipButtons.set(name, chip);
      chipsWrap.appendChild(chip);
    }
    syncActiveChipClasses();
    panel.appendChild(chipsWrap);

    // Toolbar (select/deselect all in current filter)
    const toolbar = document.createElement("div");
    toolbar.className = "pesu-batch-toolbar";

    const countSpan = document.createElement("span");

    const toggleAllBtn = document.createElement("button");
    toggleAllBtn.type = "button";
    toggleAllBtn.className = "pesu-batch-link-btn";
    toggleAllBtn.addEventListener("click", () => {
      if (batchState.downloading) return;
      const currentFiltered = getFilteredBatchItems();
      const checkedCount = currentFiltered.filter((i) => batchState.selectedIds.has(i.id)).length;
      const allChecked = currentFiltered.length > 0 && checkedCount === currentFiltered.length;
      if (allChecked) {
        for (const item of currentFiltered) batchState.selectedIds.delete(item.id);
      } else {
        for (const item of currentFiltered) batchState.selectedIds.add(item.id);
      }
      renderListItems(false);
    });

    toolbar.appendChild(countSpan);
    toolbar.appendChild(toggleAllBtn);
    panel.appendChild(toolbar);

    // Checklist
    const list = document.createElement("div");
    list.className = "pesu-batch-list";
    panel.appendChild(list);

    function renderListItems(animate) {
      const filteredItems = getFilteredBatchItems();
      const checkedFiltered = filteredItems.filter((item) => batchState.selectedIds.has(item.id));
      const allChecked = filteredItems.length > 0 && checkedFiltered.length === filteredItems.length;

      countSpan.textContent = `VIEWING ${filteredItems.length} // ${checkedFiltered.length} ARMED`;
      toggleAllBtn.textContent = allChecked ? "CLEAR ALL" : "SELECT ALL";
      toggleAllBtn.disabled = batchState.downloading || filteredItems.length === 0;
      list.innerHTML = "";

      filteredItems.forEach((item, idx) => {
        const row = document.createElement("label");
        row.className = animate ? "pesu-batch-row pesu-row-animate" : "pesu-batch-row";
        if (animate) {
          row.style.animationDelay = `${Math.min(idx * 18, 140)}ms`;
        }
        row.dataset.batchItemId = item.id;

        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = batchState.selectedIds.has(item.id);
        checkbox.disabled = batchState.downloading;
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) {
            batchState.selectedIds.add(item.id);
          } else {
            batchState.selectedIds.delete(item.id);
          }
          updateBatchFooter();
        });

        const textWrap = document.createElement("div");
        textWrap.className = "pesu-batch-row-text";

        const topicEl = document.createElement("span");
        topicEl.className = "pesu-batch-row-topic";
        topicEl.title = item.topic;
        topicEl.textContent = item.topic;

        const metaEl = document.createElement("span");
        metaEl.className = "pesu-batch-row-meta";
        metaEl.textContent = `${item.category.toUpperCase()} // ${item.count} FILE(S)`;

        textWrap.appendChild(topicEl);
        textWrap.appendChild(metaEl);

        const statusText = batchState.itemStatuses.get(item.id) || "QUEUED";
        const statusBadge = document.createElement("span");
        statusBadge.className = `pesu-batch-row-status status-${statusText.toLowerCase().replace(/[^a-z]/g, "")}`;
        statusBadge.textContent = statusText;

        row.appendChild(checkbox);
        row.appendChild(textWrap);
        row.appendChild(statusBadge);
        list.appendChild(row);
      });

      if (typeof updateBatchFooter === "function") {
        updateBatchFooter();
      }
      if (animate && typeof appendHudLog === "function") {
        const filterLabel =
          batchState.activeCategories.size === 0
            ? "ALL"
            : Array.from(batchState.activeCategories, (category) => category.toUpperCase()).join("+");
        appendHudLog("FILTER", `${filterLabel} // ${filteredItems.length} NODE(S)`);
      }
    }

    function setRowStatus(itemId, statusLabel) {
      const upper = String(statusLabel || "QUEUED").toUpperCase();
      batchState.itemStatuses.set(itemId, upper);
      const row = list.querySelector(`[data-batch-item-id="${CSS.escape(itemId)}"]`);
      if (!row) return;
      const badge = row.querySelector(".pesu-batch-row-status");
      if (!badge) return;
      badge.textContent = upper;
      badge.className = `pesu-batch-row-status status-${upper.toLowerCase().replace(/[^a-z]/g, "")}`;
    }

    // Footer + segmented telemetry meter + controls + terminal log strip
    const footer = document.createElement("div");
    footer.className = "pesu-batch-footer";

    const progressWrap = document.createElement("div");
    progressWrap.className = "pesu-batch-progress-wrap";
    progressWrap.style.display = "none";

    const progressHead = document.createElement("div");
    progressHead.className = "pesu-batch-progress-head";

    const progressText = document.createElement("span");
    progressText.className = "pesu-batch-progress-text";
    progressText.textContent = "SCANNING... 0%";

    const progressCounter = document.createElement("span");
    progressCounter.className = "pesu-batch-progress-counter";
    progressCounter.textContent = "00 / 00 // 0%";

    progressHead.appendChild(progressText);
    progressHead.appendChild(progressCounter);

    const meter = document.createElement("div");
    meter.className = "pesu-batch-meter";
    const METER_SEGMENTS = 24;
    const meterBlocks = [];
    for (let i = 0; i < METER_SEGMENTS; i++) {
      const block = document.createElement("span");
      block.className = "pesu-batch-meter-block";
      meter.appendChild(block);
      meterBlocks.push(block);
    }

    function setMeterProgress(current, total, labelText) {
      const pct = total > 0 ? Math.round((current / total) * 100) : 0;
      const filledCount = Math.round((pct / 100) * METER_SEGMENTS);
      for (let i = 0; i < METER_SEGMENTS; i++) {
        meterBlocks[i].classList.toggle("filled", i < filledCount);
      }
      const curStr = String(current).padStart(2, "0");
      const totStr = String(total).padStart(2, "0");
      progressText.textContent = labelText || `SCANNING... ${pct}%`;
      progressCounter.textContent = `${curStr} / ${totStr} // ${pct}%`;
      batchState.progressPct = pct;
      batchState.progressLabel = `EXTRACTING // ${curStr} / ${totStr} (${pct}%) ↗`;
      syncMinimizedPill(batchState.progressLabel, pct);
    }

    progressWrap.appendChild(progressHead);
    progressWrap.appendChild(meter);

    const footerActions = document.createElement("div");
    footerActions.className = "pesu-batch-footer-actions";

    const downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.className = "pesu-batch-download-btn";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.id = "pesu-batch-cancel-btn";
    cancelBtn.textContent = "[ ABORT ]";
    cancelBtn.style.display = batchState.downloading ? "inline-block" : "none";

    const logBox = document.createElement("div");
    logBox.className = "pesu-batch-logs";
    const logLine = document.createElement("div");
    logLine.className = "pesu-batch-log-line";
    const logPrefix = document.createElement("span");
    logPrefix.className = "pesu-batch-log-prefix";
    const logMsg = document.createElement("span");
    logMsg.className = "pesu-batch-log-msg";
    logLine.appendChild(logPrefix);
    logLine.appendChild(logMsg);
    logBox.appendChild(logLine);

    function appendHudLog(prefix, msg) {
      const now = new Date();
      const ts = now.toTimeString().slice(0, 8);
      logPrefix.textContent = `[${ts}] ${prefix}`;
      logMsg.textContent = msg;
    }
    const initialFiltered = getFilteredBatchItems();
    const initialChecked = initialFiltered.filter((i) => batchState.selectedIds.has(i.id));
    appendHudLog("SYS", `READY // ${initialChecked.length} TARGET(S) ARMED`);

    function updateBatchFooter() {
      const currentFiltered = getFilteredBatchItems();
      const selectedCount = currentFiltered.filter((i) =>
        batchState.selectedIds.has(i.id)
      ).length;
      const allCheckedNow = currentFiltered.length > 0 && selectedCount === currentFiltered.length;
      countSpan.textContent = `VIEWING ${currentFiltered.length} // ${selectedCount} ARMED`;
      toggleAllBtn.textContent = allCheckedNow ? "CLEAR ALL" : "SELECT ALL";
      if (!batchState.downloading) {
        downloadBtn.textContent = `[ EXECUTE BATCH (${selectedCount}) ]`;
        downloadBtn.disabled = selectedCount === 0;
        cancelBtn.style.display = "none";
      } else {
        cancelBtn.style.display = "inline-block";
      }
    }

    updateBatchFooter();
    renderListItems(false);

    cancelBtn.addEventListener("click", () => {
      if (!batchState.downloading) return;
      batchCancelled = true;
      cancelBtn.disabled = true;
      cancelBtn.textContent = "[ ABORTING... ]";
      appendHudLog("ABORT", "SIGNAL SENT // HALTING QUEUE");
      if (batchAbortController) {
        batchAbortController.abort();
      }
      console.info("[PESU-BATCH] Batch download cancelled by user.");
    });

    downloadBtn.addEventListener("click", async () => {
      const queue = getFilteredBatchItems().filter((i) => batchState.selectedIds.has(i.id));
      if (queue.length === 0 || batchState.downloading) return;

      batchState.downloading = true;
      isBatchResolving = true;
      batchCancelled = false;
      batchAbortController = new AbortController();
      cachedBatchContext = null;

      for (const item of queue) {
        setRowStatus(item.id, "QUEUED");
      }

      downloadBtn.disabled = true;
      downloadBtn.textContent = "[ EXECUTING... ]";
      cancelBtn.disabled = false;
      cancelBtn.textContent = "[ ABORT ]";
      cancelBtn.style.display = "inline-block";
      progressWrap.style.display = "flex";
      setMeterProgress(0, queue.length, "INITIALIZING...");
      appendHudLog("EXEC", `STARTED // ${queue.length} NODE(S) IN QUEUE`);

      let downloadedCount = 0;
      let completedItems = 0;
      let failedCells = 0;

      try {
        for (let idx = 0; idx < queue.length; idx++) {
          if (batchCancelled || batchAbortController.signal.aborted) {
            for (let rem = idx; rem < queue.length; rem++) {
              setRowStatus(queue[rem].id, "ABORTED");
            }
            break;
          }

          const item = queue[idx];
          setRowStatus(item.id, "EXTRACTING");
          const pct = Math.round(((idx + 1) / queue.length) * 100);
          setMeterProgress(idx + 1, queue.length, `SCANNING... ${pct}%`);
          appendHudLog("FETCH", `${item.category.toUpperCase()} // ${item.topic}`);

          try {
            const pdfs = await resolveCellPdfs(item, batchAbortController.signal, idx === 0);
            if (batchCancelled || batchAbortController.signal.aborted) {
              setRowStatus(item.id, "ABORTED");
              for (let rem = idx + 1; rem < queue.length; rem++) {
                setRowStatus(queue[rem].id, "ABORTED");
              }
              break;
            }

            if (!pdfs || pdfs.length === 0) {
              console.warn(`[PESU-BATCH] No PDFs resolved for "${item.topic}" (${item.category}).`);
              setRowStatus(item.id, "NO FILE");
              appendHudLog("WARN", `NO FILE // ${item.topic}`);
              failedCells++;
            } else {
              let itemSaved = 0;
              for (let pIdx = 0; pIdx < pdfs.length; pIdx++) {
                if (batchCancelled || batchAbortController.signal.aborted) break;
                const pdf = pdfs[pIdx];
                const filename = buildBatchFilename(item, pdf.title, pIdx, pdfs.length);
                const res = await performDownload(pdf.url, filename);
                if (res && res.ok) {
                  downloadedCount++;
                  itemSaved++;
                } else {
                  console.error("[PESU-BATCH] Download rejected:", filename, res && res.error);
                }
                await sleep(400);
              }
              if (batchCancelled || batchAbortController.signal.aborted) {
                setRowStatus(item.id, "ABORTED");
                for (let rem = idx + 1; rem < queue.length; rem++) {
                  setRowStatus(queue[rem].id, "ABORTED");
                }
                break;
              }
              setRowStatus(item.id, itemSaved > 0 ? "SAVED" : "FAILED");
              if (itemSaved > 0) {
                completedItems++;
                appendHudLog("SAVED", `${itemSaved} FILE(S) // ${item.topic}`);
              } else {
                failedCells++;
                appendHudLog("ERR", `REJECTED // ${item.topic}`);
              }
            }
          } catch (err) {
            if (err && err.name === "AbortError") {
              setRowStatus(item.id, "ABORTED");
              for (let rem = idx + 1; rem < queue.length; rem++) {
                setRowStatus(queue[rem].id, "ABORTED");
              }
              break;
            }
            failedCells++;
            setRowStatus(item.id, "FAILED");
            appendHudLog("ERR", `FAILED // ${item.topic}`);
            console.error(`[PESU-BATCH] Error resolving "${item.topic}" (${item.category}):`, err);
          }

          if (idx < queue.length - 1 && !batchCancelled && !batchAbortController.signal.aborted) {
            await sleep(500);
          }
        }

        if (batchCancelled) {
          const cancelMsg = `BATCH CANCELLED (${completedItems} OF ${queue.length} DOWNLOADED)`;
          progressText.textContent = cancelMsg;
          appendHudLog("ABORT", `HALTED // ${completedItems}/${queue.length} SAVED`);
          syncMinimizedPill(`ABORTED // ${completedItems}/${queue.length} SAVED ↗`, batchState.progressPct);
        } else {
          const summary =
            failedCells > 0
              ? `COMPLETE // ${downloadedCount} SAVED (${failedCells} EMPTY)`
              : `COMPLETE // ${downloadedCount} PDF(S) SAVED`;
          progressText.textContent = summary;
          appendHudLog("DONE", summary);
          syncMinimizedPill(`${summary} ↗`, 100);
        }
      } finally {
        batchState.downloading = false;
        isBatchResolving = false;
        batchAbortController = null;
        updateBatchFooter();
        renderListItems(false);

        setTimeout(() => {
          if (batchState.downloading) return;
          batchState.progressPct = 0;
          batchState.progressLabel = "";
          batchState.itemStatuses.clear();
          if (!batchState.expanded) {
            renderBatchDrawer();
            return;
          }
          progressWrap.style.display = "none";
          setMeterProgress(0, 0, "SCANNING... 0%");
          renderListItems(false);
        }, 2500);
      }
    });

    const signatureBar = document.createElement("div");
    signatureBar.className = "pesu-batch-signature";
    const sigLead = document.createElement("span");
    sigLead.textContent = "SYS.ASTR // MADE BY ";
    const sigBrand = document.createElement("span");
    sigBrand.className = "pesu-batch-signature-brand";
    sigBrand.textContent = "RON4N";
    signatureBar.appendChild(sigLead);
    signatureBar.appendChild(sigBrand);

    footerActions.appendChild(downloadBtn);
    footerActions.appendChild(cancelBtn);
    footer.appendChild(progressWrap);
    footer.appendChild(footerActions);
    footer.appendChild(logBox);
    panel.appendChild(footer);
    panel.appendChild(signatureBar);

    drawer.appendChild(panel);
  }

  // ==========================================================================
  // Native ASTR HUD First-Run Tour
  // ==========================================================================

  const TOUR_STORAGE_KEY = "astrTourSeen";
  let tourActive = false;

  function hasSeenTour() {
    return new Promise((resolve) => {
      try {
        if (chrome.storage && chrome.storage.local) {
          chrome.storage.local.get([TOUR_STORAGE_KEY], (res) => {
            resolve(Boolean(res && res[TOUR_STORAGE_KEY]));
          });
          return;
        }
      } catch {
        // Fallback to localStorage below.
      }
      resolve(window.localStorage.getItem(TOUR_STORAGE_KEY) === "1");
    });
  }

  function markTourSeen() {
    try {
      if (chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ [TOUR_STORAGE_KEY]: true });
      }
    } catch {
      // Ignore storage errors.
    }
    try {
      window.localStorage.setItem(TOUR_STORAGE_KEY, "1");
    } catch {
      // Ignore localStorage errors.
    }
  }

  function cleanupAstrTour() {
    tourActive = false;
    const spotlight = document.getElementById("pesu-tour-spotlight");
    const popover = document.getElementById("pesu-tour-popover");
    if (spotlight) spotlight.remove();
    if (popover) popover.remove();
  }

  function startAstrTour(force = false) {
    if (!IS_TOP || tourActive || batchState.items.length === 0) return;

    if (!batchState.expanded) {
      batchState.expanded = true;
      renderBatchDrawer();
    }

    const steps = [
      {
        selector: ".pesu-batch-chips",
        title: "01 // CATEGORY FILTER",
        body: "Filter by SLIDES, NOTES, ASSIGNMENTS, QB, or QA. You can select multiple categories at once."
      },
      {
        selector: ".pesu-batch-list",
        title: "02 // TARGET QUEUE",
        body: "Arm or disarm individual topics. Each row displays its file count and live extraction status."
      },
      {
        selector: ".pesu-batch-download-btn",
        title: "03 // EXECUTE & ABORT",
        body: "Click EXECUTE BATCH to download all armed PDFs in the background without leaving this page. Use ABORT anytime to halt."
      },
      {
        selector: ".pesu-batch-close",
        title: "04 // STEALTH MINIMIZE",
        body: "Minimize anytime—even mid-download—to track live progress. When idle, the badge shrinks to ASTR."
      }
    ];

    tourActive = true;
    let stepIdx = 0;

    const spotlight = document.createElement("div");
    spotlight.id = "pesu-tour-spotlight";

    const popover = document.createElement("div");
    popover.id = "pesu-tour-popover";

    const header = document.createElement("div");
    header.className = "pesu-tour-header";
    const headerTitle = document.createElement("span");
    const stepBadge = document.createElement("span");
    stepBadge.className = "pesu-tour-step-badge";
    header.appendChild(headerTitle);
    header.appendChild(stepBadge);

    const body = document.createElement("div");
    body.className = "pesu-tour-body";

    const footer = document.createElement("div");
    footer.className = "pesu-tour-footer";

    const skipBtn = document.createElement("button");
    skipBtn.type = "button";
    skipBtn.className = "pesu-tour-btn";
    skipBtn.textContent = "SKIP";

    const nav = document.createElement("div");
    nav.className = "pesu-tour-nav";

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "pesu-tour-btn";
    prevBtn.textContent = "BACK";

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "pesu-tour-btn pesu-tour-btn-primary";

    nav.appendChild(prevBtn);
    nav.appendChild(nextBtn);
    footer.appendChild(skipBtn);
    footer.appendChild(nav);

    popover.appendChild(header);
    popover.appendChild(body);
    popover.appendChild(footer);

    (document.body || document.documentElement).appendChild(spotlight);
    (document.body || document.documentElement).appendChild(popover);

    function finishTour() {
      cleanupAstrTour();
      markTourSeen();
      if (!force) {
        // Leave drawer open after first tour so user can immediately use it.
      }
    }

    function renderStep() {
      const step = steps[stepIdx];
      const target = document.querySelector(step.selector);
      if (!target) {
        finishTour();
        return;
      }

      const rect = target.getBoundingClientRect();
      const pad = 4;
      spotlight.style.top = `${Math.max(4, rect.top - pad)}px`;
      spotlight.style.left = `${Math.max(4, rect.left - pad)}px`;
      spotlight.style.width = `${rect.width + pad * 2}px`;
      spotlight.style.height = `${rect.height + pad * 2}px`;

      headerTitle.textContent = step.title;
      stepBadge.textContent = `[${stepIdx + 1}/${steps.length}]`;
      body.textContent = step.body;

      prevBtn.style.display = stepIdx === 0 ? "none" : "inline-block";
      nextBtn.textContent = stepIdx === steps.length - 1 ? "FINISH ✓" : "NEXT ↗";

      const popRect = popover.getBoundingClientRect();
      const popWidth = popRect.width || 290;
      const popHeight = popRect.height || 150;
      const leftPos = Math.max(12, rect.left - popWidth - 14);
      const topPos = Math.min(
        window.innerHeight - popHeight - 12,
        Math.max(12, rect.top + rect.height / 2 - popHeight / 2)
      );

      popover.style.left = `${leftPos}px`;
      popover.style.top = `${topPos}px`;
    }

    skipBtn.addEventListener("click", finishTour);
    prevBtn.addEventListener("click", () => {
      if (stepIdx > 0) {
        stepIdx--;
        renderStep();
      }
    });
    nextBtn.addEventListener("click", () => {
      if (stepIdx < steps.length - 1) {
        stepIdx++;
        renderStep();
      } else {
        finishTour();
      }
    });

    renderStep();
  }

  /**
   * Debounced scan for the Course Units table so dynamic tab switches update the batch drawer.
   */
  function scheduleBatchTableScan() {
    if (!IS_TOP || batchState.downloading) return;
    if (batchScanTimer) clearTimeout(batchScanTimer);
    batchScanTimer = setTimeout(() => {
      const items = parseCourseUnitsTable();
      const signature = items.map((i) => i.id).join("|");
      if (signature === lastBatchSignature) return;

      lastBatchSignature = signature;
      batchState.items = items;
      if (items.length > 0) {
        dismissToast(true);
      }

      const catCounts = new Map();
      for (const item of items) {
        catCounts.set(item.category, (catCounts.get(item.category) || 0) + 1);
      }
      batchState.categories = Array.from(catCounts.entries()).map(([name, count]) => ({
        name,
        count
      }));
      batchState.activeCategories.clear();
      batchState.selectedIds = new Set(items.map((i) => i.id));

      renderBatchDrawer();

      if (items.length > 0) {
        hasSeenTour().then((seen) => {
          if (!seen && !tourActive && !batchState.downloading && batchState.items.length > 0) {
            setTimeout(() => startAstrTour(false), 500);
          }
        });
      }
    }, 250);
  }

  // Initial scan on load + MutationObserver for dynamic AJAX slide updates.
  function initObserver() {
    watchIframeLoads(document);
    if (IS_TOP && isExcludedTabActive()) {
      lastDetectedUrl = null;
      dismissToast(true);
    } else {
      const initial = scanForPdfElement(document);
      if (initial) {
        handleDetectedUrl(initial.url, initial.element);
      }
    }
    scheduleBatchTableScan();

    if (!document.body) return;

    const observer = new MutationObserver((mutations) => {
      if (IS_TOP && isExcludedTabActive()) {
        lastDetectedUrl = null;
        dismissToast(true);
        scheduleBatchTableScan();
        return;
      }

      let shouldScanBatch = false;
      for (const mutation of mutations) {
        if (mutation.target && (mutation.target.closest?.(`#${BATCH_DRAWER_ID}`) || mutation.target.closest?.(`#${TOAST_ID}`))) {
          continue;
        }
        if (mutation.type === "attributes") {
          watchIframeLoads(mutation.target);
          const matchedUrl = extractMatchingUrl(mutation.target);
          if (matchedUrl) {
            handleDetectedUrl(matchedUrl, mutation.target);
          }
        } else if (mutation.type === "childList") {
          shouldScanBatch = true;
          for (const node of mutation.addedNodes) {
            watchIframeLoads(node);
            const matched = scanForPdfElement(node);
            if (matched) {
              handleDetectedUrl(matched.url, matched.element);
            }
          }
        }
      }
      if (shouldScanBatch) {
        scheduleBatchTableScan();
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "data"]
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initObserver, { once: true });
  } else {
    initObserver();
  }
})();

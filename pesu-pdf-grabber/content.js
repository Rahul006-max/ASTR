(() => {
  const MSG_SOURCE = "PESU_PDF_GRABBER";
  const URL_PATTERN = /(\.pdf\b|blob:|download|getSlide|viewer)/i;
  const IGNORED_LABEL_PATTERN =
    /^(slides?|notes?|av\s*summary|live\s*videos?|forums?|assignments?|qb|qa|faqs?|mcqs?|references?|pesu(\s*academy)?|home|dashboard|pdf|viewer|download|loading\.{0,3})$/i;
  const TOAST_ID = "pesu-pdf-toast";
  const IS_TOP = window === window.top;

  let lastDetectedUrl = null;
  let activePdfUrl = null;
  let activeSourceFrame = null;
  let activeIframeElement = null;
  let hideTimer = null;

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
      return;
    }

    existing.classList.add("pesu-toast-hiding");
    setTimeout(() => {
      existing.remove();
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
    if (!IS_TOP) return;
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

    const badge = document.createElement("span");
    badge.className = "pesu-toast-badge";
    badge.textContent = "Slide Deck Detected";

    const title = document.createElement("p");
    title.className = "pesu-toast-title";
    title.title = slideTitle;
    title.textContent = slideTitle;

    meta.appendChild(badge);
    meta.appendChild(title);

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "pesu-toast-dismiss";
    dismissBtn.setAttribute("aria-label", "Dismiss");
    dismissBtn.title = "Dismiss";
    dismissBtn.textContent = "×";
    dismissBtn.addEventListener("click", () => dismissToast(false));

    header.appendChild(meta);
    header.appendChild(dismissBtn);

    const actions = document.createElement("div");
    actions.className = "pesu-toast-actions";

    const downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.className = "pesu-toast-download";
    downloadBtn.textContent = "Download PDF";

    downloadBtn.addEventListener("click", async () => {
      if (downloadBtn.disabled) return;
      downloadBtn.disabled = true;
      downloadBtn.classList.remove("pesu-toast-error", "pesu-toast-saved");
      downloadBtn.textContent = "Downloading...";

      try {
        const currentFilename = getCleanFilename(activeIframeElement);
        const result = await triggerDownloadInOwnerFrame(
          activePdfUrl,
          currentFilename || filename,
          activeSourceFrame
        );

        if (result && result.ok) {
          downloadBtn.classList.add("pesu-toast-saved");
          downloadBtn.textContent = "Saved!";
          hideTimer = setTimeout(() => dismissToast(false), 1800);
        } else {
          throw new Error((result && result.error) || "Download failed.");
        }
      } catch (err) {
        console.error("[PESU-PDF]", err);
        downloadBtn.classList.add("pesu-toast-error");
        downloadBtn.textContent = "Failed — Retry";
        downloadBtn.disabled = false;
      }
    });

    actions.appendChild(downloadBtn);
    toast.appendChild(header);
    toast.appendChild(actions);

    (document.body || document.documentElement).appendChild(toast);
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
   * Handle a newly detected PDF URL in either top or child frame.
   */
  function handleDetectedUrl(pdfUrl, iframeElement = null) {
    if (!pdfUrl) return;
    if (IS_TOP) {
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

  // Initial scan on load + MutationObserver for dynamic AJAX slide updates.
  function initObserver() {
    watchIframeLoads(document);
    const initial = scanForPdfElement(document);
    if (initial) {
      handleDetectedUrl(initial.url, initial.element);
    }

    if (!document.body) return;

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === "attributes") {
          watchIframeLoads(mutation.target);
          const matchedUrl = extractMatchingUrl(mutation.target);
          if (matchedUrl) {
            handleDetectedUrl(matchedUrl, mutation.target);
            return;
          }
        } else if (mutation.type === "childList") {
          for (const node of mutation.addedNodes) {
            watchIframeLoads(node);
            const matched = scanForPdfElement(node);
            if (matched) {
              handleDetectedUrl(matched.url, matched.element);
              return;
            }
          }
        }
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

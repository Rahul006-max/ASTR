function isPesuAcademySender(sender) {
  const senderUrl = (sender && (sender.url || (sender.tab && sender.tab.url))) || "";
  return /^https:\/\/([a-z0-9-]+\.)?pesuacademy\.com(\/|$)/i.test(senderUrl);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !isPesuAcademySender(sender)) {
    return false;
  }

  if (message.action === "DOWNLOAD_PDF") {
    const { url, filename } = message;
    if (!url) {
      const err = new Error("Missing PDF URL.");
      console.error("[PESU-PDF]", err);
      sendResponse({ ok: false, error: err.message });
      return false;
    }

    chrome.downloads.download(
      {
        url,
        filename: filename || "PESU_Slides.pdf",
        saveAs: false
      },
      (downloadId) => {
        if (chrome.runtime.lastError || !downloadId) {
          const errorMsg =
            (chrome.runtime.lastError && chrome.runtime.lastError.message) ||
            "Download failed to start.";
          console.error("[PESU-PDF]", errorMsg);
          sendResponse({ ok: false, error: errorMsg });
          return;
        }
        sendResponse({ ok: true });
      }
    );

    // Keep the message channel open for the async downloads.download callback.
    return true;
  }

  if (message.action === "MAIN_WORLD_CLICK") {
    const tabId = sender && sender.tab && sender.tab.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "Missing sender tabId for MAIN_WORLD_CLICK." });
      return false;
    }

    chrome.scripting.executeScript(
      {
        target: { tabId },
        world: "MAIN",
        func: (selector) => {
          const el = document.querySelector(selector);
          if (!el) return { ok: false, error: `Element not found: ${selector}` };
          el.click();
          return { ok: true };
        },
        args: [message.selector]
      },
      (results) => {
        if (chrome.runtime.lastError) {
          const errorMsg = chrome.runtime.lastError.message || "executeScript failed.";
          console.error("[PESU-BATCH]", errorMsg);
          sendResponse({ ok: false, error: errorMsg });
          return;
        }
        const first = results && results[0] && results[0].result;
        sendResponse(first || { ok: false, error: "No result from MAIN world click." });
      }
    );

    return true;
  }

  if (message.action === "MAIN_WORLD_HOOK_XHR") {
    const tabId = sender && sender.tab && sender.tab.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "Missing sender tabId for MAIN_WORLD_HOOK_XHR." });
      return false;
    }

    chrome.scripting.executeScript(
      {
        target: { tabId },
        world: "MAIN",
        func: () => {
          if (window.__pesuXhrHooked) {
            return { ok: true, alreadyHooked: true };
          }
          window.__pesuXhrHooked = true;

          const origOpen = XMLHttpRequest.prototype.open;
          const origSend = XMLHttpRequest.prototype.send;

          XMLHttpRequest.prototype.open = function (method, url) {
            this.__pesuUrl = typeof url === "string" ? url : String(url || "");
            return origOpen.apply(this, arguments);
          };

          XMLHttpRequest.prototype.send = function () {
            const xhr = this;
            if (xhr.__pesuUrl && xhr.__pesuUrl.indexOf("studentProfilePESUAdmin") !== -1) {
              xhr.addEventListener("load", function () {
                try {
                  const text = typeof xhr.responseText === "string" ? xhr.responseText : "";
                  if (
                    text.indexOf("downloadslidecoursedoc") !== -1 ||
                    text.indexOf("courseUnitClassId") !== -1 ||
                    text.indexOf("contentType") !== -1
                  ) {
                    window.dispatchEvent(
                      new CustomEvent("PESU_XHR_HTML", {
                        detail: { url: xhr.__pesuUrl, responseText: text }
                      })
                    );
                  }
                } catch {
                  // Ignore non-text XHR responses.
                }
              });
            }
            return origSend.apply(this, arguments);
          };

          return { ok: true, alreadyHooked: false };
        }
      },
      (results) => {
        if (chrome.runtime.lastError) {
          const errorMsg = chrome.runtime.lastError.message || "MAIN_WORLD_HOOK_XHR failed.";
          console.error("[PESU-BATCH]", errorMsg);
          sendResponse({ ok: false, error: errorMsg });
          return;
        }
        const first = results && results[0] && results[0].result;
        sendResponse(first || { ok: false, error: "No result from MAIN_WORLD_HOOK_XHR." });
      }
    );

    return true;
  }

  if (message.action === "MAIN_WORLD_INSPECT") {
    const tabId = sender && sender.tab && sender.tab.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "Missing sender tabId for MAIN_WORLD_INSPECT." });
      return false;
    }

    chrome.scripting.executeScript(
      {
        target: { tabId },
        world: "MAIN",
        func: () => {
          const csrfMeta = document.querySelector('meta[name="_csrf"], meta[name="csrf-token"]');
          const csrfInput = document.querySelector('input[name="_csrf"]');
          const csrfToken =
            (csrfMeta && csrfMeta.getAttribute("content")) ||
            (csrfInput && csrfInput.value) ||
            "";

          const fnSource =
            typeof window.handleclasscoursecontentunit === "function"
              ? window.handleclasscoursecontentunit.toString()
              : "";

          const menuIdInput = document.querySelector('input[name="menuId"], #menuId');
          const rawMenuId =
            typeof window.menuId === "string" || typeof window.menuId === "number"
              ? String(window.menuId)
              : (menuIdInput && menuIdInput.value) || "";
          const safeMenuId = rawMenuId === "[object HTMLCollection]" ? "" : rawMenuId;

          const subTypeEl = document.getElementById("subType");
          const rawSubType = subTypeEl && typeof subTypeEl.value === "string" ? subTypeEl.value : "";
          const safeSubType = rawSubType === "[object HTMLCollection]" ? "" : rawSubType;

          const ctrlMatch = fnSource.match(/controllerMode\s*[=:]\s*['"]?(\d+)['"]?/i);

          return {
            ok: true,
            csrfToken,
            menuId: safeMenuId,
            subType: safeSubType,
            controllerMode: (ctrlMatch && ctrlMatch[1]) || "6403",
            fnSource
          };
        }
      },
      (results) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        const first = results && results[0] && results[0].result;
        sendResponse(first || { ok: false });
      }
    );

    return true;
  }

  return false;
});

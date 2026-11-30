chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.action !== "DOWNLOAD_PDF") {
    return false;
  }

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
});

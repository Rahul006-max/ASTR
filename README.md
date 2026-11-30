# PESU Auto Slide Downloader

A lightweight Manifest V3 browser extension for **Chrome** and **Brave** that automatically detects embedded slide decks and PDF viewers on `https://www.pesuacademy.com/*` and displays a floating one-click **Download PDF** popup.

## Features
- **Zero external dependencies** — pure JavaScript, CSS, and Manifest V3 APIs.
- **Dynamic AJAX detection** — uses a `MutationObserver` to catch slides loaded dynamically without full page reloads, including nested `<iframe>`, `<embed>`, and `<object>` viewers.
- **Blob & authenticated stream support** — fetches `blob:` and same-origin authenticated PDF streams directly in the page's frame context before saving.
- **Smart topic naming** — extracts the active topic/slide title from PESU Academy's breadcrumb or heading as the downloaded `.pdf` filename.
- **Duplicate prevention** — triggers once per unique slide deck and re-triggers when you switch to a new topic.

## Installation (Brave / Chrome)

1. Open your browser and navigate to the extensions page:
   - **Brave:** `brave://extensions`
   - **Chrome:** `chrome://extensions`
2. Enable **Developer mode** using the toggle in the top-right corner.
3. Click **Load unpacked**.
4. Select the `pesu-pdf-grabber` folder.
5. Open [PESU Academy](https://www.pesuacademy.com/) and navigate to any course slide deck or PDF. A floating **Download PDF** card will appear in the bottom-right corner.

## Files
- `manifest.json` — Manifest V3 configuration, permissions, and content script registration.
- `content.js` — `MutationObserver` detection, cross-frame messaging, floating toast UI, and blob/stream fetching.
- `styles.css` — Styling and slide-in animation for `#pesu-pdf-toast`.
- `background.js` — Service worker handling `chrome.downloads.download`.

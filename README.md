```text
+==============================================================================+
| SYS.ASTR // PESU UNIT EXTRACTOR                            MADE BY RON4N     |
+==============================================================================+
```

<div align="center">

<img src="assets/logo.png" alt="ASTR // PESU Unit Extractor" width="180" />

<h3>SYS.ASTR // PESU UNIT EXTRACTOR</h3>
<p><code>STEALTH BATCH PDF EXTRACTOR &amp; TELEMETRY DOWNLOADER FOR PESU ACADEMY</code></p>

![Manifest V3](https://img.shields.io/badge/MANIFEST-V3-0B0C0E?style=flat-square&labelColor=121417&color=5CE1B8)
![Browser Support](https://img.shields.io/badge/BROWSER-CHROME%20%7C%20BRAVE%20%7C%20EDGE-0B0C0E?style=flat-square&labelColor=121417&color=5CE1B8)
![Idle Footprint](https://img.shields.io/badge/ZERO-IDLE%20RAM-0B0C0E?style=flat-square&labelColor=121417&color=5CE1B8)
![Author](https://img.shields.io/badge/MADE%20BY-RON4N-0B0C0E?style=flat-square&labelColor=121417&color=5CE1B8)

</div>

---

## `[01] OVERVIEW & TELEMETRY BRIEF`

**ASTR** (`ASTR // PESU Unit Extractor`) is a zero-dependency Manifest V3 browser extension built for **PESU Academy** (`https://www.pesuacademy.com/*`). It eliminates manual click-throughs across nested course unit tabs by:

- Automatically detecting embedded PDF viewers and signed cloud document streams on single-topic pages.
- Indexing the **Course Units** syllabus table and replaying `studentProfilePESUAdmin` AJAX requests in the background without navigating away from the unit overview.
- Rendering a sharp, GPU-composited **Dark Telemetry / Aerospace HUD** (`#0B0C0E` obsidian surface, `#5CE1B8` cyan-mint telemetry accents) directly over the active tab.

---

## `[02] CORE CAPABILITIES`

| MODULE | CAPABILITY | DESCRIPTION |
| :--- | :--- | :--- |
| `01` | **Silent Batch Extractor** | Reads each table cell's `handleclasscoursecontentunit` arguments and replays authenticated `GET` requests (`credentials: "include"`) without leaving the Course Units table. |
| `02` | **Category Filter Matrix** | Restricts scanning strictly to document tabs (`SLIDES`, `NOTES`, `ASSIGNMENTS`, `QB`, `QA`) and excludes `MCQs`, `AV Summary`, `Live Videos`, `Forums`, `FAQs`, and `References`. |
| `03` | **Single-Target Lock** | Watches dynamic AJAX DOM updates via `MutationObserver` and renders `#pesu-pdf-toast` (`ASTR // TARGET LOCKED`) whenever an individual PDF/slide frame is opened. |
| `04` | **Abort & Queue Control** | Processes items strictly sequentially with a live `24`-segment progress meter, per-row status badges (`QUEUED`, `EXTRACTING`, `SAVED`, `NO FILE`, `FAILED`, `ABORTED`), and an instant `[ ABORT ]` `AbortController` kill switch. |
| `05` | **Auto-Filename Sanitizer** | Formats batch downloads as `<Category> - <Topic> - <LinkTitle>.pdf` and single-viewer downloads from the slide header, stripping OS-illegal characters (`\/:*?"<>|`). |
| `06` | **Zero-Bloat Telemetry UI** | Pure vanilla JS/CSS (`border-radius: 0px`, monospace typography, `cubic-bezier(0.16, 1, 0.3, 1)` GPU transitions, zero `backdrop-filter: blur()`) with zero external libraries. |

---

## `[03] ARCHITECTURE & EXTRACTION PIPELINE`

### Extraction Pipeline

```text
+------------------------------------------------------------------------------+
| PESU ACADEMY DOM (ISOLATED WORLD :: content.js)                              |
|                                                                              |
|  [Course Units Table] ---> parseCourseUnitsTable()                           |
|         |                    |_ Extracts 5 args from onclick:                |
|         |                       (courseunitid, subjectid, coursecontentid,   |
|         |                        classNo, type)                              |
|         v                                                                    |
|  [MAIN_WORLD_INSPECT] ---> background.js (chrome.scripting.executeScript)    |
|         |                    |_ Reads _csrf, window.menuId, #subType, FN_SRC |
|         v                                                                    |
|  [Background GET Replay] -> /Academy/s/studentProfilePESUAdmin               |
|         |                    |_ controllerMode=6403, actionType=44 / 60      |
|         |                    |_ Verifies #contentType === item.type          |
|         v                                                                    |
|  [DOMParser Extraction] --> .link-preview a[onclick*="loadIframe"]           |
|         |                    |_ Strips #view=... hash                        |
|         v                                                                    |
|  [DOWNLOAD_PDF IPC] ------> background.js -> chrome.downloads.download()     |
+------------------------------------------------------------------------------+
```

### Repository File Tree

```text
ASTR/
├── assets/
│   └── logo.png          # High-resolution ASTR HUD emblem (512x512)
├── icons/
│   ├── icon16.png        # Toolbar / favicon size (16x16)
│   ├── icon48.png        # Extensions management card icon (48x48)
│   └── icon128.png       # Chrome Web Store / high-DPI icon (128x128)
├── background.js         # MV3 service worker: downloads API + MAIN-world inspection
├── content.js            # DOM observer, batch HUD drawer, XHR replay & single-PDF toast
├── manifest.json         # Manifest V3 configuration & permissions
├── styles.css            # Dark Telemetry / Aerospace HUD stylesheet
└── README.md             # System telemetry & setup documentation
```

### `handleclasscoursecontentunit` Parameter Mapping (`controllerMode: 6403`, `actionType: 44`)

| ARG INDEX | PARAMETER | SOURCE IN `onclick` | PURPOSE |
| :--- | :--- | :--- | :--- |
| `arg[0]` | `courseunitid` | 1st string argument | Unit class UUID (e.g. `a7644efa-c6d1-42ab-b787-0a2a3d96fb26`) |
| `arg[1]` | `subjectid` | 2nd string argument | Course / subject numeric ID (e.g. `22490`) |
| `arg[2]` | `coursecontentid` | 3rd string argument | Topic / unit numeric ID (e.g. `68865`) |
| `arg[3]` | `classNo` | 4th string argument | Class / row index (e.g. `'3'`) |
| `arg[4]` | `type` | 5th numeric argument | Resource category ID (`2` = Slides, `3` = Notes, `5` = QB) |

---

## `[04] INSTALLATION (LOAD UNPACKED)`

1. Clone or download the repository (`Rahul006-max/ASTR`):
   ```bash
   git clone https://github.com/Rahul006-max/ASTR.git
   ```
2. Open your Chromium browser's extensions page:
   - **Chrome:** `chrome://extensions`
   - **Brave:** `brave://extensions`
   - **Edge:** `edge://extensions`
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the root `ASTR/` folder (the directory containing `manifest.json`).
5. Pin **ASTR // PESU Unit Extractor** to the toolbar and refresh any open PESU Academy tab.

---

## `[05] OPERATIONAL WORKFLOW`

### Batch Mode (Course Units Table)
1. Navigate to any course's **Units** syllabus table on PESU Academy.
2. Click the bottom-right HUD trigger bar: `ASTR // N RESOURCES DETECTED ↗`.
3. Filter by one or more category chips (`SLIDES`, `NOTES`, `ASSIGNMENTS`, `QB`, `QA`) to combine categories; select `ALL` to clear the filter. Check any number of topics directly, or use `[ SELECT ALL ]` for every visible topic. Use the minus button to minimize the drawer to its trigger.
4. Click `[ EXECUTE BATCH (N) ]`. ASTR replays each cell's `studentProfilePESUAdmin` request sequentially, verifies `#contentType`, and downloads all matching `downloadslidecoursedoc` PDFs.
5. Click `[ ABORT ]` at any time to immediately cancel in-flight requests and halt the queue.

### Single-Viewer Mode
1. Open any individual slide deck, note, or question bank viewer on PESU Academy.
2. When `#pesu-pdf-toast` (`ASTR // TARGET LOCKED`) appears in the bottom-right corner, click `[ DOWNLOAD PDF ↗ ]` to save the file directly.

---

## `[06] PERFORMANCE & SECURITY PROFILE`

- **Zero Idle Overhead:** `background.js` runs as an event-driven Manifest V3 service worker; `content.js` activates exclusively on `https://www.pesuacademy.com/*`.
- **Authenticated Without Credential Storage:** Uses the browser's active PESU Academy session cookies (`credentials: "include"`) and page CSRF token; no passwords or tokens are ever stored or transmitted externally.
- **CORS-Safe Downloads:** Cross-origin cloud storage / CDN signed PDF URLs are dispatched through `chrome.downloads.download` in `background.js`.
- **60fps Low-Spec Rendering:** Animations use GPU-composited `transform` and `opacity` transitions (`220ms cubic-bezier(0.16, 1, 0.3, 1)`) without `backdrop-filter: blur()`.

---

## `[07] DISCLAIMER`

This tool is intended strictly for personal academic convenience by authorized PESU Academy students to archive their own course materials for offline study. Respect your institution's academic policies and copyright notices.

---

```text
+==============================================================================+
| SYS.ASTR // BUILT FOR PESU ACADEMY — MADE BY RON4N                           |
+==============================================================================+
```

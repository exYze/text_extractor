# Text Extract

A Chrome / Edge extension that saves the text of web pages and ebooks. It turns
ebook pages by itself, and reads picture-only pages with OCR. Everything runs on
your computer; nothing is uploaded.

## Install

1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension` folder. Keep the folder where it is.
4. Pin the icon to the toolbar.

## Use

- **Ebook:** open the book at the page to start from, click the icon, **Start capture**.
  Leave the book's tab in front (it can be in its own window). Capture pauses if you switch tabs.
- **Web page:** click the icon, **Save this web page**. For endless feeds use **Start capture**, which scrolls.
- **Pages not turning?** **Pick next button**, then click the reader's next arrow. Or choose a key under Settings, "Turn pages with".
- **Menus in the text?** **Pick text area**, then click the text or drag a box around it. Picks are remembered per site.
- **Text scrambled?** Set "Read text by" to OCR only.
- **Library** keeps everything you saved: fix text page by page, rename, export `.txt` or `.md`, delete.

## Limits

- OCR is English only.
- The browser's built-in PDF viewer does not let extensions turn its pages.
- Some DRM-protected readers show up black in screenshots; those cannot be read.

## Development

`extension/` is plain JavaScript with no build step.

    npm install
    npm run vendor    # refresh bundled OCR engine, models and Readability
    npm test          # end-to-end tests in Chromium
    BROWSER=chrome node test/permissions.mjs    # shipped build in installed Chrome (or msedge)

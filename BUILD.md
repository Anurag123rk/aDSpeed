# Building AdSpeed

These are the build instructions for addons.mozilla.org reviewers. The add-on has **no build step in the usual sense**. Nothing is transpiled, bundled, minified or generated: every file in the package is hand-written source, copied unchanged.

## Requirements

- **Operating system:** any (Windows 10/11, macOS or Linux).
- **Python 3.8 or newer**, standard library only. Install it from https://www.python.org/downloads/ (on Windows, tick "Add python.exe to PATH"), or on Linux with `sudo apt install python3`. Check it with `python --version`.
- No node, npm or other tools are needed to build.

## Steps

1. Unzip the source archive, or `git clone https://github.com/Anurag123rk/aDSpeed.git`, and open a terminal in that folder.
2. Run:
   ```
   python build.py
   ```
   (Use `python3 build.py` on macOS or Linux.)
3. The package is written to `dist/AdSpeed-<version>.zip`. Its files are byte-for-byte the same as the files in the source folder, apart from line endings normalized to LF.

## What `build.py` does

It reads the version from `manifest.json` and zips these 13 files unchanged: `manifest.json`, `background.js`, `content.js`, `styles.css`, `popup.html`, `popup.css`, `popup.js`, `README.md`, and the five files in `icons/`.

## Files not in the package

- `tools/make_icons.py` drew the PNG icons once. It uses the Python standard library only, and running it again gives identical icons. It is not needed to build.
- `tools/test/` is an offline test harness. Running it needs Node 22+ and Google Chrome.
- `store/` holds the listing text and screenshots.

"""Build the AdSpeed add-on package.

Copies the extension files, unchanged, into dist/AdSpeed-<version>.zip.
There is no transpiling, bundling or minifying: the packaged files ARE the source.

Requirements: Python 3.8 or newer, standard library only. Any OS.
Usage:        python build.py
"""
import json
import os
import zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))

# Exactly the files that ship in the add-on, in this order.
FILES = [
    'manifest.json', 'background.js', 'content.js', 'styles.css',
    'popup.html', 'popup.css', 'popup.js', 'README.md',
    'icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png', 'icons/icon.svg',
]


def main():
    with open(os.path.join(ROOT, 'manifest.json'), encoding='utf-8') as f:
        version = json.load(f)['version']
    out_dir = os.path.join(ROOT, 'dist')
    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, f'AdSpeed-{version}.zip')
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
        for rel in FILES:
            path = os.path.join(ROOT, *rel.split('/'))
            with open(path, 'rb') as src:
                data = src.read()
            # Normalize CRLF -> LF in text files so a Windows git checkout builds the same bytes.
            if not rel.endswith('.png'):
                data = data.replace(b'\r\n', b'\n')
            # Fixed timestamp so repeated builds are byte-identical.
            info = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data)
    print(out)


if __name__ == '__main__':
    main()

#!/bin/bash
# Faithful Upscale - installer for macOS. Double-click to run.
# Copies the panel into your personal Adobe extensions folder and lets
# Premiere Pro load it. Nothing outside your user account is changed.
set -e
cd "$(dirname "$0")"

DEST="$HOME/Library/Application Support/Adobe/CEP/extensions/com.faithfulupscale.panel"

if [ ! -f "extension/CSXS/manifest.xml" ]; then
  echo "The 'extension' folder is missing. Keep this installer next to it and try again."
  exit 1
fi

mkdir -p "$(dirname "$DEST")"
rm -rf "$DEST"
cp -R "extension" "$DEST"

# Premiere only loads extensions that are not from the Adobe store when this
# setting is on. It is set for every version of Adobe's extension system.
for v in 9 10 11 12 13 14 15 16; do
  defaults write "com.adobe.CSXS.$v" PlayerDebugMode 1
done
killall -u "$USER" cfprefsd 2>/dev/null || true

echo ""
echo "Faithful Upscale is installed."
echo ""
echo "  1. Quit Premiere Pro if it is open, then start it again."
echo "  2. Choose Window > Extensions > Faithful Upscale."
echo ""
if ! command -v ffmpeg >/dev/null 2>&1 && [ ! -x /opt/homebrew/bin/ffmpeg ] && [ ! -x /usr/local/bin/ffmpeg ]; then
  echo "One more thing: ffmpeg was not found. The panel will show you how to get it."
  echo ""
fi

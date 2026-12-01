#!/bin/bash
# Faithful Upscale - removes the panel from macOS. Double-click to run.
DEST="$HOME/Library/Application Support/Adobe/CEP/extensions/com.faithfulupscale.panel"
rm -rf "$DEST"
echo "Faithful Upscale has been removed. Restart Premiere Pro."

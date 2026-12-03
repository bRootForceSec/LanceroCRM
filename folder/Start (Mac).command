#!/bin/bash
# Starts LanceroCRM from this folder and opens it in your browser. Keep this window open while you use it.
cd "$(dirname "$0")" || exit 1
here="$(pwd)"
case "$(uname -m)" in
  arm64) runtime=mac-arm64 ;;
  *) runtime=mac-x64 ;;
esac
printf '\033]0;LanceroCRM\007'
node="$here/Program/runtime/$runtime/node"
if [ ! -x "$node" ]; then
  echo "Can't find the CRM's program files in $here/Program."
  echo "Unzip the whole LanceroCRM folder first, then double-click this file again."
  exit 1
fi
MPCRM_FOLDER=1 MPCRM_DATA_DIR="$here/Data" "$node" "$here/Program/app/dist/server/main.js"
echo
echo "LanceroCRM has stopped. You can close this window."

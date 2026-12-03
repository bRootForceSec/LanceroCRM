#!/bin/sh
# Starts LanceroCRM from this folder and opens it in your browser. Keep this terminal open while you use it.
# From a terminal: sh "Start (Linux).sh". In a file manager, allow it to run as a program, then double-click it.
cd "$(dirname "$0")" || exit 1
here="$(pwd)"
case "$(uname -m)" in
  x86_64|amd64) runtime=linux-x64 ;;
  *) echo "LanceroCRM's folder only has the Linux program for 64-bit Intel and AMD computers ($(uname -m) here)."; exit 1 ;;
esac
node="$here/Program/runtime/$runtime/node"
if [ ! -x "$node" ]; then
  echo "Can't find the CRM's program files in $here/Program."
  echo "Unzip the whole LanceroCRM folder first, then run this file again."
  exit 1
fi
MPCRM_FOLDER=1 MPCRM_DATA_DIR="$here/Data" "$node" "$here/Program/app/dist/server/main.js"
echo
echo "LanceroCRM has stopped."

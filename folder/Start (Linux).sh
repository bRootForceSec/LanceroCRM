#!/bin/sh
# Starts LanceroCRM from this folder and opens it in your browser. Keep this terminal open while you use it.
# From a terminal: sh "Start (Linux).sh". In a file manager, allow it to run as a program, then double-click it.
cd "$(dirname "$0")" || exit 1
here="$(pwd)"
case "$(uname -m)" in
  x86_64|amd64) runtime=linux-x64 ;;
  *) echo "LanceroCRM's folder only has the Linux program for 64-bit Intel and AMD computers ($(uname -m) here)."; exit 1 ;;
esac
while :; do
  # An update the CRM downloaded goes in now, while nothing in Program is running. The old Program is kept.
  if [ -f Program-next/READY ]; then
    rm -rf Program-prev
    if mv Program Program-prev; then
      if mv Program-next Program; then mv Program/READY Program/UPDATED; else mv Program-prev Program; fi
    fi
  fi
  node="$here/Program/runtime/$runtime/node"
  if [ ! -x "$node" ]; then
    echo "Can't find the CRM's program files in $here/Program."
    echo "Unzip the whole LanceroCRM folder first, then run this file again."
    exit 1
  fi
  MPCRM_FOLDER=1 MPCRM_DATA_DIR="$here/Data" "$node" "$here/Program/app/dist/server/main.js"
  code=$?
  # 76: restart (to install an update).
  [ "$code" -eq 76 ] && continue
  # A new version that stopped with an error before it was up: put the one before it back.
  if [ "$code" -ne 0 ] && [ -f Program/UPDATED ] && [ -d Program-prev ]; then
    echo
    echo "The new version didn't start. Going back to the version you had before."
    rm -rf Program-failed
    if mv Program Program-failed && mv Program-prev Program; then
      : > Program/ROLLED_BACK
      continue
    fi
  fi
  break
done
echo
echo "LanceroCRM has stopped."

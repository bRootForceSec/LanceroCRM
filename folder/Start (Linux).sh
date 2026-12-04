#!/bin/sh
# Starts LanceroCRM from this folder and opens it in your browser. Keep its terminal window open while you use it.
# Double-click it in a file manager (it opens a terminal by itself), or from a terminal: sh "Start (Linux).sh".
cd "$(dirname "$0")" || exit 1
here="$(pwd)"
# Double-clicked in a file manager (KDE's Dolphin, Files), this runs with no window, so the CRM would run hidden:
# open a terminal and run this again in it. Its log shows there, and closing it stops the CRM.
if [ ! -t 1 ] && [ -z "$LANCERO_IN_TERMINAL" ] && { [ -n "$DISPLAY" ] || [ -n "$WAYLAND_DISPLAY" ]; }; then
  export LANCERO_IN_TERMINAL=1
  self="$here/Start (Linux).sh"
  for t in konsole gnome-terminal ptyxis kgx xfce4-terminal mate-terminal x-terminal-emulator xterm; do
    command -v "$t" >/dev/null 2>&1 || continue
    case "$t" in
      gnome-terminal|ptyxis|kgx) "$t" -- sh "$self" ;;
      xfce4-terminal|mate-terminal) "$t" -x sh "$self" ;;
      *) "$t" -e sh "$self" ;;
    esac
    exit 0
  done
  msg="LanceroCRM needs a terminal window to run in. Open a terminal in this folder and run: sh \"Start (Linux).sh\""
  if command -v kdialog >/dev/null 2>&1; then kdialog --title LanceroCRM --error "$msg"
  elif command -v zenity >/dev/null 2>&1; then zenity --error --title=LanceroCRM --text="$msg"
  elif command -v notify-send >/dev/null 2>&1; then notify-send LanceroCRM "$msg"
  fi
  exit 1
fi
# The window's title.
[ -t 1 ] && printf '\033]0;LanceroCRM\007'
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
# In a window: keep it open so you can read why (a closed window ends this before it gets here).
if [ -t 0 ] && [ -t 1 ]; then
  printf 'Press Enter to close this window.'
  read -r _
fi

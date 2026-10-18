"""ClipQueue: a queue of videos for TikTok and YouTube. Double-click to start."""
import os
import socket
import sys
import threading
import time
import webbrowser

FROZEN = getattr(sys, "frozen", False)
if not FROZEN:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from server.store import DATA  # noqa: E402

# pythonw and the windowed exe have no console: write to a log file
if sys.stdout is None or not sys.stdout.isatty():
    log = open(os.path.join(DATA, "server.log"), "a", encoding="utf-8", buffering=1)
    sys.stdout = sys.stderr = log

from server.oauth import PORT, BASE  # noqa: E402

hidden = "--hidden" in sys.argv


def running():
    try:
        with socket.create_connection(("127.0.0.1", PORT), timeout=0.5):
            return True
    except OSError:
        return False


if running():
    if not hidden:
        webbrowser.open(BASE + "/")
    sys.exit(0)

print("\n=== start", time.strftime("%Y-%m-%d %H:%M:%S"))
if not hidden:
    threading.Timer(0.8, lambda: webbrowser.open(BASE + "/")).start()

from server.app import serve  # noqa: E402

serve()

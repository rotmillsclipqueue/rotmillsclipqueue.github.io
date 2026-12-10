"""Background queue: YouTube in parallel, TikTok one at a time and on schedule."""
import threading
import time
import datetime as dt
import traceback

from . import youtube, tiktok, oauth
from .store import store

_active = {"youtube": set(), "tiktok": set()}
_cancel = set()
_lock = threading.Lock()


def _ts(iso):
    if not iso:
        return None
    try:
        return dt.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def cancel(item_id, platform):
    with _lock:
        if item_id in _active[platform]:
            _cancel.add((item_id, platform))


def is_active(item_id, platform):
    return item_id in _active[platform]


def startup_check():
    """TikTok posts that were due while the app was closed: by default they simply go
    out now, in order; with the setting on they wait for the user instead."""
    if not store.settings.get("pause_late_tiktok"):
        return
    now = time.time()
    with store.lock:
        for it in store.items:
            t = it["tiktok"]
            ts = _ts(t.get("schedule_at"))
            if t["status"] == "queued" and ts and now - ts > 5 * 60:
                t["status"] = "paused"
                t["error"] = "The post time passed while RotmillsClipQueue was closed. Set a new time or click Add to queue"
    store.touch()


def _run(item_id, platform):
    key = (item_id, platform)

    def cancelled():
        return key in _cancel

    try:
        store.update_platform(item_id, platform, status="uploading", progress=0, error="", warning="")
        if platform == "youtube":
            youtube.upload(item_id, cancelled)
        else:
            tiktok.publish(item_id, cancelled)
    except (youtube.Cancelled, tiktok.Cancelled):
        store.update_platform(item_id, platform, status="idle", progress=0)
        store.add_log("%s: upload stopped" % platform, "info", item_id)
    except oauth.NotConnected as e:
        # not the video's fault: keep it queued until the account is reconnected
        store.update_platform(item_id, platform, status="queued", progress=0, error=str(e))
        store.add_log(str(e), "error", item_id)
    except Exception as e:
        traceback.print_exc()
        store.update_platform(item_id, platform, status="failed", error=str(e))
        it = store.get(item_id)
        store.add_log("%s: «%s» - %s" % ("YouTube" if platform == "youtube" else "TikTok",
                                       it["title"] if it else item_id, e), "error", item_id)
    finally:
        with _lock:
            _active[platform].discard(item_id)
            _cancel.discard(key)
        if platform == "tiktok":
            store.settings["_tiktok_last"] = time.time()


def _start(item_id, platform):
    with _lock:
        _active[platform].add(item_id)
    threading.Thread(target=_run, args=(item_id, platform), daemon=True).start()


def _tick():
    now = time.time()
    s = store.settings
    with store.lock:
        items = list(store.items)
    # YouTube: several at once, in list order
    par = max(1, int(s.get("youtube_parallel", 2)))
    # sign-in expired: videos wait in the queue until the account is reconnected
    yt_acc = store.accounts.get("youtube")
    if yt_acc and not yt_acc.get("broken"):
        for it in items:
            if len(_active["youtube"]) >= par:
                break
            y = it["youtube"]
            if y["enabled"] and y["status"] == "queued" and it["id"] not in _active["youtube"]:
                _start(it["id"], "youtube")
    # TikTok: strictly one at a time
    tt_acc = store.accounts.get("tiktok")
    if tt_acc and not tt_acc.get("broken") and not _active["tiktok"]:
        due_sched, due_free = [], []
        for idx, it in enumerate(items):
            t = it["tiktok"]
            if not (t["enabled"] and t["status"] == "queued"):
                continue
            ts = _ts(t.get("schedule_at"))
            if ts:
                if ts <= now:
                    due_sched.append((ts, idx, it))
            else:
                due_free.append((idx, it))
        pick = None
        if due_sched:
            pick = min(due_sched, key=lambda x: (x[0], x[1]))[2]
        elif due_free:
            gap = float(s.get("tiktok_gap_minutes", 0)) * 60
            if now - s.get("_tiktok_last", 0) >= gap:
                pick = due_free[0][1]
        if pick:
            _start(pick["id"], "tiktok")


def loop():
    startup_check()
    while True:
        try:
            _tick()
        except Exception:
            traceback.print_exc()
        time.sleep(2)


def start():
    threading.Thread(target=loop, daemon=True).start()

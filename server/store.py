"""App state: videos, templates, settings, accounts. Saved as JSON in the data folder."""
import copy
import json
import os
import sys
import threading
import time
import uuid

FROZEN = getattr(sys, "frozen", False)
# Source folder (web/, keys.json). In the exe build PyInstaller unpacks them to _MEIPASS.
ROOT = getattr(sys, "_MEIPASS", None) or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if os.environ.get("CLIPQUEUE_DATA"):
    DATA = os.environ["CLIPQUEUE_DATA"]
elif FROZEN:
    DATA = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "ClipQueue")
else:
    DATA = os.path.join(ROOT, "data")
MEDIA = os.path.join(DATA, "media")
POSTERS = os.path.join(DATA, "posters")
THUMBS = os.path.join(DATA, "thumbs")
for _d in (DATA, MEDIA, POSTERS, THUMBS):
    os.makedirs(_d, exist_ok=True)

STATE_FILE = os.path.join(DATA, "state.json")
ACCOUNTS_FILE = os.path.join(DATA, "accounts.json")

VIDEO_EXT = {".mp4", ".mov", ".webm", ".m4v", ".mkv", ".avi"}

# API keys shipped with the release build (keys.json is not in the repository).
BUILTIN_KEYS = {}
try:
    with open(os.path.join(ROOT, "keys.json"), "r", encoding="utf-8") as _f:
        BUILTIN_KEYS = {k: v for k, v in json.load(_f).items() if v}
except (OSError, ValueError):
    pass

KEY_NAMES = ("tiktok_client_key", "tiktok_client_secret", "google_client_id", "google_client_secret")

DEFAULT_SETTINGS = {
    # Own API keys; empty means "use the keys built into the app"
    "tiktok_client_key": "",
    "tiktok_client_secret": "",
    "google_client_id": "",
    "google_client_secret": "",
    "lang": "en",
    # What the TikTok caption is built from
    "tiktok_caption_title": True,
    "tiktok_caption_description": True,
    "tiktok_caption_tags": True,
    # Append tags as hashtags to the YouTube description
    "youtube_hashtags_in_description": True,
    # Pause between TikTok posts that have no set time (minutes)
    "tiktok_gap_minutes": 0,
    # TikTok posts missed while the app was closed: False posts them on start,
    # True pauses them until the user requeues
    "pause_late_tiktok": False,
    "youtube_parallel": 2,
    # last interval used in the Schedule dialog
    "sched_every": 1,
    "sched_unit": 1440,
    "autostart": False,
}


def default_tiktok():
    return {
        "enabled": True,
        "mode": "direct",          # direct: post to profile; draft: send to TikTok inbox
        "privacy": "",             # TikTok rules: no default value
        # TikTok rules: interactions are off until the user turns them on
        "disable_comment": True,
        "disable_duet": True,
        "disable_stitch": True,
        "commercial": False,       # "Disclose video content" toggle
        "brand_organic": False,    # Your brand
        "brand_content": False,    # Branded content (paid partnership)
        "is_aigc": False,
        "cover_ms": None,
        "caption": None,           # None: built from title, description and tags
        "schedule_at": None,       # ISO UTC
        "status": "idle",          # idle queued uploading processing done failed paused
        "progress": 0,
        "error": "",
        "publish_id": "",
        "post_id": "",
        "done_at": None,
    }


def default_youtube():
    return {
        "enabled": True,
        "title": None,             # None: same as the main title
        "privacy": "unlisted",     # public unlisted private
        "publish_at": None,        # ISO UTC; the video stays private until then
        "category_id": "20",
        "made_for_kids": False,
        "synthetic": False,
        "notify": True,
        "embeddable": True,
        "playlist_id": "",
        "language": "",
        "shorts_tag": False,
        "thumb": False,            # custom thumbnail saved in thumbs/
        "status": "idle",
        "progress": 0,
        "error": "",
        "video_id": "",
        "upload_url": "",
        "warning": "",
        "done_at": None,
    }


def new_item(path, copied=False):
    name = os.path.basename(path)
    return {
        "id": uuid.uuid4().hex[:12],
        "path": path,
        "copied": copied,
        "file_name": name,
        "size": os.path.getsize(path) if os.path.exists(path) else 0,
        "added": time.time(),
        "duration": None,
        "width": None,
        "height": None,
        "fps": None,
        "poster": False,
        "title": os.path.splitext(name)[0],
        "description": "",
        "tags": [],
        "note": "",
        "tiktok": default_tiktok(),
        "youtube": default_youtube(),
    }


def deep_merge(dst, patch):
    for k, v in patch.items():
        if isinstance(v, dict) and isinstance(dst.get(k), dict):
            deep_merge(dst[k], v)
        else:
            dst[k] = v
    return dst


class Store:
    def __init__(self):
        self.lock = threading.RLock()
        self.rev = 0
        self.items = []
        self.templates = []
        self.settings = dict(DEFAULT_SETTINGS)
        self.accounts = {"tiktok": None, "youtube": None}
        self.log = []
        self._dirty = False
        self._load()
        threading.Thread(target=self._saver, daemon=True).start()

    # ---------- load / save ----------
    def _load(self):
        if os.path.exists(STATE_FILE):
            try:
                with open(STATE_FILE, "r", encoding="utf-8") as f:
                    st = json.load(f)
                self.items = st.get("items", [])
                self.templates = st.get("templates", [])
                self.settings.update(st.get("settings", {}))
                self.log = st.get("log", [])[-300:]
            except Exception as e:
                bad = STATE_FILE + ".broken_%d" % int(time.time())
                os.replace(STATE_FILE, bad)
                print("state.json is unreadable, kept as", bad, e)
        # fields added in newer versions
        for it in self.items:
            it["tiktok"] = deep_merge(default_tiktok(), it.get("tiktok", {}))
            it["youtube"] = deep_merge(default_youtube(), it.get("youtube", {}))
            # uploads cut off by closing the app
            for p in ("tiktok", "youtube"):
                if it[p]["status"] in ("uploading",):
                    it[p]["status"] = "queued"
                    it[p]["progress"] = 0
        if os.path.exists(ACCOUNTS_FILE):
            try:
                with open(ACCOUNTS_FILE, "r", encoding="utf-8") as f:
                    self.accounts.update(json.load(f))
            except Exception as e:
                print("accounts.json is unreadable", e)

    def _write(self, path, obj):
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=1)
        os.replace(tmp, path)

    def _saver(self):
        while True:
            time.sleep(0.7)
            if self._dirty:
                self.flush()

    def flush(self):
        with self.lock:
            self._dirty = False
            st = {"items": self.items, "templates": self.templates,
                  "settings": self.settings, "log": self.log[-300:]}
            snap = copy.deepcopy(st)
        self._write(STATE_FILE, snap)

    def save_accounts(self):
        with self.lock:
            snap = copy.deepcopy(self.accounts)
        self._write(ACCOUNTS_FILE, snap)
        self.touch()

    def touch(self):
        with self.lock:
            self.rev += 1
            self._dirty = True

    # ---------- access ----------
    def key(self, name):
        """API key: the user's own from settings, otherwise the built-in one."""
        return self.settings.get(name) or BUILTIN_KEYS.get(name, "")

    def get(self, item_id):
        for it in self.items:
            if it["id"] == item_id:
                return it
        return None

    def add_log(self, text, level="info", item_id=None):
        with self.lock:
            self.log.append({"t": time.time(), "level": level, "text": text, "item": item_id})
            self.log = self.log[-300:]
        print("[%s] %s" % (level, text))
        self.touch()

    def update_platform(self, item_id, platform, **fields):
        with self.lock:
            it = self.get(item_id)
            if not it:
                return None
            it[platform].update(fields)
        self.touch()
        return it

    def public_state(self):
        with self.lock:
            acc = {}
            for k, v in self.accounts.items():
                if v:
                    acc[k] = {kk: vv for kk, vv in v.items() if "token" not in kk and kk != "raw"}
                else:
                    acc[k] = None
            s = dict(self.settings)
            s["tiktok_client_secret"] = "•••" if s.get("tiktok_client_secret") else ""
            s["google_client_secret"] = "•••" if s.get("google_client_secret") else ""
            return copy.deepcopy({
                "rev": self.rev,
                "items": self.items,
                "templates": self.templates,
                "settings": s,
                "keys_ready": {"tiktok": bool(self.key("tiktok_client_key")),
                               "youtube": bool(self.key("google_client_id"))},
                "builtin_keys": {"tiktok": bool(BUILTIN_KEYS.get("tiktok_client_key")),
                                 "youtube": bool(BUILTIN_KEYS.get("google_client_id"))},
                "accounts": acc,
                "log": self.log[-120:],
            })


store = Store()

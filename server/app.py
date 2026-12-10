"""ClipQueue local server: UI, API, account sign-in."""
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import media, oauth, worker, youtube, tiktok
from .store import store, new_item, deep_merge, ROOT, MEDIA, POSTERS, THUMBS, VIDEO_EXT

VERSION = "1.0.3"
WEB = os.path.join(ROOT, "web")
ALLOWED_HOSTS = {"127.0.0.1:%d" % oauth.PORT, "localhost:%d" % oauth.PORT}
ALLOWED_ORIGINS = {"http://" + h for h in ALLOWED_HOSTS}
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("video/mp4", ".m4v")


# ---------- videos ----------
def _probe_later(ids):
    def run():
        for iid in ids:
            it = store.get(iid)
            if not it:
                continue
            info = media.probe(it["path"])
            poster = media.make_poster(iid, it["path"], info.get("duration"))
            with store.lock:
                it.update({k: info.get(k) for k in ("duration", "width", "height", "fps") if info.get(k) is not None})
                it["codec"] = info.get("codec")
                it["poster"] = poster
            store.touch()
    threading.Thread(target=run, daemon=True).start()


def add_paths(paths):
    found = []
    for p in paths:
        p = os.path.normpath(p)
        if os.path.isdir(p):
            for dp, _, fs in os.walk(p):
                for f in sorted(fs):
                    if os.path.splitext(f)[1].lower() in VIDEO_EXT:
                        found.append(os.path.join(dp, f))
        elif os.path.isfile(p) and os.path.splitext(p)[1].lower() in VIDEO_EXT:
            found.append(p)
    with store.lock:
        have = {os.path.normcase(it["path"]) for it in store.items}
        added = []
        for p in found:
            if os.path.normcase(p) in have:
                continue
            it = new_item(p)
            store.items.append(it)
            have.add(os.path.normcase(p))
            added.append(it["id"])
    store.touch()
    _probe_later(added)
    return added


def pick(kind):
    """Native file/folder picker (tkinter)."""
    import tkinter
    from tkinter import filedialog
    root = tkinter.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    try:
        if kind == "folder":
            d = filedialog.askdirectory(title="Folder with videos")
            return [d] if d else []
        fs = filedialog.askopenfilenames(
            title="Videos",
            filetypes=[("Videos", " ".join("*" + e for e in sorted(VIDEO_EXT))), ("All files", "*.*")])
        return list(fs)
    finally:
        root.destroy()


_pick_lock = threading.Lock()


def apply_patch(it, patch):
    patch = dict(patch)
    add = patch.pop("tags_add", None)
    rem = patch.pop("tags_remove", None)
    app = patch.pop("description_append", None)
    pre = patch.pop("description_prepend", None)
    for k in ("id", "path", "copied", "size", "added"):
        patch.pop(k, None)
    deep_merge(it, patch)
    if add:
        low = {t.lower() for t in it["tags"]}
        for t in add:
            if t.lower() not in low:
                it["tags"].append(t)
                low.add(t.lower())
    if rem:
        rl = {t.lower() for t in rem}
        it["tags"] = [t for t in it["tags"] if t.lower() not in rl]
    if app:
        it["description"] = (it["description"].rstrip() + "\n\n" + app).strip()
    if pre:
        it["description"] = (pre + "\n\n" + it["description"].lstrip()).strip()


def queue(ids, platforms):
    problems = []
    with store.lock:
        for iid in ids:
            it = store.get(iid)
            if not it:
                continue
            for p in platforms:
                d = it[p]
                if not d["enabled"] or d["status"] in ("uploading", "processing", "done"):
                    continue
                if worker.is_active(iid, p):
                    continue
                if p == "tiktok" and d["mode"] == "direct":
                    problem = tiktok.check_direct(d)
                    if problem:
                        problems.append("\"%s\": %s" % (it["title"], problem))
                        continue
                d["status"] = "queued"
                d["error"] = ""
                d["progress"] = 0
    store.touch()
    return problems


def unqueue(ids, platforms):
    with store.lock:
        for iid in ids:
            it = store.get(iid)
            if not it:
                continue
            for p in platforms:
                if worker.is_active(iid, p):
                    worker.cancel(iid, p)
                elif it[p]["status"] in ("queued", "paused", "failed"):
                    it[p]["status"] = "idle"
                    it[p]["error"] = ""
    store.touch()


def reset(ids, platforms):
    with store.lock:
        for iid in ids:
            it = store.get(iid)
            if not it:
                continue
            for p in platforms:
                if worker.is_active(iid, p):
                    continue
                d = it[p]
                d.update(status="idle", progress=0, error="", done_at=None)
                if p == "youtube":
                    d.update(video_id="", upload_url="", warning="")
                else:
                    d.update(publish_id="", post_id="")
    store.touch()


def remove(ids):
    with store.lock:
        keep = []
        for it in store.items:
            if it["id"] in ids and not any(worker.is_active(it["id"], p) for p in ("tiktok", "youtube")):
                if it.get("copied") and it["path"].startswith(MEDIA):
                    try:
                        os.remove(it["path"])
                    except OSError:
                        pass
                for fp in (os.path.join(POSTERS, it["id"] + ".jpg"), os.path.join(THUMBS, it["id"] + ".jpg")):
                    if os.path.exists(fp):
                        os.remove(fp)
                continue
            keep.append(it)
        store.items[:] = keep
    store.touch()


def set_autostart(on):
    startup = os.path.join(os.environ.get("APPDATA", ""), r"Microsoft\Windows\Start Menu\Programs\Startup")
    lnk = os.path.join(startup, "ClipQueue.lnk")
    if on:
        if getattr(sys, "frozen", False):
            exe, args, cwd = sys.executable, "--hidden", os.path.dirname(sys.executable)
        else:
            exe = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
            args, cwd = '"%s" --hidden' % os.path.join(ROOT, "ClipQueue.pyw"), ROOT
        ps = ("$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%s');"
              "$s.TargetPath='%s';$s.Arguments='%s';$s.WorkingDirectory='%s';$s.Save()"
              % (lnk, exe, args.replace("'", "''"), cwd))
        subprocess.run(["powershell", "-NoProfile", "-Command", ps], creationflags=media.NOWIN, timeout=30)
    elif os.path.exists(lnk):
        os.remove(lnk)
    return os.path.exists(lnk)


# ---------- HTTP ----------
OAUTH_PAGE = """<!doctype html><meta charset=utf-8><title>RotmillsClipQueue</title>
<body style="font:16px system-ui;background:#111318;color:#e8eaf0;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><div style="font-size:42px">%s</div><p>%s</p><p style="opacity:.6">You can close this window</p></div>
<script>try{window.opener&&window.opener.postMessage('oauth-done','*')}catch(e){};setTimeout(()=>window.close(),1500)</script>"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    # --- responses ---
    def _send(self, code, body, ctype="application/json; charset=utf-8", extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    # --- protection from other websites open in the same browser ---
    def _trusted_host(self):
        """Only our own address: blocks DNS rebinding, where a foreign site's domain
        is pointed at 127.0.0.1 to read this server's answers."""
        return self.headers.get("Host", "") in ALLOWED_HOSTS

    def _trusted_command(self):
        """State-changing requests must come from our own page. A foreign page can't
        add a custom header without a CORS preflight, and this server never allows one."""
        origin = self.headers.get("Origin")
        if origin and origin not in ALLOWED_ORIGINS:
            return False
        return self.headers.get("X-ClipQueue") == "1"

    def _forbidden(self):
        self.close_connection = True
        return self._send(403, {"error": "forbidden"})

    def _json(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        return json.loads(self.rfile.read(n).decode("utf-8"))

    def _file(self, path, ctype=None):
        if not os.path.isfile(path):
            return self._send(404, {"error": "no such file"})
        size = os.path.getsize(path)
        ctype = ctype or mimetypes.guess_type(path)[0] or "application/octet-stream"
        rng = self.headers.get("Range")
        start, end = 0, size - 1
        code = 200
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)", rng)
            if m:
                if m.group(1):
                    start = int(m.group(1))
                    if m.group(2):
                        end = min(int(m.group(2)), size - 1)
                elif m.group(2):
                    start = max(0, size - int(m.group(2)))
                code = 206
        if start > end:
            self.send_response(416)
            self.send_header("Content-Range", "bytes */%d" % size)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Cache-Control", "no-cache")
        if code == 206:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.end_headers()
        if self.command == "HEAD":
            return
        try:
            with open(path, "rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    buf = f.read(min(1 << 20, left))
                    if not buf:
                        break
                    self.wfile.write(buf)
                    left -= len(buf)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    # --- routes ---
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        path, q = u.path, dict(urllib.parse.parse_qsl(u.query))
        if not self._trusted_host():
            return self._forbidden()
        try:
            if path == "/" or path == "/index.html":
                return self._file(os.path.join(WEB, "index.html"), "text/html; charset=utf-8")
            if path.startswith("/web/"):
                fp = os.path.normpath(os.path.join(WEB, urllib.parse.unquote(path[5:])))
                if not fp.startswith(WEB + os.sep):
                    return self._send(403, {})
                return self._file(fp)
            if path == "/api/state":
                since = int(q.get("rev", -1))
                t0 = time.time()
                while store.rev == since and time.time() - t0 < 12:
                    time.sleep(0.2)
                if store.rev == since:
                    return self._send(200, {"rev": since, "same": True})
                if since >= 0:
                    time.sleep(0.25)  # uploads change state often: batch the updates
                st = store.public_state()
                st["active"] = {p: sorted(v) for p, v in worker._active.items()}
                st["redirect"] = oauth.REDIRECT
                st["has_ffmpeg"] = bool(media.FFMPEG)
                st["version"] = VERSION
                return self._send(200, st)
            m = re.match(r"^/media/(\w+)$", path)
            if m:
                it = store.get(m.group(1))
                return self._file(it["path"]) if it else self._send(404, {})
            m = re.match(r"^/poster/(\w+)\.jpg$", path)
            if m:
                return self._file(os.path.join(POSTERS, m.group(1) + ".jpg"), "image/jpeg")
            m = re.match(r"^/thumb/(\w+)\.jpg$", path)
            if m:
                return self._file(os.path.join(THUMBS, m.group(1) + ".jpg"), "image/jpeg")
            m = re.match(r"^/oauth/(youtube|tiktok)/start$", path)
            if m:
                try:
                    url = oauth.start_url(m.group(1))
                except oauth.NotConnected as e:
                    return self._send(400, OAUTH_PAGE % ("⚠", e), "text/html; charset=utf-8")
                return self._send(302, b"", "text/plain", {"Location": url})
            m = re.match(r"^/oauth/(youtube|tiktok)/?$", path)
            if m:
                try:
                    msg = oauth.finish(m.group(1), q)
                    store.add_log(msg, "ok")
                    return self._send(200, OAUTH_PAGE % ("✓", msg), "text/html; charset=utf-8")
                except Exception as e:
                    store.add_log("Sign-in failed: %s" % e, "error")
                    return self._send(400, OAUTH_PAGE % ("⚠", e), "text/html; charset=utf-8")
            if path == "/api/tiktok/creator":
                try:
                    info = tiktok.creator_info()
                    acc = store.accounts.get("tiktok")
                    if acc and info.get("creator_username") and acc.get("username") != info["creator_username"]:
                        acc["username"] = info["creator_username"]
                        store.save_accounts()
                    return self._send(200, info)
                except Exception as e:
                    return self._send(400, {"error": str(e)})
            if path == "/api/youtube/playlists":
                try:
                    return self._send(200, {"items": youtube.playlists(), "categories": youtube.CATEGORIES})
                except Exception as e:
                    return self._send(400, {"error": str(e), "categories": youtube.CATEGORIES})
            if path == "/api/youtube/categories":
                return self._send(200, {"categories": youtube.CATEGORIES})
            return self._send(404, {"error": "not found"})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def do_POST(self):
        u = urllib.parse.urlsplit(self.path)
        path, q = u.path, dict(urllib.parse.parse_qsl(u.query))
        if not (self._trusted_host() and self._trusted_command()):
            return self._forbidden()
        try:
            if path == "/api/upload":
                return self._upload(q.get("name", "video.mp4"))
            m = re.match(r"^/api/thumb/(\w+)$", path)
            if m:
                n = int(self.headers.get("Content-Length") or 0)
                data = self.rfile.read(n)
                with open(os.path.join(THUMBS, m.group(1) + ".jpg"), "wb") as f:
                    f.write(data)
                with store.lock:
                    it = store.get(m.group(1))
                    if it:
                        it["youtube"]["thumb"] = True
                        it["youtube"]["thumb_v"] = int(time.time())
                store.touch()
                return self._send(200, {"ok": True})
            m = re.match(r"^/api/poster/(\w+)$", path)
            if m:
                # preview frame made by the browser when ffmpeg is not installed
                n = int(self.headers.get("Content-Length") or 0)
                data = self.rfile.read(n)
                with store.lock:
                    it = store.get(m.group(1))
                    if it:
                        with open(os.path.join(POSTERS, it["id"] + ".jpg"), "wb") as f:
                            f.write(data)
                        it["poster"] = True
                        for k in ("duration", "width", "height"):
                            v = self.headers.get("X-" + k)
                            if v and not it.get(k):
                                it[k] = float(v) if k == "duration" else int(float(v))
                store.touch()
                return self._send(200, {"ok": True})
            body = self._json()
            if path == "/api/pick":
                with _pick_lock:
                    paths = pick(body.get("kind", "files"))
                return self._send(200, {"added": add_paths(paths)})
            if path == "/api/add_paths":
                return self._send(200, {"added": add_paths(body.get("paths", []))})
            if path == "/api/items/patch":
                with store.lock:
                    if "patches" in body:
                        for iid, p in body["patches"].items():
                            it = store.get(iid)
                            if it:
                                apply_patch(it, p)
                    else:
                        for iid in body.get("ids", []):
                            it = store.get(iid)
                            if it:
                                apply_patch(it, body.get("patch", {}))
                store.touch()
                return self._send(200, {"ok": True})
            if path == "/api/items/reorder":
                order = body.get("ids", [])
                with store.lock:
                    pos = {iid: i for i, iid in enumerate(order)}
                    store.items.sort(key=lambda it: pos.get(it["id"], 10 ** 9))
                store.touch()
                return self._send(200, {"ok": True})
            if path == "/api/items/remove":
                remove(set(body.get("ids", [])))
                return self._send(200, {"ok": True})
            if path == "/api/items/thumb_clear":
                with store.lock:
                    for iid in body.get("ids", []):
                        it = store.get(iid)
                        if it:
                            it["youtube"]["thumb"] = False
                store.touch()
                return self._send(200, {"ok": True})
            if path == "/api/queue":
                return self._send(200, {"problems": queue(body.get("ids", []), body.get("platforms", ["tiktok", "youtube"]))})
            if path == "/api/unqueue":
                unqueue(body.get("ids", []), body.get("platforms", ["tiktok", "youtube"]))
                return self._send(200, {"ok": True})
            if path == "/api/reset":
                reset(body.get("ids", []), body.get("platforms", ["tiktok", "youtube"]))
                return self._send(200, {"ok": True})
            if path == "/api/templates":
                with store.lock:
                    store.templates = body.get("templates", [])
                store.touch()
                return self._send(200, {"ok": True})
            if path == "/api/settings":
                with store.lock:
                    for k, v in body.items():
                        if k.endswith("_secret") and v == "•••":
                            continue
                        if k == "autostart":
                            v = set_autostart(bool(v))
                        store.settings[k] = v
                store.touch()
                return self._send(200, {"ok": True})
            m = re.match(r"^/api/disconnect/(youtube|tiktok)$", path)
            if m:
                oauth.disconnect(m.group(1))
                return self._send(200, {"ok": True})
            m = re.match(r"^/api/reveal/(\w+)$", path)
            if m:
                it = store.get(m.group(1))
                if it and os.path.exists(it["path"]):
                    subprocess.Popen(["explorer", "/select,", it["path"]])
                return self._send(200, {"ok": True})
            if path == "/api/quit":
                self._send(200, {"ok": True})
                store.flush()
                threading.Timer(0.3, lambda: os._exit(0)).start()
                return
            if path == "/api/log/clear":
                with store.lock:
                    store.log = []
                store.touch()
                return self._send(200, {"ok": True})
            return self._send(404, {"error": "not found"})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as e:
            import traceback
            traceback.print_exc()
            return self._send(500, {"error": str(e)})

    def _upload(self, name):
        """A file dropped on the browser window: saved as a copy in media/."""
        name = os.path.basename(name).replace("\\", "_") or "video.mp4"
        base, ext = os.path.splitext(name)
        dst = os.path.join(MEDIA, name)
        while os.path.exists(dst):
            dst = os.path.join(MEDIA, "%s_%s%s" % (base, uuid.uuid4().hex[:4], ext))
        n = int(self.headers.get("Content-Length") or 0)
        tmp = dst + ".part"
        with open(tmp, "wb") as f:
            left = n
            while left > 0:
                buf = self.rfile.read(min(1 << 20, left))
                if not buf:
                    break
                f.write(buf)
                left -= len(buf)
        if left:
            os.remove(tmp)
            return self._send(400, {"error": "the file did not arrive completely"})
        os.replace(tmp, dst)
        it = new_item(dst, copied=True)
        it["title"] = base
        it["file_name"] = name
        with store.lock:
            store.items.append(it)
        store.touch()
        _probe_later([it["id"]])
        return self._send(200, {"added": [it["id"]]})


def serve(port=oauth.PORT):
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    srv.daemon_threads = True
    worker.start()
    print("RotmillsClipQueue: %s" % oauth.BASE)
    try:
        srv.serve_forever()
    finally:
        store.flush()

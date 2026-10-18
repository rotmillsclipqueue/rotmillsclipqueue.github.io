"""Video info (ffprobe or a built-in MP4 reader) and preview frames (ffmpeg)."""
import json
import os
import shutil
import struct
import subprocess

from .store import POSTERS

FFPROBE = shutil.which("ffprobe")
FFMPEG = shutil.which("ffmpeg")
NOWIN = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW


def probe_mp4(path):
    """Duration and frame size from the MP4/MOV header, for machines without ffprobe."""
    res = {}
    try:
        with open(path, "rb") as f:
            size = os.fstat(f.fileno()).st_size

            def boxes(start, end):
                pos = start
                while pos + 8 <= end:
                    f.seek(pos)
                    hdr = f.read(8)
                    n, kind = struct.unpack(">I4s", hdr)
                    head = 8
                    if n == 1:
                        n = struct.unpack(">Q", f.read(8))[0]
                        head = 16
                    elif n == 0:
                        n = end - pos
                    if n < head:
                        return
                    yield kind, pos + head, pos + n
                    pos += n

            for kind, s, e in boxes(0, size):
                if kind != b"moov":
                    continue
                for k2, s2, e2 in boxes(s, e):
                    if k2 == b"mvhd":
                        f.seek(s2)
                        ver = f.read(1)[0]
                        f.seek(s2 + (20 if ver == 1 else 12))
                        if ver == 1:
                            scale, dur = struct.unpack(">IQ", f.read(12))
                        else:
                            scale, dur = struct.unpack(">II", f.read(8))
                        if scale:
                            res["duration"] = dur / float(scale)
                    elif k2 == b"trak" and "width" not in res:
                        for k3, s3, e3 in boxes(s2, e2):
                            if k3 != b"tkhd":
                                continue
                            f.seek(s3)
                            ver = f.read(1)[0]
                            base = s3 + (52 if ver == 1 else 40)
                            f.seek(base)
                            a, b = struct.unpack(">ii", f.read(8))  # first matrix row
                            f.seek(base + 36)
                            w, h = struct.unpack(">II", f.read(8))
                            w, h = w >> 16, h >> 16
                            if w and h:
                                if a == 0 and b != 0:  # rotated by 90 degrees
                                    w, h = h, w
                                res["width"], res["height"] = w, h
                break
    except Exception:
        pass
    return res


def probe(path):
    if not FFPROBE:
        return probe_mp4(path)
    try:
        out = subprocess.run(
            [FFPROBE, "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height,r_frame_rate,codec_name:stream_tags=rotate:stream_side_data=rotation:format=duration",
             "-of", "json", path],
            capture_output=True, timeout=30, creationflags=NOWIN)
        j = json.loads(out.stdout.decode("utf-8", "replace") or "{}")
    except Exception:
        return {}
    res = {}
    st = (j.get("streams") or [{}])[0]
    w, h = st.get("width"), st.get("height")
    rot = 0
    try:
        rot = int((st.get("tags") or {}).get("rotate", 0))
    except ValueError:
        pass
    for sd in st.get("side_data_list") or []:
        if "rotation" in sd:
            rot = int(sd["rotation"])
    if w and h and abs(rot) % 180 == 90:
        w, h = h, w
    res["width"], res["height"] = w, h
    res["codec"] = st.get("codec_name")
    try:
        a, b = st.get("r_frame_rate", "0/1").split("/")
        res["fps"] = round(float(a) / float(b), 2) if float(b) else None
    except Exception:
        res["fps"] = None
    try:
        res["duration"] = float(j.get("format", {}).get("duration"))
    except (TypeError, ValueError):
        res["duration"] = None
    return res


def make_poster(item_id, path, duration):
    """A frame at about 15% of the length, 360 px high."""
    if not FFMPEG:
        return False
    out = os.path.join(POSTERS, item_id + ".jpg")
    t = 1.0
    if duration:
        t = max(0.0, min(duration * 0.15, duration - 0.1))
    try:
        subprocess.run(
            [FFMPEG, "-y", "-v", "error", "-ss", "%.2f" % t, "-i", path,
             "-frames:v", "1", "-vf", "scale=-2:360", "-q:v", "4", out],
            capture_output=True, timeout=60, creationflags=NOWIN)
    except Exception:
        return False
    return os.path.exists(out)

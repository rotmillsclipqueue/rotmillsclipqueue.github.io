"""YouTube uploads: resumable upload, thumbnail, playlist, scheduled publishing."""
import os
import time
import datetime as dt
import mimetypes

from . import net, oauth
from .store import store, THUMBS

API = "https://www.googleapis.com/youtube/v3"
UPLOAD = "https://www.googleapis.com/upload/youtube/v3"
CHUNK = 32 * 256 * 1024  # 8 MB, a multiple of 256 KB

CATEGORIES = [
    ("1", "Film & Animation"), ("2", "Autos & Vehicles"), ("10", "Music"), ("15", "Pets & Animals"),
    ("17", "Sports"), ("19", "Travel & Events"), ("20", "Gaming"), ("22", "People & Blogs"),
    ("23", "Comedy"), ("24", "Entertainment"), ("25", "News & Politics"), ("26", "Howto & Style"),
    ("27", "Education"), ("28", "Science & Technology"), ("29", "Nonprofits & Activism"),
]


class Cancelled(Exception):
    pass


def _clean(s):
    # YouTube rejects < and > in titles and descriptions
    return (s or "").replace("<", "‹").replace(">", "›")


def build_meta(it):
    y = it["youtube"]
    title = _clean((y.get("title") or it["title"] or it["file_name"]).strip())[:100]
    desc = _clean(it.get("description") or "")
    tags = [t.strip().lstrip("#") for t in it.get("tags") or [] if t.strip()]
    if y.get("shorts_tag") and "Shorts" not in tags and "shorts" not in tags:
        tags_line_extra = ["Shorts"]
    else:
        tags_line_extra = []
    if store.settings.get("youtube_hashtags_in_description") and (tags or tags_line_extra):
        line = " ".join("#" + t.replace(" ", "") for t in tags_line_extra + tags)
        desc = (desc.rstrip() + "\n\n" + line).strip()
    desc = desc[:5000]
    # tags: 500 characters in total, tags with spaces count with quotes
    out, total = [], 0
    for t in tags:
        cost = len(t) + (2 if " " in t else 0) + (1 if out else 0)
        if total + cost > 500:
            break
        out.append(t)
        total += cost
    snippet = {"title": title, "description": desc, "tags": out, "categoryId": y.get("category_id") or "22"}
    if y.get("language"):
        snippet["defaultLanguage"] = y["language"]
        snippet["defaultAudioLanguage"] = y["language"]
    status = {
        "privacyStatus": y.get("privacy") or "private",
        "selfDeclaredMadeForKids": bool(y.get("made_for_kids")),
        "embeddable": bool(y.get("embeddable", True)),
        "containsSyntheticMedia": bool(y.get("synthetic")),
    }
    pa = y.get("publish_at")
    if pa:
        t = dt.datetime.fromisoformat(pa.replace("Z", "+00:00"))
        if t > dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=2):
            # scheduled publishing: private until then, public afterwards
            status["privacyStatus"] = "private"
            status["publishAt"] = t.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    return {"snippet": snippet, "status": status}


def _hdr():
    return {"Authorization": "Bearer " + oauth.token("youtube")}


def upload(item_id, cancelled):
    it = store.get(item_id)
    if not it:
        return
    path = it["path"]
    if not os.path.exists(path):
        raise RuntimeError("File not found: %s" % path)
    size = os.path.getsize(path)
    y = it["youtube"]
    meta = build_meta(it)
    ctype = mimetypes.guess_type(path)[0] or "video/*"

    url = y.get("upload_url") or ""
    offset = 0
    result = None
    if url:
        # resume an interrupted upload
        offset = _query_offset(url, size)
        if offset is None:
            url = ""
        elif offset == -1:
            result = _last_result
    if not url:
        q = "uploadType=resumable&part=snippet,status&notifySubscribers=%s" % ("true" if y.get("notify", True) else "false")
        st, h, j = net.request("POST", UPLOAD + "/videos?" + q, headers=dict(_hdr(), **{
            "X-Upload-Content-Length": str(size),
            "X-Upload-Content-Type": ctype,
        }), js=meta)
        if st != 200:
            raise RuntimeError(_err_text(st, j))
        url = h.get("Location") or h.get("location")
        store.update_platform(item_id, "youtube", upload_url=url)
        offset = 0

    retries = 0
    while result is None:
        if cancelled():
            raise Cancelled()
        end = min(offset + CHUNK, size) - 1
        length = end - offset + 1
        base = offset

        def prog(sent, base=base):
            store.update_platform(item_id, "youtube", progress=round(100.0 * (base + sent) / size, 1))
            if cancelled():
                raise Cancelled()

        try:
            st, h, j = net.put_chunk(url, path, offset, length, dict(_hdr(), **{
                "Content-Type": ctype,
                "Content-Range": "bytes %d-%d/%d" % (offset, end, size),
            }), on_progress=prog)
        except Cancelled:
            raise
        except Exception as e:
            st, h, j = 0, {}, str(e)
        if st in (200, 201):
            result = j
            break
        if st == 308:
            rng = h.get("range")
            offset = int(rng.split("-")[1]) + 1 if rng else 0
            retries = 0
            continue
        if st in (0, 500, 502, 503, 504, 429) and retries < 8:
            retries += 1
            time.sleep(min(60, 2 ** retries))
            o = _query_offset(url, size)
            if o is None:
                store.update_platform(item_id, "youtube", upload_url="")
                raise RuntimeError("The upload session expired, queue the video again")
            if o == -1:
                result = _last_result
                break
            offset = o
            continue
        if st == 404:
            store.update_platform(item_id, "youtube", upload_url="")
        raise RuntimeError(_err_text(st, j))

    vid = (result or {}).get("id", "")
    store.update_platform(item_id, "youtube", video_id=vid, upload_url="", progress=100, status="processing")
    warn = []
    got = ((result or {}).get("status") or {}).get("privacyStatus")
    want = meta["status"]["privacyStatus"]
    if got and want != "private" and got == "private":
        warn.append("YouTube kept the video private (the Google API project is not audited). You can change visibility in YouTube Studio")
    # thumbnail
    if y.get("thumb"):
        tp = os.path.join(THUMBS, item_id + ".jpg")
        if os.path.exists(tp):
            with open(tp, "rb") as f:
                data = f.read()
            st, _, j = net.request("POST", UPLOAD + "/thumbnails/set?videoId=%s&uploadType=media" % vid,
                                   headers=dict(_hdr(), **{"Content-Type": "image/jpeg"}), data=data, timeout=120)
            if st != 200:
                warn.append("Thumbnail was not set: " + _err_text(st, j))
    # playlist
    if y.get("playlist_id"):
        st, _, j = net.request("POST", API + "/playlistItems?part=snippet", headers=_hdr(), js={
            "snippet": {"playlistId": y["playlist_id"], "resourceId": {"kind": "youtube#video", "videoId": vid}}})
        if st != 200:
            warn.append("Not added to the playlist: " + _err_text(st, j))
    store.update_platform(item_id, "youtube", status="done", done_at=time.time(), warning="; ".join(warn))
    store.add_log("YouTube: uploaded \"%s\" (%s)" % (it["title"], vid), "ok", item_id)


_last_result = None


def _query_offset(url, size):
    """Bytes already received. None: the session is gone, -1: the upload is complete."""
    global _last_result
    try:
        st, h, j = net.put_chunk(url, os.devnull, 0, 0, dict(_hdr(), **{"Content-Range": "bytes */%d" % size}))
    except Exception:
        return 0
    if st == 308:
        rng = h.get("range")
        return int(rng.split("-")[1]) + 1 if rng else 0
    if st in (200, 201):
        _last_result = j
        return -1
    return None


def _err_text(st, j):
    if isinstance(j, dict) and "error" in j:
        e = j["error"]
        reason = ""
        if isinstance(e, dict):
            errs = e.get("errors") or [{}]
            reason = errs[0].get("reason", "")
            msg = e.get("message", "")
        else:
            msg = str(e)
        hint = {
            "quotaExceeded": "The daily YouTube API quota is used up (it resets at midnight Pacific Time)",
            "uploadLimitExceeded": "YouTube limited uploads for this channel, try again later",
            "invalidTitle": "Invalid title",
            "invalidDescription": "Invalid description",
            "invalidTags": "Invalid tags",
            "invalidPublishAt": "The publish time must be in the future",
            "youtubeSignupRequired": "This Google account has no YouTube channel",
        }.get(reason)
        return hint or ("%s %s" % (reason, msg)).strip() or "HTTP %s" % st
    return "HTTP %s %s" % (st, str(j)[:300])


def playlists():
    out = []
    page = ""
    for _ in range(10):
        st, _, j = net.request("GET", API + "/playlists?part=snippet&mine=true&maxResults=50" + ("&pageToken=" + page if page else ""),
                               headers=_hdr())
        if st != 200:
            raise RuntimeError(_err_text(st, j))
        for p in j.get("items", []):
            out.append({"id": p["id"], "title": p["snippet"]["title"]})
        page = j.get("nextPageToken")
        if not page:
            break
    return out


def check_processing(item_id):
    """After upload: processing status and final visibility."""
    it = store.get(item_id)
    vid = it and it["youtube"].get("video_id")
    if not vid:
        return
    st, _, j = net.request("GET", API + "/videos?part=status,processingDetails&id=" + vid, headers=_hdr())
    if st == 200 and j.get("items"):
        s = j["items"][0].get("status", {})
        if s.get("uploadStatus") == "rejected":
            store.update_platform(item_id, "youtube", status="failed", error="YouTube rejected the video: %s" % s.get("rejectionReason", ""))
        elif s.get("uploadStatus") == "failed":
            store.update_platform(item_id, "youtube", status="failed", error="Processing failed: %s" % s.get("failureReason", ""))

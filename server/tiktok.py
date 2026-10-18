"""Posting to TikTok with the Content Posting API (direct post or inbox draft)."""
import mimetypes
import os
import re
import time

from . import net, oauth
from .store import store

API = "https://open.tiktokapis.com/v2"
MB = 1024 * 1024

ERRORS = {
    "unaudited_client_can_only_post_to_private_accounts":
        "This TikTok app is not audited yet: direct posts only work as 'Only me' on a private account. Use 'Send to TikTok drafts' instead",
    "privacy_level_option_mismatch": "This privacy option is not available for the account, choose another one",
    "spam_risk_too_many_posts": "TikTok's daily post limit for this account is reached. Try again later",
    "spam_risk_too_many_pending_share": "TikTok already has 5 unfinished drafts from the last 24 hours",
    "spam_risk_user_banned_from_posting": "TikTok does not allow this account to post through apps",
    "reached_active_user_cap": "The TikTok app reached its daily user limit. Try again later",
    "access_token_invalid": "TikTok sign-in expired. Connect TikTok again",
    "scope_not_authorized": "Missing permissions. Connect TikTok again",
    "rate_limit_exceeded": "Too many requests, TikTok asks to wait",
    "file_format_check_failed": "TikTok did not accept the file format (MP4/MOV/WebM, H.264 recommended)",
    "duration_check_failed": "The video is longer than this account may post",
    "frame_rate_check_failed": "Frame rate must be 23-60 fps",
    "picture_size_check_failed": "Frame size must be 360-4096 px",
    "spam_risk_text": "TikTok flagged the caption as spam",
}


class Cancelled(Exception):
    pass


class TikTokError(RuntimeError):
    def __init__(self, code, message, retry=False):
        self.code = code
        self.retry = retry
        super().__init__(ERRORS.get(code) or ("%s %s" % (code, message)).strip())


def _hdr():
    return {"Authorization": "Bearer " + oauth.token("tiktok"),
            "Content-Type": "application/json; charset=UTF-8"}


def _call(path, body):
    st, _, j = net.request("POST", API + path, headers=_hdr(), js=body)
    err = (j or {}).get("error", {}) if isinstance(j, dict) else {}
    code = err.get("code", "ok") if err else ("ok" if st == 200 else "http_%s" % st)
    if st != 200 or code != "ok":
        raise TikTokError(code, err.get("message", str(j)[:300]), retry=st >= 500 or code == "rate_limit_exceeded")
    return j.get("data") or {}


def creator_info():
    info = _call("/post/publish/creator_info/query/", {})
    acc = store.accounts.get("tiktok")
    if acc and info.get("creator_username") and acc.get("username") != info["creator_username"]:
        acc["username"] = info["creator_username"]
        store.save_accounts()
    return info


def caption(it):
    t = it["tiktok"]
    if t.get("caption"):
        return t["caption"][:2200]
    s = store.settings
    parts = []
    if s.get("tiktok_caption_title", True) and it.get("title"):
        parts.append(it["title"].strip())
    if s.get("tiktok_caption_description", True) and it.get("description"):
        parts.append(it["description"].strip())
    if s.get("tiktok_caption_tags", True) and it.get("tags"):
        parts.append(" ".join("#" + x.strip().lstrip("#").replace(" ", "") for x in it["tags"] if x.strip()))
    return "\n\n".join(p for p in parts if p)[:2200]


def check_direct(t):
    """TikTok content sharing rules that must hold before a direct post. Returns an error or ''."""
    if not t.get("privacy"):
        return "Choose who can view this TikTok post"
    if t.get("commercial") and not (t.get("brand_organic") or t.get("brand_content")):
        return "You need to indicate if your content promotes yourself, a third party, or both"
    if t.get("commercial") and t.get("brand_content") and t.get("privacy") == "SELF_ONLY":
        return "Branded content visibility cannot be set to private"
    return ""


def _chunks(size):
    """TikTok rules: chunks of 5-64 MB, the last one up to 128 MB, files under 5 MB in one piece."""
    if size <= 64 * MB:
        return size, 1
    chunk = 10 * MB
    return chunk, size // chunk


def publish(item_id, cancelled):
    it = store.get(item_id)
    if not it:
        return
    t = it["tiktok"]
    path = it["path"]
    if not os.path.exists(path):
        raise RuntimeError("File not found: %s" % path)
    size = os.path.getsize(path)
    chunk, count = _chunks(size)
    src = {"source": "FILE_UPLOAD", "video_size": size, "chunk_size": chunk, "total_chunk_count": count}

    if t.get("mode") == "draft":
        data = _call("/post/publish/inbox/video/init/", {"source_info": src})
    else:
        problem = check_direct(t)
        if problem:
            raise RuntimeError(problem)
        # TikTok rules: fresh creator info right before posting
        try:
            info = creator_info()
        except TikTokError as e:
            raise RuntimeError("TikTok can't accept posts from this account right now (%s). Please try again later" % e)
        opts = info.get("privacy_level_options") or []
        if t["privacy"] not in opts:
            raise RuntimeError("Privacy option %s is not available for this account. Available: %s" % (t["privacy"], ", ".join(opts)))
        mx = info.get("max_video_post_duration_sec")
        if mx and it.get("duration") and it["duration"] > mx + 0.5:
            raise RuntimeError("The video is %.0f s long, this account may post up to %d s" % (it["duration"], mx))
        commercial = bool(t.get("commercial"))
        post = {
            "title": caption(it),
            "privacy_level": t["privacy"],
            "disable_comment": bool(t.get("disable_comment")) or bool(info.get("comment_disabled")),
            "disable_duet": bool(t.get("disable_duet")) or bool(info.get("duet_disabled")),
            "disable_stitch": bool(t.get("disable_stitch")) or bool(info.get("stitch_disabled")),
            "brand_content_toggle": commercial and bool(t.get("brand_content")),
            "brand_organic_toggle": commercial and bool(t.get("brand_organic")),
            "is_aigc": bool(t.get("is_aigc")),
        }
        if t.get("cover_ms") is not None:
            post["video_cover_timestamp_ms"] = int(t["cover_ms"])
        data = _call("/post/publish/video/init/", {"post_info": post, "source_info": src})

    publish_id = data.get("publish_id", "")
    upload_url = data.get("upload_url", "")
    store.update_platform(item_id, "tiktok", publish_id=publish_id)
    ctype = mimetypes.guess_type(path)[0] or "video/mp4"
    if ctype not in ("video/mp4", "video/quicktime", "video/webm"):
        ctype = "video/mp4"

    # Walk by byte offset, not chunk number, and don't trust the response code:
    # TikTok's CDN may answer 503 to a chunk it did accept, and resending that
    # chunk then gets 416. The real progress comes from status/fetch (uploaded_bytes).
    offset = 0
    fails = 0
    while offset < size:
        if cancelled():
            raise Cancelled()
        idx = offset // chunk
        end = size - 1 if idx >= count - 1 else (idx + 1) * chunk - 1
        length = end - offset + 1

        def prog(sent, start=offset):
            store.update_platform(item_id, "tiktok", progress=round(100.0 * (start + sent) / size, 1))

        try:
            st, h, j = net.put_chunk(upload_url, path, offset, length, {
                "Content-Type": ctype,
                "Content-Range": "bytes %d-%d/%d" % (offset, end, size),
            }, on_progress=prog)
        except Exception as e:
            st, h, j = 0, {}, str(e)
        if st in (200, 201):
            print("TikTok PUT %d-%d/%d -> %s" % (offset, end, size, st))
            break
        if st == 403:
            raise RuntimeError("The TikTok upload link expired (over an hour). Queue the video again")
        if st not in (0, 206, 416, 429) and st < 500:
            raise RuntimeError("Chunk at byte %d was rejected: HTTP %s %s" % (offset, st, str(j)[:200]))
        if st in (0, 429) or st >= 500:
            time.sleep(2 + fails)
        got = _uploaded(publish_id)
        if got is None:
            got = _accepted(h)
        print("TikTok PUT %d-%d/%d -> %s, TikTok has: %s" % (offset, end, size, st, got))
        if got is None:
            got = end + 1 if st == 206 else offset
        if got >= size:
            break
        fails = fails + 1 if got <= offset else 0
        offset = got
        if fails >= 5:
            raise RuntimeError("TikTok does not accept the file: HTTP %s at %d of %d bytes" % (st, offset, size))

    store.update_platform(item_id, "tiktok", status="processing", progress=100)
    wait_status(item_id, publish_id, draft_size=size if t.get("mode") == "draft" else None)


def _accepted(h):
    """Bytes TikTok already has: Content-Range: bytes 0-{received}/{total}."""
    cr = (h or {}).get("content-range", "")
    m = re.match(r"bytes\s+(\d+)-(\d+)/", cr)
    return int(m.group(2)) if m else None


def _uploaded(publish_id):
    try:
        d = _call("/post/publish/status/fetch/", {"publish_id": publish_id})
    except Exception:
        return None
    v = d.get("uploaded_bytes")
    return int(v) if v is not None else None


def wait_status(item_id, publish_id, limit_s=900, draft_size=None, draft_grace_s=60):
    # A draft often stays PROCESSING_UPLOAD long after the inbox notification has
    # arrived, so once TikTok has the whole file for a minute we call it delivered.
    t0 = time.time()
    while time.time() - t0 < limit_s:
        time.sleep(5)
        try:
            d = _call("/post/publish/status/fetch/", {"publish_id": publish_id})
        except TikTokError as e:
            if e.retry:
                continue
            raise
        st = d.get("status")
        it = store.get(item_id)
        title = it["title"] if it else item_id
        if st == "PUBLISH_COMPLETE":
            ids = d.get("publicaly_available_post_id") or []
            store.update_platform(item_id, "tiktok", status="done", done_at=time.time(),
                                  post_id=str(ids[0]) if ids else "")
            store.add_log("TikTok: posted \"%s\". It may take a few minutes to appear on the profile" % title, "ok", item_id)
            return
        if st == "SEND_TO_USER_INBOX" or (
                draft_size and st == "PROCESSING_UPLOAD" and time.time() - t0 >= draft_grace_s
                and int(d.get("uploaded_bytes") or 0) >= draft_size):
            store.update_platform(item_id, "tiktok", status="done", done_at=time.time(), post_id="")
            store.add_log("TikTok: \"%s\" is in your TikTok inbox. Open the notification in the TikTok app to finish it" % title, "ok", item_id)
            return
        if st == "FAILED":
            raise TikTokError(d.get("fail_reason", "failed"), "")
    # still processing: treat as sent, the result is visible in TikTok
    store.update_platform(item_id, "tiktok", status="done", done_at=time.time(),
                          error="TikTok is still processing the video, check the TikTok app")

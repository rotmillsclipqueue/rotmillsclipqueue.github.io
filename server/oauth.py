"""Account sign-in: Google (YouTube) and TikTok with PKCE, token refresh."""
import base64
import hashlib
import os
import secrets
import threading
import time
import urllib.parse

from . import net
from .store import BUILTIN_KEYS, store

PORT = int(os.environ.get("CLIPQUEUE_PORT") or 7531)
BASE = "http://127.0.0.1:%d" % PORT
REDIRECT = {
    "youtube": BASE + "/oauth/youtube",
    "tiktok": BASE + "/oauth/tiktok/",
}
GOOGLE_SCOPES = "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube"
TIKTOK_SCOPES = "user.info.basic,video.publish,video.upload"

_pending = {}  # state -> (platform, verifier, created)
_refresh_lock = threading.Lock()


class NotConnected(Exception):
    pass


TIKTOK_OAUTH = "https://open.tiktokapis.com/v2/oauth/"


def _tiktok_creds():
    """(client_key, client_secret, relay_url). Own keys from Settings win. A release build ships
    the client key and a relay URL instead of the secret: TikTok forbids shipping the secret in
    an open-source app, so the relay (relay/worker.js) adds it to the token requests."""
    own = store.settings.get("tiktok_client_key")
    if own:
        return own, store.settings.get("tiktok_client_secret", ""), ""
    return (BUILTIN_KEYS.get("tiktok_client_key", ""), BUILTIN_KEYS.get("tiktok_client_secret", ""),
            BUILTIN_KEYS.get("tiktok_relay_url", ""))


def _tiktok_oauth(kind, form, timeout=60):
    """TikTok OAuth call. kind: 'token' (sign-in code), 'refresh' or 'revoke'.
    Goes straight to TikTok with the client secret, or through the relay when there is none."""
    key, secret, relay = _tiktok_creds()
    if secret:
        data = dict(form, client_key=key, client_secret=secret)
        grant = {"token": "authorization_code", "refresh": "refresh_token"}.get(kind)
        if grant:
            data["grant_type"] = grant
        return net.request("POST", TIKTOK_OAUTH + ("revoke/" if kind == "revoke" else "token/"),
                           form=data, timeout=timeout)
    if relay:
        return net.request("POST", relay.rstrip("/") + "/tiktok/" + kind, form=form, timeout=timeout,
                           headers={"User-Agent": "RotmillsClipQueue"})
    raise NotConnected("No TikTok Client Secret in Settings")


def start_url(platform):
    verifier = secrets.token_urlsafe(64)[:96]
    state = secrets.token_urlsafe(16)
    _pending[state] = (platform, verifier, time.time())
    if platform == "youtube":
        if not store.key("google_client_id"):
            raise NotConnected("No Google Client ID in Settings")
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        q = {
            "client_id": store.key("google_client_id"),
            "redirect_uri": REDIRECT["youtube"],
            "response_type": "code",
            "scope": GOOGLE_SCOPES,
            "access_type": "offline",
            "prompt": "consent select_account",
            "include_granted_scopes": "true",
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        return "https://accounts.google.com/o/oauth2/v2/auth?" + urllib.parse.urlencode(q)
    if platform == "tiktok":
        key, secret, relay = _tiktok_creds()
        if not key:
            raise NotConnected("No TikTok Client Key in Settings")
        if not (secret or relay):
            raise NotConnected("No TikTok Client Secret in Settings")
        # TikTok desktop flow: the challenge is hex SHA-256, not base64url
        challenge = hashlib.sha256(verifier.encode()).hexdigest()
        q = {
            "client_key": key,
            "response_type": "code",
            "scope": TIKTOK_SCOPES,
            "redirect_uri": REDIRECT["tiktok"],
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        return "https://www.tiktok.com/v2/auth/authorize/?" + urllib.parse.urlencode(q)
    raise ValueError(platform)


def finish(platform, params):
    """Handles the redirect back from the browser. Returns text for the page."""
    if params.get("error"):
        raise NotConnected("%s: %s" % (params.get("error"), params.get("error_description", "")))
    state = params.get("state", "")
    rec = _pending.pop(state, None)
    if not rec or rec[0] != platform:
        raise NotConnected("This sign-in link has expired. Click Connect again")
    _, verifier, _ = rec
    code = params.get("code", "")
    now = time.time()
    if platform == "youtube":
        st, _, j = net.request("POST", "https://oauth2.googleapis.com/token", form={
            "code": code,
            "client_id": store.key("google_client_id"),
            "client_secret": store.key("google_client_secret"),
            "redirect_uri": REDIRECT["youtube"],
            "grant_type": "authorization_code",
            "code_verifier": verifier,
        })
        if st != 200 or not isinstance(j, dict) or "access_token" not in j:
            raise NotConnected("Google did not issue a token: %s" % j)
        acc = {
            "access_token": j["access_token"],
            "refresh_token": j.get("refresh_token", ""),
            "expires": now + int(j.get("expires_in", 3600)) - 60,
            "connected_at": now,
        }
        store.accounts["youtube"] = acc
        _youtube_profile(acc)
        store.save_accounts()
        return "YouTube connected: %s" % acc.get("name", "")
    if platform == "tiktok":
        st, _, j = _tiktok_oauth("token", {
            "code": urllib.parse.unquote(code),
            "redirect_uri": REDIRECT["tiktok"],
            "code_verifier": verifier,
        })
        if st != 200 or not isinstance(j, dict) or "access_token" not in j:
            raise NotConnected("TikTok did not issue a token: %s" % j)
        acc = _tiktok_acc(j, now)
        store.accounts["tiktok"] = acc
        _tiktok_profile(acc)
        store.save_accounts()
        return "TikTok connected: %s" % acc.get("name", "")
    raise ValueError(platform)


def _tiktok_acc(j, now):
    return {
        "access_token": j["access_token"],
        "refresh_token": j.get("refresh_token", ""),
        "expires": now + int(j.get("expires_in", 86400)) - 120,
        "refresh_expires": now + int(j.get("refresh_expires_in", 31536000)),
        "open_id": j.get("open_id", ""),
        "scope": j.get("scope", ""),
        "connected_at": now,
    }


def _youtube_profile(acc):
    st, _, j = net.request("GET", "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
                           headers={"Authorization": "Bearer " + acc["access_token"]})
    if st == 200 and isinstance(j, dict) and j.get("items"):
        sn = j["items"][0]["snippet"]
        acc["name"] = sn.get("title", "")
        acc["channel_id"] = j["items"][0]["id"]
        acc["avatar"] = ((sn.get("thumbnails") or {}).get("default") or {}).get("url", "")
    else:
        acc["name"] = "(no channel found)"


def _tiktok_profile(acc):
    st, _, j = net.request("GET", "https://open.tiktokapis.com/v2/user/info/?fields=open_id,avatar_url,display_name",
                           headers={"Authorization": "Bearer " + acc["access_token"]})
    if st == 200 and isinstance(j, dict):
        u = (j.get("data") or {}).get("user") or {}
        acc["name"] = u.get("display_name", "")
        acc["avatar"] = u.get("avatar_url", "")


def token(platform):
    """A valid access token, refreshed when needed."""
    with _refresh_lock:
        acc = store.accounts.get(platform)
        if not acc:
            raise NotConnected("%s is not connected" % ("YouTube" if platform == "youtube" else "TikTok"))
        if time.time() < acc.get("expires", 0):
            return acc["access_token"]
        if not acc.get("refresh_token"):
            acc["broken"] = True
            store.save_accounts()
            raise NotConnected("Please connect the account again")
        if platform == "youtube":
            st, _, j = net.request("POST", "https://oauth2.googleapis.com/token", form={
                "client_id": store.key("google_client_id"),
                "client_secret": store.key("google_client_secret"),
                "refresh_token": acc["refresh_token"],
                "grant_type": "refresh_token",
            })
            if st != 200 or "access_token" not in (j or {}):
                acc["broken"] = True
                store.save_accounts()
                raise NotConnected("Google sign-in expired (%s). Connect YouTube again" % (j or {}).get("error", st))
            acc["access_token"] = j["access_token"]
            acc["expires"] = time.time() + int(j.get("expires_in", 3600)) - 60
            if j.get("refresh_token"):
                acc["refresh_token"] = j["refresh_token"]
        else:
            st, _, j = _tiktok_oauth("refresh", {"refresh_token": acc["refresh_token"]})
            if st != 200 or "access_token" not in (j or {}):
                acc["broken"] = True
                store.save_accounts()
                raise NotConnected("TikTok sign-in expired (%s). Connect TikTok again" % (j or {}).get("error", st))
            keep = {k: acc[k] for k in ("name", "avatar", "username") if k in acc}
            acc.clear()
            acc.update(_tiktok_acc(j, time.time()))
            acc.update(keep)
        acc.pop("broken", None)
        store.save_accounts()
        return acc["access_token"]


def disconnect(platform):
    acc = store.accounts.get(platform)
    if acc and platform == "tiktok":
        try:
            _tiktok_oauth("revoke", {"token": acc.get("access_token", "")}, timeout=15)
        except Exception:
            pass
    if acc and platform == "youtube":
        try:
            net.request("POST", "https://oauth2.googleapis.com/revoke",
                        form={"token": acc.get("refresh_token") or acc.get("access_token", "")}, timeout=15)
        except Exception:
            pass
    store.accounts[platform] = None
    store.save_accounts()

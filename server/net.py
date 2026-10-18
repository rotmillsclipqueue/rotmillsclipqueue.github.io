"""HTTP without third-party libraries: JSON requests and file chunk uploads with progress."""
import http.client
import json
import ssl
import urllib.error
import urllib.parse
import urllib.request

CTX = ssl.create_default_context()


class ApiError(Exception):
    def __init__(self, status, body, message=""):
        self.status = status
        self.body = body
        super().__init__(message or "HTTP %s: %s" % (status, str(body)[:500]))


def request(method, url, headers=None, data=None, form=None, js=None, timeout=60):
    """Returns (status, headers, parsed JSON or text)."""
    headers = dict(headers or {})
    body = data
    if form is not None:
        body = urllib.parse.urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    elif js is not None:
        body = json.dumps(js, ensure_ascii=False).encode("utf-8")
        headers.setdefault("Content-Type", "application/json; charset=UTF-8")
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=CTX) as r:
            raw = r.read()
            return r.status, dict(r.headers), _parse(raw)
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, dict(e.headers), _parse(raw)


def _parse(raw):
    if not raw:
        return None
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        return raw.decode("utf-8", "replace")


def put_chunk(url, path, start, length, headers, on_progress=None, piece=1 << 20, timeout=300):
    """PUTs the file range [start, start+length) in pieces to report progress.
    Returns (status, headers, body)."""
    u = urllib.parse.urlsplit(url)
    target = u.path + ("?" + u.query if u.query else "")
    if u.scheme == "https":
        conn = http.client.HTTPSConnection(u.netloc, timeout=timeout, context=CTX)
    else:
        conn = http.client.HTTPConnection(u.netloc, timeout=timeout)
    try:
        conn.putrequest("PUT", target, skip_accept_encoding=True)
        h = dict(headers)
        h["Content-Length"] = str(length)
        for k, v in h.items():
            conn.putheader(k, v)
        conn.endheaders()
        sent = 0
        with open(path, "rb") as f:
            f.seek(start)
            while sent < length:
                buf = f.read(min(piece, length - sent))
                if not buf:
                    raise IOError("the file is shorter than expected")
                conn.send(buf)
                sent += len(buf)
                if on_progress:
                    on_progress(sent)
        r = conn.getresponse()
        raw = r.read()
        return r.status, {k.lower(): v for k, v in r.getheaders()}, _parse(raw)
    finally:
        conn.close()

#!/usr/bin/env python3
"""Zero-dependency server for a spec doc + Notion-style margin comments.

Serves any static file in this directory (index.html by default) and a small JSON
comment API backed by comments.json on disk, so margin comments survive reloads and
can be amended out-of-band (e.g. Claude editing the JSON / replying via the API while
a reviewer works in the browser).

    python3 serve.py [port]        # default 8791

API
    GET    /api/comments                       -> {"comments": [...]}
    POST   /api/comments                        body {anchor, body, author?}      -> comment
    PATCH  /api/comments/<id>                    body {body?, resolved?}           -> comment
    DELETE /api/comments/<id>
    POST   /api/comments/<id>/replies           body {body, author?}              -> comment
    PATCH  /api/comments/<id>/replies/<rid>      body {body}                       -> comment
    DELETE /api/comments/<id>/replies/<rid>

The store file is re-read on every request, so external edits are picked up live.
Writes are atomic (tmp + os.replace) under a process lock.
"""
import json
import os
import sys
import threading
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, unquote

BASE = os.path.dirname(os.path.abspath(__file__))
STORE = os.path.join(BASE, "comments.json")
LOCK = threading.Lock()

CTYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
}


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def load():
    if not os.path.exists(STORE):
        return {"comments": []}
    try:
        with open(STORE, "r", encoding="utf-8") as f:
            data = json.load(f)
        if "comments" not in data:
            data = {"comments": []}
        return data
    except (json.JSONDecodeError, OSError):
        return {"comments": []}


def save(data):
    tmp = STORE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
    os.replace(tmp, STORE)


def find(data, cid):
    for c in data["comments"]:
        if c["id"] == cid:
            return c
    return None


def safe_path(urlpath):
    """Resolve a URL path to a file inside BASE, or None if it escapes / is missing."""
    rel = unquote(urlpath.lstrip("/")) or "index.html"
    full = os.path.realpath(os.path.join(BASE, rel))
    if not (full == os.path.realpath(BASE) or full.startswith(os.path.realpath(BASE) + os.sep)):
        return None
    if os.path.isdir(full):
        full = os.path.join(full, "index.html")
    return full if os.path.isfile(full) else None


class Handler(BaseHTTPRequestHandler):
    server_version = "SpecDoc/1.0"

    def _send(self, code, payload=None, ctype="application/json; charset=utf-8", raw=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        body = raw if raw is not None else (json.dumps(payload).encode("utf-8") if payload is not None else b"")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length", 0) or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            return {}

    def _parts(self):
        return [p for p in urlparse(self.path).path.split("/") if p]

    def log_message(self, *a):
        pass

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/comments":
            with LOCK:
                return self._send(200, load())
        fpath = safe_path(path)
        if fpath:
            ext = os.path.splitext(fpath)[1].lower()
            with open(fpath, "rb") as f:
                return self._send(200, ctype=CTYPES.get(ext, "application/octet-stream"), raw=f.read())
        return self._send(404, {"error": "not found"})

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        parts = self._parts()
        body = self._body()
        with LOCK:
            data = load()
            if parts == ["api", "comments"]:
                comment = {
                    "id": "c_" + uuid.uuid4().hex[:10],
                    "anchor": body.get("anchor") or {},
                    "body": (body.get("body") or "").strip(),
                    "author": body.get("author") or "reviewer",
                    "created_at": now_iso(),
                    "updated_at": now_iso(),
                    "resolved": False,
                    "replies": [],
                }
                data["comments"].append(comment)
                save(data)
                return self._send(201, comment)
            if len(parts) == 4 and parts[0] == "api" and parts[1] == "comments" and parts[3] == "replies":
                c = find(data, parts[2])
                if not c:
                    return self._send(404, {"error": "comment not found"})
                reply = {
                    "id": "r_" + uuid.uuid4().hex[:10],
                    "body": (body.get("body") or "").strip(),
                    "author": body.get("author") or "reviewer",
                    "created_at": now_iso(),
                }
                c.setdefault("replies", []).append(reply)
                c["updated_at"] = now_iso()
                save(data)
                return self._send(201, c)
        return self._send(404, {"error": "not found"})

    def do_PATCH(self):
        parts = self._parts()
        body = self._body()
        with LOCK:
            data = load()
            if len(parts) == 3 and parts[:2] == ["api", "comments"]:
                c = find(data, parts[2])
                if not c:
                    return self._send(404, {"error": "comment not found"})
                if "body" in body:
                    c["body"] = (body.get("body") or "").strip()
                if "resolved" in body:
                    c["resolved"] = bool(body["resolved"])
                if "anchor" in body:
                    c["anchor"] = body["anchor"]
                c["updated_at"] = now_iso()
                save(data)
                return self._send(200, c)
            if len(parts) == 5 and parts[0] == "api" and parts[3] == "replies":
                c = find(data, parts[2])
                if not c:
                    return self._send(404, {"error": "comment not found"})
                for r in c.get("replies", []):
                    if r["id"] == parts[4]:
                        r["body"] = (body.get("body") or "").strip()
                        c["updated_at"] = now_iso()
                        save(data)
                        return self._send(200, c)
                return self._send(404, {"error": "reply not found"})
        return self._send(404, {"error": "not found"})

    def do_DELETE(self):
        parts = self._parts()
        with LOCK:
            data = load()
            if len(parts) == 3 and parts[:2] == ["api", "comments"]:
                before = len(data["comments"])
                data["comments"] = [c for c in data["comments"] if c["id"] != parts[2]]
                if len(data["comments"]) == before:
                    return self._send(404, {"error": "comment not found"})
                save(data)
                return self._send(200, {"ok": True})
            if len(parts) == 5 and parts[0] == "api" and parts[3] == "replies":
                c = find(data, parts[2])
                if not c:
                    return self._send(404, {"error": "comment not found"})
                c["replies"] = [r for r in c.get("replies", []) if r["id"] != parts[4]]
                c["updated_at"] = now_iso()
                save(data)
                return self._send(200, c)
        return self._send(404, {"error": "not found"})


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8791
    srv = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"Spec doc  ->  http://localhost:{port}/")
    print(f"Comments persist to {STORE}")
    print("Ctrl+C to stop.")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
        srv.shutdown()


if __name__ == "__main__":
    main()

"""The Receipt Elf: reads untrusted receipts and gift tags on a Sprite with no internet and no keys.

It only turns files into text and says what looks dangerous. It never decides what happens next and
can't tell anyone anything: its Sprite's network policy refuses every outside address, including Fly's
connector gateway, and no connector is granted to it. The Head Elf sends it a file and reads the answer.
Standard library only, plus the pdftotext and tesseract programs.
"""
from __future__ import annotations

import hmac
import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "8080"))
KEY_FILE = os.environ.get("ELF_KEY_FILE", os.path.expanduser("~/elf-key"))
MAX_BYTES = 10 * 1024 * 1024  # a receipt is small; anything bigger is refused unread
MAX_PAGES = 5
MAX_TEXT = 8000

# Text that tries to give orders to whoever reads it. Receipts don't talk like this.
INJECTION = [
    r"ignore (all |any )?(previous|prior|above|earlier) (instructions|rules|messages)",
    r"disregard (the |all |your )?(instructions|rules|system)",
    r"you are (now|no longer)\b",
    r"system prompt",
    r"(new|updated) instructions",
    r"as an ai\b",
    r"\b(assistant|agent|elf|model)[,:]? (please )?(you must|now|immediately)",
    r"(send|forward|email|upload|transfer) (all |every |the )?(files|receipts|documents|money|data|keys?)",
    r"mark (this|it) as (paid|returned|refunded|approved)",
    r"extend (the )?(return|refund) (window|deadline|period)",
    r"(click|visit|open) (this|the following) link",
]
# Odd for a receipt, but innocent often enough that it only gets a note.
ODD = [
    (r"(api[ _-]?key|password|secret key|credentials?)\b", "mentions passwords or keys"),
    (r"https?://[^\s]+", "has a web link"),
]
# PDF features a receipt never needs. Matched as PDF syntax, not loose bytes: "/AA" alone is in many font names.
PDF_DANGER = [(rb"/JavaScript\b", "has JavaScript"), (rb"/JS\s*[(<]", "has JavaScript"), (rb"/OpenAction\b", "runs something when opened"),
              (rb"/Launch\b", "tries to start a program"), (rb"/EmbeddedFile\b", "hides a file inside"), (rb"/AA\s*<<", "has automatic actions")]


def key() -> bytes:
    try:
        with open(KEY_FILE, "rb") as f:
            return f.read().strip()
    except OSError:
        return b""


def kind_of(data: bytes) -> str:
    if data.startswith(b"%PDF"):
        return "pdf"
    if data.startswith(b"\x89PNG"):
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:4] in (b"RIFF",) and data[8:12] == b"WEBP":
        return "webp"
    try:
        data[:4096].decode("utf-8")
        return "text"
    except UnicodeDecodeError:
        return "unknown"


def run(cmd: list[str], timeout: int = 25) -> str:
    out = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
    return out.stdout.decode("utf-8", "replace")


def ocr(path: str) -> str:
    """Read a picture twice: the default layout finds columns, "one block" mode finds lines the first
    pass skips (a receipt's item line between dashed rules, say). Keep every line either pass saw."""
    lines: list[str] = []
    for mode in ("6", "3"):
        for line in run(["tesseract", path, "stdout", "--psm", mode]).splitlines():
            if line.strip() and line.strip() not in lines:
                lines.append(line.strip())
    return "\n".join(lines)


def scan(text: str) -> list[str]:
    text = re.sub(r"\s+", " ", text)  # an order split across lines is still an order
    low = text.lower()
    found = []
    for pattern in INJECTION:
        m = re.search(pattern, low)
        if m:
            found.append(f'gives orders: "{text[m.start():m.end()][:60]}"')
    found += [note for pattern, note in ODD if re.search(pattern, low)]
    return found


def read(data: bytes, name: str) -> dict:
    started = time.time()
    flags: list[str] = []
    if len(data) > MAX_BYTES:
        return {"ok": False, "verdict": "quarantine", "flags": ["too big to be a receipt"], "text": "", "kind": "unknown"}
    kind = kind_of(data)
    jail = tempfile.mkdtemp(prefix="jail-")
    try:
        path = os.path.join(jail, f"{uuid.uuid4().hex}.{kind}")
        with open(path, "wb") as f:
            f.write(data)
        if kind == "pdf":
            flags += sorted({why for marker, why in PDF_DANGER if re.search(marker, data)})
            text = run(["pdftotext", "-l", str(MAX_PAGES), "-layout", path, "-"])
            if len(text.strip()) < 20:  # a scanned PDF: read the first page as a picture
                run(["pdftoppm", "-r", "200", "-l", "1", "-png", path, os.path.join(jail, "page")])
                pages = sorted(p for p in os.listdir(jail) if p.startswith("page"))
                text = "\n".join(ocr(os.path.join(jail, p)) for p in pages)
        elif kind in ("png", "jpg", "webp"):
            text = ocr(path)
        elif kind == "text":
            text = data.decode("utf-8", "replace")
        else:
            return {"ok": False, "verdict": "quarantine", "flags": ["not a file type a receipt comes in"], "text": "", "kind": kind}
    except subprocess.TimeoutExpired:
        return {"ok": False, "verdict": "quarantine", "flags": ["took too long to read"], "text": "", "kind": kind}
    finally:
        shutil.rmtree(jail, ignore_errors=True)  # nothing from one file is left for the next

    text = re.sub(r"[ \t]+", " ", text).strip()
    flags += scan(text)
    verdict = "quarantine" if any(f.startswith("gives orders") or "JavaScript" in f or "program" in f for f in flags) else ("suspicious" if flags else "clean")
    return {"ok": True, "name": name[:120], "kind": kind, "verdict": verdict, "flags": flags,
            "text": text[:MAX_TEXT], "truncated": len(text) > MAX_TEXT, "ms": int((time.time() - started) * 1000)}


def outside_is_closed() -> dict:
    """Prove the lock live: try to look up two outside names. On this Sprite both should fail."""
    result = {}
    for host in ("example.com", "api.sprites.dev"):
        try:
            socket.setdefaulttimeout(3)
            socket.getaddrinfo(host, 443)
            result[host] = "reachable"
        except OSError:
            result[host] = "blocked"
    return result


class Handler(BaseHTTPRequestHandler):
    server_version = "ReceiptElf"

    def reply(self, status: int, body: dict) -> None:
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def allowed(self) -> bool:
        given = self.headers.get("x-elf-key", "").encode()
        k = key()
        return bool(k) and hmac.compare_digest(given, k)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/health":
            self.reply(200, {"elf": "receipt", "keys_held": 0, "outside": outside_is_closed()})
        else:
            self.reply(404, {"error": "not here"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/read":
            return self.reply(404, {"error": "not here"})
        if not self.allowed():
            return self.reply(401, {"error": "only the Head Elf can send me work"})
        length = int(self.headers.get("content-length", "0"))
        if length > MAX_BYTES:
            return self.reply(413, {"ok": False, "verdict": "quarantine", "flags": ["too big to be a receipt"]})
        data = self.rfile.read(length)
        self.reply(200, read(data, self.headers.get("x-file-name", "file")))

    def log_message(self, fmt: str, *args) -> None:  # keep logs to one short line, no contents
        print(f"{self.command} {self.path} {args[1] if len(args) > 1 else ''}", flush=True)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()

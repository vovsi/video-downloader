#!/usr/bin/env python3
"""Chrome Native Messaging host that runs yt-dlp downloads for the extension.

Protocol: each message is a 32-bit native-endian length followed by UTF-8 JSON.
Incoming commands:
  {"cmd": "ping"}
  {"cmd": "download", "id", "url", "filename", "outDir", "format", "headers": {...},
   "cookiesFromBrowser", "concurrentFragments"}
  {"cmd": "cancel", "id"}
  {"cmd": "reveal", "path"}
Outgoing events:
  {"event": "pong", "version", "ytdlp"}
  {"event": "progress", "id", "percent", "speed", "eta"}
  {"event": "done", "id", "path"}
  {"event": "error", "id", "message"}
"""

import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import threading

VERSION = "1.0.0"
DEFAULT_OUT_DIR = os.path.expanduser("~/Downloads/Videos")
PROGRESS_PREFIX = "VDPROG "
FILEPATH_PREFIX = "VDFILE "

_write_lock = threading.Lock()
_jobs = {}
_jobs_lock = threading.Lock()


def send(msg):
    data = json.dumps(msg, ensure_ascii=False).encode("utf-8")
    with _write_lock:
        sys.stdout.buffer.write(struct.pack("=I", len(data)))
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) < 4:
        return None
    (length,) = struct.unpack("=I", raw_len)
    return json.loads(sys.stdin.buffer.read(length).decode("utf-8"))


def find_ytdlp():
    return shutil.which("yt-dlp") or shutil.which("yt-dlp", path="/opt/homebrew/bin:/usr/local/bin")


def sanitize(name):
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', " ", name or "").strip(" .")
    return re.sub(r"\s+", " ", name)[:180] or "video"


def build_command(ytdlp, msg):
    out_dir = os.path.expanduser(msg.get("outDir") or DEFAULT_OUT_DIR)
    os.makedirs(out_dir, exist_ok=True)
    template = os.path.join(out_dir, sanitize(msg.get("filename")) + ".%(ext)s")

    cmd = [
        ytdlp,
        "--newline",
        "--progress",  # --print below implies --quiet; keep progress lines
        "--no-update",
        "--no-playlist",
        "--no-mtime",
        "--merge-output-format", "mp4",
        "-N", str(int(msg.get("concurrentFragments") or 8)),
        "-f", msg.get("format") or "bv*+ba/b",
        "-o", template,
        "--progress-template",
        "download:" + PROGRESS_PREFIX + "%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
        "--print", "after_move:" + FILEPATH_PREFIX + "%(filepath)s",
    ]
    for key, value in (msg.get("headers") or {}).items():
        if not value:
            continue
        if key.lower() == "referer":
            cmd += ["--referer", value]
        elif key.lower() == "user-agent":
            cmd += ["--user-agent", value]
        else:
            cmd += ["--add-header", f"{key}:{value}"]
    if msg.get("cookiesFromBrowser"):
        cmd += ["--cookies-from-browser", msg["cookiesFromBrowser"]]
    cmd.append(msg["url"])
    return cmd


def run_download(msg):
    job_id = msg["id"]
    ytdlp = find_ytdlp()
    if not ytdlp:
        send({"event": "error", "id": job_id, "message": "yt-dlp not found (brew install yt-dlp ffmpeg)"})
        return

    env = dict(os.environ)
    env["PATH"] = env.get("PATH", "") + ":/opt/homebrew/bin:/usr/local/bin"
    try:
        proc = subprocess.Popen(
            build_command(ytdlp, msg),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=env,
            text=True,
            encoding="utf-8",
            errors="replace",
            start_new_session=True,
        )
    except OSError as e:
        send({"event": "error", "id": job_id, "message": str(e)})
        return

    with _jobs_lock:
        _jobs[job_id] = proc

    final_path = None
    last_lines = []
    for line in proc.stdout:
        line = line.rstrip()
        if line.startswith(PROGRESS_PREFIX):
            percent, speed, eta = (line[len(PROGRESS_PREFIX):].split("|") + ["", "", ""])[:3]
            try:
                pct = float(percent.strip().rstrip("%"))
            except ValueError:
                pct = None
            send({"event": "progress", "id": job_id, "percent": pct, "speed": speed.strip(), "eta": eta.strip()})
        elif line.startswith(FILEPATH_PREFIX):
            final_path = line[len(FILEPATH_PREFIX):]
        elif line:
            last_lines = (last_lines + [line])[-5:]

    code = proc.wait()
    with _jobs_lock:
        cancelled = _jobs.pop(job_id, None) is None
    if cancelled:
        send({"event": "error", "id": job_id, "message": "cancelled"})
    elif code == 0:
        send({"event": "done", "id": job_id, "path": final_path})
    else:
        send({"event": "error", "id": job_id, "message": "\n".join(last_lines) or f"yt-dlp exit code {code}"})


def cancel(job_id):
    with _jobs_lock:
        proc = _jobs.pop(job_id, None)
    if proc and proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            proc.terminate()


def reveal(path):
    if not path or not os.path.exists(path):
        path = os.path.dirname(path or "") or DEFAULT_OUT_DIR
    if sys.platform == "darwin":
        subprocess.Popen(["open", "-R", path])
    else:
        subprocess.Popen(["xdg-open", os.path.dirname(path) if os.path.isfile(path) else path])


def main():
    while True:
        msg = read_message()
        if msg is None:
            break
        cmd = msg.get("cmd")
        if cmd == "ping":
            ytdlp = find_ytdlp()
            ver = None
            if ytdlp:
                ver = subprocess.run([ytdlp, "--version"], capture_output=True, text=True).stdout.strip()
            send({"event": "pong", "version": VERSION, "ytdlp": ver})
        elif cmd == "download":
            threading.Thread(target=run_download, args=(msg,), daemon=True).start()
        elif cmd == "cancel":
            cancel(msg.get("id"))
        elif cmd == "reveal":
            reveal(msg.get("path"))
    # Browser closed the port: running yt-dlp processes live in their own
    # sessions and finish on their own.


if __name__ == "__main__":
    main()

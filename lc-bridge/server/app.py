from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import signal
import socket
import sqlite3
import struct
import time
import urllib.parse
import zipfile
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
CONFIG_PATH = Path(os.environ.get("LC_CONFIG", BASE_DIR / "config.json"))
DB_PATH = Path(os.environ.get("LC_DB", BASE_DIR / "data.db"))
SKILLS_PATH = Path(os.environ.get("LC_SKILLS", BASE_DIR / "skills.json"))
STATIC_DIR = BASE_DIR / "static"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


def load_config() -> dict:
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def load_skills() -> list[dict]:
    if not SKILLS_PATH.is_file():
        return []
    try:
        return json.loads(SKILLS_PATH.read_text(encoding="utf-8"))
    except Exception:
        return []


def save_skills(skills: list[dict]) -> None:
    SKILLS_PATH.write_text(json.dumps(skills, ensure_ascii=False, indent=2), encoding="utf-8")


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, iters_s, salt_b64, hash_b64 = stored.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        dk = hashlib.pbkdf2_hmac(
            "sha256",
            password.encode("utf-8"),
            base64.b64decode(salt_b64),
            int(iters_s),
        )
        return hmac.compare_digest(dk, base64.b64decode(hash_b64))
    except Exception:
        return False


def init_db(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            workspaces TEXT DEFAULT '[]',
            mcp_config TEXT DEFAULT '{}',
            skill_config TEXT DEFAULT '{}',
            system_prompt TEXT DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            model TEXT NOT NULL,
            active_skill TEXT DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            conv_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            reasoning TEXT DEFAULT '',
            meta TEXT DEFAULT '{}',
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conv_id, id);
        """
    )
    conn.commit()
    for col_def in (
        "active_skill TEXT DEFAULT ''",
        "mode TEXT DEFAULT 'chat'",
        "workspace TEXT DEFAULT ''",
        "project_id TEXT DEFAULT ''",
        # 滚动摘要：被裁掉的历史不再直接丢弃，而是压缩进这一列，
        # 每轮作为一条消息注入到上下文最前面，模型始终知道"之前发生了什么"。
        "rolling_summary TEXT DEFAULT ''",
        "rolling_upto INTEGER DEFAULT 0",
        "rolling_at INTEGER DEFAULT 0",
        # 进行中任务：服务端重启后凭此告知前端"上一轮没跑完"，避免静默丢失
        "pending_job_id TEXT DEFAULT ''",
        "pending_created_at INTEGER DEFAULT 0",
    ):
        try:
            conn.execute(f"ALTER TABLE conversations ADD COLUMN {col_def}")
            conn.commit()
        except sqlite3.OperationalError:
            pass


def _json_loads_safe(raw: str, default):
    try:
        v = json.loads(raw or "")
        return v if isinstance(v, type(default)) else default
    except Exception:
        return default


def _norm_ws(p: str) -> str:
    return str(p or "").strip().rstrip("\\/")


def _ws_basename(p: str) -> str:
    parts = [x for x in re.split(r"[\\/]+", str(p or "").strip()) if x]
    return parts[-1] if parts else str(p or "未命名项目")


def _row_to_project(r) -> dict:
    return {
        "id": r[0],
        "name": r[1],
        "workspaces": _json_loads_safe(r[2], []),
        "mcp_config": _json_loads_safe(r[3], {}),
        "skill_config": _json_loads_safe(r[4], {}),
        "system_prompt": r[5] or "",
        "created_at": r[6],
        "updated_at": r[7],
    }


def sync_projects_from_conversations(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute(
        "SELECT id, name, workspaces, mcp_config, skill_config, COALESCE(system_prompt,''), created_at, updated_at FROM projects ORDER BY updated_at DESC"
    ).fetchall()
    projects = [_row_to_project(r) for r in rows]
    ws_to_pid: dict[str, str] = {}
    for p in projects:
        for w in p["workspaces"]:
            nw = _norm_ws(w).lower()
            if nw and nw not in ws_to_pid:
                ws_to_pid[nw] = p["id"]
    conv_rows = conn.execute(
        "SELECT id, COALESCE(mode,'chat'), COALESCE(workspace,''), COALESCE(project_id,''), created_at FROM conversations"
    ).fetchall()
    changed = False
    now = int(time.time())
    for cid, c_mode, c_ws, c_pid, c_ts in conv_rows:
        if c_mode != "agent" or not c_ws.strip():
            continue
        nw = _norm_ws(c_ws).lower()
        target_pid = c_pid
        if target_pid and not any(p["id"] == target_pid for p in projects):
            target_pid = ""
        if not target_pid:
            target_pid = ws_to_pid.get(nw, "")
        if not target_pid:
            target_pid = secrets.token_hex(6)
            pname = _ws_basename(c_ws)
            ws_list = [c_ws.strip()]
            conn.execute(
                "INSERT INTO projects(id, name, workspaces, mcp_config, skill_config, system_prompt, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                (target_pid, pname, json.dumps(ws_list, ensure_ascii=False), '{"use_default":true}', '{"use_default":true}', "", c_ts or now, now),
            )
            projects.append({
                "id": target_pid,
                "name": pname,
                "workspaces": ws_list,
                "mcp_config": {"use_default": True},
                "skill_config": {"use_default": True},
                "system_prompt": "",
                "created_at": c_ts or now,
                "updated_at": now,
            })
            ws_to_pid[nw] = target_pid
            changed = True
        if target_pid != c_pid:
            conn.execute("UPDATE conversations SET project_id = ? WHERE id = ?", (target_pid, cid))
            changed = True
    if changed:
        conn.commit()
    return projects


class BridgeHub:
    def __init__(self, secret: str):
        self.secret = secret
        self.reader = None
        self.writer = None
        self.write_lock = asyncio.Lock()
        self.pending_rpc: dict[str, asyncio.Future] = {}
        self.stream_queues: dict[str, asyncio.Queue] = {}
        self.connected_at: float | None = None

    @property
    def online(self) -> bool:
        return self.writer is not None and not self.writer.is_closing()

    async def send_ws_frame(self, opcode: int, payload: bytes) -> None:
        if not self.online:
            raise RuntimeError("PC bridge is offline")
        length = len(payload)
        header = bytearray([0x80 | (opcode & 0x0F)])
        if length < 126:
            header.append(length)
        elif length < 65536:
            header.append(126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", length))
        async with self.write_lock:
            if not self.online:
                raise RuntimeError("PC bridge is offline")
            self.writer.write(bytes(header) + payload)
            await self.writer.drain()

    async def send_json(self, obj: dict) -> None:
        await self.send_ws_frame(0x1, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    async def rpc(self, msg_type: str, payload: dict, timeout: float = 20.0) -> dict:
        if not self.online:
            raise RuntimeError("PC bridge is offline")
        req_id = secrets.token_hex(8)
        fut = asyncio.get_running_loop().create_future()
        self.pending_rpc[req_id] = fut
        try:
            await self.send_json({"type": msg_type, "id": req_id, **payload})
            return await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self.pending_rpc.pop(req_id, None)

    async def handle_connection(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        if self.writer and not self.writer.is_closing():
            try:
                self.writer.close()
            except Exception:
                pass
        self.reader = reader
        self.writer = writer
        self.connected_at = time.time()
        for q in list(self.stream_queues.values()):
            await q.put({"type": "_ws_reconnected"})
        try:
            while True:
                opcode, data = await self._read_frame(reader)
                if opcode == 0x8:  # close
                    break
                if opcode == 0x9:  # ping
                    await self.send_ws_frame(0xA, data)
                    continue
                if opcode == 0xA:  # pong
                    continue
                if opcode in (0x1, 0x2):
                    msg = json.loads(data.decode("utf-8"))
                    req_id = msg.get("id")
                    if req_id in self.pending_rpc:
                        fut = self.pending_rpc.pop(req_id)
                        if not fut.done():
                            fut.set_result(msg)
                    elif req_id in self.stream_queues:
                        await self.stream_queues[req_id].put(msg)
        except Exception:
            pass
        finally:
            if self.writer is writer:
                self.writer = None
                self.reader = None
                self.connected_at = None
            for q in list(self.stream_queues.values()):
                await q.put({"type": "_ws_disconnected"})
            for fut in list(self.pending_rpc.values()):
                if not fut.done():
                    fut.set_exception(RuntimeError("PC bridge disconnected"))
            try:
                writer.close()
            except Exception:
                pass

    @staticmethod
    async def _read_frame(reader: asyncio.StreamReader) -> tuple[int, bytes]:
        b1, b2 = await reader.readexactly(2)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack("!H", await reader.readexactly(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", await reader.readexactly(8))[0]
        if length > 16 * 1024 * 1024:
            raise ValueError("Frame too large")
        mask = await reader.readexactly(4) if masked else b""
        payload = bytearray(await reader.readexactly(length))
        if masked:
            for i in range(length):
                payload[i] ^= mask[i & 3]
        return opcode, bytes(payload)


class AppServer:
    def __init__(self, cfg: dict, db: sqlite3.Connection):
        self.cfg = cfg
        self.db = db
        self.hub = BridgeHub(cfg["bridge_secret"])
        self.login_failures: dict[str, list[float]] = {}
        self.active_conv_jobs: dict[str, str] = {}
        self.job_states: dict[str, dict] = {}

    def _client_ip(self, headers: dict, writer: asyncio.StreamWriter) -> str:
        xff = headers.get("x-real-ip") or headers.get("x-forwarded-for", "").split(",")[0].strip()
        if xff:
            return xff
        peer = writer.get_extra_info("peername")
        return peer[0] if peer else "unknown"

    def _is_rate_limited(self, ip: str) -> bool:
        now = time.time()
        window = 900.0  # 15 min
        recent = [t for t in self.login_failures.get(ip, []) if now - t < window]
        self.login_failures[ip] = recent
        return len(recent) >= 5

    def _record_failure(self, ip: str) -> None:
        self.login_failures.setdefault(ip, []).append(time.time())

    def _clear_failures(self, ip: str) -> None:
        self.login_failures.pop(ip, None)

    def _get_session_user(self, headers: dict) -> str | None:
        cookie_hdr = headers.get("cookie", "")
        token = None
        for part in cookie_hdr.split(";"):
            k, _, v = part.strip().partition("=")
            if k == "lc_session":
                token = v
                break
        if not token:
            return None
        now = int(time.time())
        row = self.db.execute(
            "SELECT username, expires_at FROM sessions WHERE token = ?", (token,)
        ).fetchone()
        if not row or row[1] < now:
            if row:
                self.db.execute("DELETE FROM sessions WHERE token = ?", (token,))
                self.db.commit()
            return None
        return row[0]

    async def handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        sock = writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except Exception:
                pass
        try:
            raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=15)
        except Exception:
            writer.close()
            return

        lines = raw_head.decode("utf-8", "replace").split("\r\n")
        if not lines or " " not in lines[0]:
            writer.close()
            return
        parts = lines[0].split(" ", 2)
        if len(parts) < 2:
            writer.close()
            return
        method, raw_target = parts[0].upper(), parts[1]
        headers: dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        parsed = urllib.parse.urlparse(raw_target)
        path = parsed.path
        query_params = urllib.parse.parse_qs(parsed.query)

        if path == "/ws/bridge" and headers.get("upgrade", "").lower() == "websocket":
            sec_hdr = headers.get("x-bridge-secret", "")
            ws_key = headers.get("sec-websocket-key", "")
            if not hmac.compare_digest(sec_hdr, self.cfg["bridge_secret"]) or not ws_key:
                await self._send_json(writer, 403, {"error": "Forbidden"})
                writer.close()
                return
            accept = base64.b64encode(hashlib.sha1((ws_key + WS_GUID).encode("ascii")).digest()).decode("ascii")
            resp = (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
            ).encode("ascii")
            writer.write(resp)
            await writer.drain()
            await self.hub.handle_connection(reader, writer)
            return

        body = b""
        content_len = int(headers.get("content-length", "0") or "0")
        if content_len > 16 * 1024 * 1024:
            await self._send_json(writer, 413, {"error": "Payload too large"})
            writer.close()
            return
        if content_len > 0:
            try:
                body = await asyncio.wait_for(reader.readexactly(content_len), timeout=30)
            except Exception:
                writer.close()
                return

        try:
            await self._dispatch(method, path, query_params, headers, body, writer)
        except Exception as exc:
            try:
                await self._send_json(writer, 500, {"error": str(exc)})
            except Exception:
                pass
        finally:
            try:
                writer.close()
            except Exception:
                pass

    async def _dispatch(
        self,
        method: str,
        path: str,
        query_params: dict[str, list[str]],
        headers: dict[str, str],
        body: bytes,
        writer: asyncio.StreamWriter,
    ) -> None:
        if path == "/api/health":
            await self._send_json(writer, 200, {"status": "ok", "bridge_online": self.hub.online})
            return

        if path == "/api/auth/login" and method == "POST":
            ip = self._client_ip(headers, writer)
            if self._is_rate_limited(ip):
                await self._send_json(writer, 429, {"error": "尝试次数过多，请 15 分钟后再试"})
                return
            data = json.loads(body.decode("utf-8") or "{}")
            user = str(data.get("username", "")).strip()
            pw = str(data.get("password", ""))
            remember = bool(data.get("remember", True))
            if not hmac.compare_digest(user, self.cfg["username"]) or not verify_password(pw, self.cfg["password_hash"]):
                self._record_failure(ip)
                await self._send_json(writer, 401, {"error": "用户名或密码错误"})
                return
            self._clear_failures(ip)
            token = secrets.token_urlsafe(32)
            max_age = 2592000 if remember else 43200
            exp = int(time.time()) + max_age
            self.db.execute("DELETE FROM sessions WHERE expires_at < ?", (int(time.time()),))
            self.db.execute("INSERT INTO sessions(token, username, expires_at) VALUES (?,?,?)", (token, user, exp))
            self.db.commit()
            secure_flag = "; Secure" if self.cfg.get("cookie_secure", True) else ""
            cookie = f"lc_session={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{secure_flag}"
            await self._send_json(writer, 200, {"ok": True, "username": user}, extra_headers={"Set-Cookie": cookie})
            return

        if path == "/api/auth/logout" and method == "POST":
            cookie_hdr = headers.get("cookie", "")
            for part in cookie_hdr.split(";"):
                k, _, v = part.strip().partition("=")
                if k == "lc_session" and v:
                    self.db.execute("DELETE FROM sessions WHERE token = ?", (v,))
                    self.db.commit()
            secure_flag = "; Secure" if self.cfg.get("cookie_secure", True) else ""
            cookie = f"lc_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0{secure_flag}"
            await self._send_json(writer, 200, {"ok": True}, extra_headers={"Set-Cookie": cookie})
            return

        if path == "/api/auth/me" and method == "GET":
            user = self._get_session_user(headers)
            if not user:
                await self._send_json(writer, 401, {"error": "Unauthorized"})
                return
            await self._send_json(writer, 200, {"username": user})
            return

        if path.startswith("/api/"):
            user = self._get_session_user(headers)
            if not user:
                await self._send_json(writer, 401, {"error": "Unauthorized"})
                return

            if path == "/api/status" and method == "GET":
                forced_perm = str(self.cfg.get("force_perm") or "").strip().lower() \
                    or os.environ.get("LC_FORCE_PERM", "").strip().lower()
                extra = {"force_perm": forced_perm} if forced_perm in ("readonly", "confirm", "full") else {}
                if not self.hub.online:
                    await self._send_json(writer, 200, {"bridge_online": False, "llama_running": False, **extra})
                    return
                try:
                    res = await self.hub.rpc("status", {}, timeout=8.0)
                    res["bridge_online"] = True
                    res.update(extra)
                    await self._send_json(writer, 200, res)
                except Exception as exc:
                    await self._send_json(writer, 200, {"bridge_online": self.hub.online, "llama_running": False, "error": str(exc), **extra})
                return

            if path == "/api/control" and method == "POST":
                if not self.hub.online:
                    await self._send_json(writer, 503, {"error": "PC 桥接离线，无法控制本机模型"})
                    return
                data = json.loads(body.decode("utf-8") or "{}")
                try:
                    res = await self.hub.rpc("control", data, timeout=75.0)
                    code = 200 if res.get("ok") else 400
                    await self._send_json(writer, code, res)
                except Exception as exc:
                    await self._send_json(writer, 504, {"error": str(exc)})
                return

            if path == "/api/skills" and method == "GET":
                await self._send_json(writer, 200, {"skills": load_skills()})
                return

            if path == "/api/skills" and method == "POST":
                data = json.loads(body.decode("utf-8") or "{}")
                sid = str(data.get("id") or secrets.token_hex(4)).strip()
                name = str(data.get("name") or "").strip()[:60]
                desc = str(data.get("description") or "").strip()[:160]
                triggers = data.get("triggers") or []
                if isinstance(triggers, str):
                    triggers = [t.strip() for t in triggers.split(",") if t.strip()]
                prompt = str(data.get("prompt") or "").strip()[:2000]
                if not name or not prompt:
                    await self._send_json(writer, 400, {"error": "Skill 名称和提示词不能为空"})
                    return
                skills = load_skills()
                existing = next((s for s in skills if s["id"] == sid), None)
                if existing:
                    existing["name"] = name
                    existing["description"] = desc
                    existing["triggers"] = triggers
                    existing["prompt"] = prompt
                else:
                    skills.append({"id": sid, "name": name, "description": desc, "triggers": triggers, "prompt": prompt})
                save_skills(skills)
                await self._send_json(writer, 200, {"ok": True, "skills": skills})
                return

            if path.startswith("/api/skills/") and method == "DELETE":
                sid = path[len("/api/skills/"):].strip()
                skills = [s for s in load_skills() if s["id"] != sid]
                save_skills(skills)
                await self._send_json(writer, 200, {"ok": True, "skills": skills})
                return

            if path == "/api/skills/import" and method == "POST":
                data = json.loads(body.decode("utf-8") or "{}")
                fname = str(data.get("filename") or "skill")
                content_b64 = str(data.get("content_b64") or "")
                raw_bytes = base64.b64decode(content_b64)
                imported: list[dict] = []

                def parse_md_skill(md_text: str, fallback_name: str) -> dict | None:
                    name = fallback_name
                    desc = ""
                    triggers: list[str] = []
                    prompt_body = md_text.strip()
                    m = re.match(r"^---\s*\r?\n(.*?)\r?\n---\s*\r?\n(.*)$", md_text, re.S)
                    if m:
                        fm, prompt_body = m.group(1), m.group(2).strip()
                        for line in fm.splitlines():
                            if ":" in line:
                                k, v = line.split(":", 1)
                                k = k.strip().lower()
                                v = v.strip().strip("\"'")
                                if k == "name" and v:
                                    name = v[:60]
                                elif k == "description" and v:
                                    desc = v[:160]
                                elif k == "triggers" and v:
                                    triggers = [t.strip() for t in v.strip("[]").split(",") if t.strip()]
                    if not prompt_body:
                        return None
                    sid = re.sub(r"[^a-zA-Z0-9_-]+", "_", name).strip("_").lower() or secrets.token_hex(4)
                    return {"id": sid, "name": name[:60], "description": desc[:160], "triggers": triggers, "prompt": prompt_body[:4000]}

                low_f = fname.lower()
                if low_f.endswith(".zip"):
                    with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
                        for info in zf.infolist():
                            if info.is_dir():
                                continue
                            bn = Path(info.filename).name.lower()
                            if bn == "skills.json" or bn.endswith(".json"):
                                try:
                                    obj = json.loads(zf.read(info.filename).decode("utf-8", errors="replace"))
                                    items = obj if isinstance(obj, list) else ([obj] if isinstance(obj, dict) and obj.get("prompt") else [])
                                    for it in items:
                                        if isinstance(it, dict) and it.get("name") and it.get("prompt"):
                                            imported.append({
                                                "id": str(it.get("id") or secrets.token_hex(4)),
                                                "name": str(it["name"])[:60],
                                                "description": str(it.get("description") or "")[:160],
                                                "triggers": it.get("triggers") or [],
                                                "prompt": str(it["prompt"])[:4000],
                                            })
                                except Exception:
                                    pass
                            elif bn.endswith(".md"):
                                sk = parse_md_skill(zf.read(info.filename).decode("utf-8", errors="replace"), Path(info.filename).parent.name or Path(info.filename).stem)
                                if sk:
                                    imported.append(sk)
                elif low_f.endswith(".json"):
                    obj = json.loads(raw_bytes.decode("utf-8", errors="replace"))
                    items = obj if isinstance(obj, list) else ([obj] if isinstance(obj, dict) and obj.get("prompt") else [])
                    for it in items:
                        if isinstance(it, dict) and it.get("name") and it.get("prompt"):
                            imported.append({
                                "id": str(it.get("id") or secrets.token_hex(4)),
                                "name": str(it["name"])[:60],
                                "description": str(it.get("description") or "")[:160],
                                "triggers": it.get("triggers") or [],
                                "prompt": str(it["prompt"])[:4000],
                            })
                else:
                    sk = parse_md_skill(raw_bytes.decode("utf-8", errors="replace"), Path(fname).stem)
                    if sk:
                        imported.append(sk)

                if not imported:
                    await self._send_json(writer, 400, {"error": "未识别到有效的 Skill（支持 SKILL.md / .json / .zip）"})
                    return
                skills = load_skills()
                for item in imported:
                    ex = next((s for s in skills if s["id"] == item["id"]), None)
                    if ex:
                        ex.update(item)
                    else:
                        skills.append(item)
                save_skills(skills)
                await self._send_json(writer, 200, {"ok": True, "imported": len(imported), "skills": skills})
                return

            if path == "/api/mcp/import" and method == "POST":
                if not self.hub.online:
                    await self._send_json(writer, 503, {"error": "PC 桥接离线，无法安装 MCP 工具"})
                    return
                data = json.loads(body.decode("utf-8") or "{}")
                try:
                    res = await self.hub.rpc("import_mcp", {"filename": data.get("filename", "mcp.zip"), "zip_b64": data.get("zip_b64", "")}, timeout=30.0)
                    code = 200 if res.get("ok") else 400
                    await self._send_json(writer, code, res)
                except Exception as exc:
                    await self._send_json(writer, 504, {"error": str(exc)})
                return

            if path == "/api/fs/list" and method == "GET":
                if not self.hub.online:
                    await self._send_json(writer, 503, {"error": "PC 桥接离线，无法浏览本机目录"})
                    return
                req_path = (query_params.get("path") or [""])[0]
                try:
                    res = await self.hub.rpc("browse_dirs", {"path": req_path}, timeout=10.0)
                    await self._send_json(writer, 200, res)
                except Exception as exc:
                    await self._send_json(writer, 504, {"error": str(exc)})
                return

            if path == "/api/projects" and method == "GET":
                projects = sync_projects_from_conversations(self.db)
                await self._send_json(writer, 200, {"projects": projects})
                return

            if path == "/api/projects" and method == "POST":
                data = json.loads(body.decode("utf-8") or "{}")
                now = int(time.time())
                pid = secrets.token_hex(6)
                ws_list = [str(w).strip() for w in (data.get("workspaces") or []) if str(w).strip()]
                name = str(data.get("name") or (_ws_basename(ws_list[0]) if ws_list else "新项目")).strip()[:80] or "新项目"
                mcp_cfg = data.get("mcp_config") if isinstance(data.get("mcp_config"), dict) else {"use_default": True}
                skill_cfg = data.get("skill_config") if isinstance(data.get("skill_config"), dict) else {"use_default": True}
                sys_p = str(data.get("system_prompt") or "")
                self.db.execute(
                    "INSERT INTO projects(id, name, workspaces, mcp_config, skill_config, system_prompt, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                    (pid, name, json.dumps(ws_list, ensure_ascii=False), json.dumps(mcp_cfg, ensure_ascii=False), json.dumps(skill_cfg, ensure_ascii=False), sys_p, now, now),
                )
                self.db.commit()
                await self._send_json(writer, 200, {
                    "id": pid, "name": name, "workspaces": ws_list,
                    "mcp_config": mcp_cfg, "skill_config": skill_cfg,
                    "system_prompt": sys_p, "created_at": now, "updated_at": now,
                })
                return

            if path.startswith("/api/projects/"):
                pid = path[len("/api/projects/"):].strip("/")
                if method == "PATCH":
                    data = json.loads(body.decode("utf-8") or "{}")
                    now = int(time.time())
                    if "name" in data:
                        self.db.execute("UPDATE projects SET name = ?, updated_at = ? WHERE id = ?", (str(data["name"]).strip()[:80] or "未命名项目", now, pid))
                    if "workspaces" in data and isinstance(data["workspaces"], list):
                        ws_list = []
                        seen_ws = set()
                        for w in data["workspaces"]:
                            sw = str(w).strip()
                            if sw and _norm_ws(sw).lower() not in seen_ws:
                                seen_ws.add(_norm_ws(sw).lower())
                                ws_list.append(sw)
                        self.db.execute("UPDATE projects SET workspaces = ?, updated_at = ? WHERE id = ?", (json.dumps(ws_list, ensure_ascii=False), now, pid))
                    if "mcp_config" in data and isinstance(data["mcp_config"], dict):
                        self.db.execute("UPDATE projects SET mcp_config = ?, updated_at = ? WHERE id = ?", (json.dumps(data["mcp_config"], ensure_ascii=False), now, pid))
                    if "skill_config" in data and isinstance(data["skill_config"], dict):
                        self.db.execute("UPDATE projects SET skill_config = ?, updated_at = ? WHERE id = ?", (json.dumps(data["skill_config"], ensure_ascii=False), now, pid))
                    if "system_prompt" in data:
                        self.db.execute("UPDATE projects SET system_prompt = ?, updated_at = ? WHERE id = ?", (str(data["system_prompt"] or ""), now, pid))
                    self.db.commit()
                    row = self.db.execute(
                        "SELECT id, name, workspaces, mcp_config, skill_config, COALESCE(system_prompt,''), created_at, updated_at FROM projects WHERE id = ?",
                        (pid,),
                    ).fetchone()
                    await self._send_json(writer, 200, {"ok": True, "project": _row_to_project(row) if row else None})
                    return
                if method == "DELETE":
                    self.db.execute("UPDATE conversations SET project_id = '' WHERE project_id = ?", (pid,))
                    self.db.execute("DELETE FROM projects WHERE id = ?", (pid,))
                    self.db.commit()
                    await self._send_json(writer, 200, {"ok": True})
                    return

            if path == "/api/conversations" and method == "GET":
                sync_projects_from_conversations(self.db)
                rows = self.db.execute(
                    "SELECT id, title, model, COALESCE(active_skill,''), COALESCE(mode,'chat'), COALESCE(workspace,''), COALESCE(project_id,''), created_at, updated_at FROM conversations ORDER BY updated_at DESC"
                ).fetchall()
                items = [
                    {"id": r[0], "title": r[1], "model": r[2], "active_skill": r[3], "mode": r[4], "workspace": r[5], "project_id": r[6], "running": r[0] in self.active_conv_jobs, "created_at": r[7], "updated_at": r[8]}
                    for r in rows
                ]
                await self._send_json(writer, 200, {"conversations": items})
                return

            if path == "/api/conversations" and method == "POST":
                data = json.loads(body.decode("utf-8") or "{}")
                cid = secrets.token_hex(8)
                now = int(time.time())
                title = str(data.get("title") or "新对话")[:80]
                model = str(data.get("model") or "Kokona-Qwen4-32K")
                c_mode = str(data.get("mode") or "chat")
                c_ws = str(data.get("workspace") or "")
                c_pid = str(data.get("project_id") or "")
                self.db.execute(
                    "INSERT INTO conversations(id, title, model, mode, workspace, project_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                    (cid, title, model, c_mode, c_ws, c_pid, now, now),
                )
                self.db.commit()
                await self._send_json(writer, 200, {"id": cid, "title": title, "model": model, "mode": c_mode, "workspace": c_ws, "project_id": c_pid, "created_at": now, "updated_at": now})
                return

            if path.startswith("/api/conversations/"):
                rest = path[len("/api/conversations/"):]
                if rest.endswith("/messages") and method == "GET":
                    cid = rest[:-len("/messages")]
                    rows = self.db.execute(
                        "SELECT id, role, content, reasoning, meta, created_at FROM messages WHERE conv_id = ? ORDER BY id ASC",
                        (cid,),
                    ).fetchall()
                    msgs = [
                        {
                            "id": r[0],
                            "role": r[1],
                            "content": r[2],
                            "reasoning": r[3] or "",
                            "meta": json.loads(r[4] or "{}"),
                            "created_at": r[5],
                        }
                        for r in rows
                    ]
                    # 优先用内存里的活跃任务；若服务端重启过（内存已清空），
                    # 回退到 DB 里记录的悬空任务，让前端知道"有一轮没跑完、可重试"。
                    active_job = self.active_conv_jobs.get(cid)
                    dangling = None
                    if not active_job:
                        dr = self.db.execute(
                            "SELECT pending_job_id, pending_created_at FROM conversations WHERE id = ?", (cid,)
                        ).fetchone()
                        if dr and dr[0]:
                            # 超过 2 小时的悬空记录视为过期，忽略
                            if int(time.time()) - int(dr[1] or 0) < 7200:
                                dangling = {"job_id": dr[0], "created_at": int(dr[1] or 0), "stale": True}
                    await self._send_json(writer, 200, {
                        "messages": msgs,
                        "active_job_id": active_job,
                        "dangling_job": dangling,
                    })
                    return
                if rest.endswith("/compact") and method == "POST":
                    cid = rest[:-len("/compact")]
                    rows = self.db.execute(
                        "SELECT id, role, content, COALESCE(meta,'{}') FROM messages WHERE conv_id = ? ORDER BY id ASC",
                        (cid,),
                    ).fetchall()
                    if len(rows) < 2:
                        await self._send_json(writer, 400, {"error": "当前对话消息不足 2 条，暂无需压缩"})
                        return
                    conv_r = self.db.execute("SELECT model, COALESCE(mode,'chat'), COALESCE(workspace,'') FROM conversations WHERE id = ?", (cid,)).fetchone()
                    c_model = (conv_r[0] if conv_r and conv_r[0] else None) or "Kokona-Qwen4-32K"
                    c_mode = conv_r[1] if conv_r else "chat"
                    c_ws = conv_r[2] if conv_r else ""
                    started_at = int(time.time())
                    if len(rows) >= 4:
                        old_rows = rows[:-2]
                        recent_ids = [r[0] for r in rows[-2:]]
                    elif len(rows) == 3:
                        old_rows = rows[:-1]
                        recent_ids = [rows[-1][0]]
                    else:
                        old_rows = rows
                        recent_ids = []
                    # 压缩前快照：被摘要掉的内容要在 WebUI 里可回看
                    archive: list[dict] = []
                    archive_used = 0
                    for _id, r_role, r_content, _meta in old_rows:
                        if archive_used >= 120000:
                            archive.append({"role": r_role, "content": "", "truncated": True})
                            break
                        room = 120000 - archive_used
                        item = {"role": r_role, "content": (r_content or "")[:room]}
                        if len(r_content or "") > room:
                            item["truncated"] = True
                        archive.append(item)
                        archive_used += len(item["content"])
                    transcript_lines = []
                    total_c = 0
                    for _, r_role, r_content, _meta in old_rows:
                        snippet = f"{r_role}: {r_content}"
                        if total_c + len(snippet) > 28000:
                            break
                        transcript_lines.append(snippet)
                        total_c += len(snippet)
                    summary = ""
                    if self.hub.online:
                        req_id = secrets.token_hex(8)
                        q: asyncio.Queue = asyncio.Queue()
                        self.hub.stream_queues[req_id] = q
                        if c_mode == "agent":
                            sys_compact = (
                                f"你是自主编码/逆向 Agent 的上下文交接压缩器（工作区：{c_ws or '未知'}）。压缩后模型只能看到你的摘要与最近 2 条消息。\n"
                                "若历史中已有旧摘要，请将其中的已确认路径、结论与约束增量合并，切勿丢失！请严格按以下 5 个分节输出中文交接文档：\n"
                                "1. 核心目标与用户约束（用户要求、工作区路径、禁止事项）\n"
                                "2. 已确认存在的资产与关键文件（精确路径、脚本名、数据文件如 pcapng/proto/db 等）\n"
                                "3. 已完成进度与已验证结论（精确偏移、结构、密钥、命令输出）\n"
                                "4. 报错与已排除路线（避免重复踩坑）\n"
                                "5. 待办任务与下一步立即动作"
                            )
                            c_max_tok = 1200
                        else:
                            sys_compact = "你是对话压缩助手。请将以下历史对话浓缩为精炼的中文摘要（保留关键设定、人物关系、已发生事件与当前状态，不超过400字，不要废话）。"
                            c_max_tok = 500
                        try:
                            await self.hub.send_json({
                                "type": "chat_req",
                                "id": req_id,
                                "model": c_model,
                                "messages": [
                                    {"role": "system", "content": sys_compact},
                                    {"role": "user", "content": "\n".join(transcript_lines)},
                                ],
                                "reasoning_effort": "none",
                                "temperature": 0.2,
                                "max_tokens": c_max_tok,
                                "web_search": False,
                            })
                            chunks = []
                            while True:
                                ev = await asyncio.wait_for(q.get(), timeout=45.0)
                                if ev.get("type") == "delta" and ev.get("content"):
                                    chunks.append(ev["content"])
                                elif ev.get("type") in ("done", "error"):
                                    break
                            summary = "".join(chunks).strip()
                        except Exception:
                            summary = ""
                        finally:
                            self.hub.stream_queues.pop(req_id, None)
                    if not summary:
                        summary = "；".join(
                            f"{'我' if r_role == 'user' else 'AI'}: {(r_content or '').strip().splitlines()[0][:60]}"
                            for _id, r_role, r_content, _meta in old_rows
                            if (r_content or "").strip()
                        )[:400]
                    old_ids = [r[0] for r in old_rows]
                    placeholders = ",".join("?" for _ in old_ids)
                    first_ts = int(time.time())
                    summary_text = summary.strip()
                    # 先取出最近消息（压缩后要保留），再统一重排，避免中途引用未定义变量
                    recent_rows = []
                    if recent_ids:
                        recent_rows = self.db.execute(
                            f"SELECT role, content, reasoning, meta, created_at FROM messages WHERE id IN ({','.join('?' for _ in recent_ids)}) ORDER BY id ASC",
                            recent_ids,
                        ).fetchall()
                    kept_count = len(recent_rows)
                    # 压缩本身是一条事件：用一条带 archive/summary 的消息替换掉旧消息，
                    # WebUI 里像工具调用那样可折叠展开，能点开看压缩前原文。
                    comp_payload = {
                        "kind": "manual",
                        "trigger": "user",
                        "dropped": len(old_rows),
                        "kept": kept_count,
                        "summary": summary_text,
                        "archive": archive,
                        "at": first_ts,
                    }
                    compact_meta = {
                        "compacted": True,
                        "compaction": comp_payload,
                        "sections": [dict(comp_payload, type="compaction")],
                    }
                    self.db.execute(f"DELETE FROM messages WHERE id IN ({placeholders})", old_ids)
                    self.db.execute(
                        "INSERT INTO messages(conv_id, role, content, reasoning, meta, created_at) VALUES (?,?,?,?,?,?)",
                        (cid, "assistant", f"〔已压缩早期 {len(old_rows)} 条对话〕\n{summary_text}", "", json.dumps(compact_meta, ensure_ascii=False), first_ts),
                    )
                    # Ensure summary stays ordered before recent messages by adjusting recent ids if needed
                    if recent_ids:
                        self.db.execute(f"DELETE FROM messages WHERE id IN ({','.join('?' for _ in recent_ids)})", recent_ids)
                        for rr in recent_rows:
                            self.db.execute(
                                "INSERT INTO messages(conv_id, role, content, reasoning, meta, created_at) VALUES (?,?,?,?,?,?)",
                                (cid, rr[0], rr[1], rr[2], rr[3], rr[4]),
                            )
                    self.db.execute("UPDATE conversations SET updated_at = ? WHERE id = ?", (int(time.time()), cid))
                    self.db.commit()
                    await self._send_json(writer, 200, {
                        "ok": True,
                        "before_count": len(rows),
                        "after_count": 1 + kept_count,
                        "summary": summary_text,
                        "compaction": comp_payload,
                        "started_at": started_at,
                        "ended_at": int(time.time()),
                    })
                    return
                cid = rest
                if method == "PATCH":
                    data = json.loads(body.decode("utf-8") or "{}")
                    if "title" in data:
                        self.db.execute("UPDATE conversations SET title = ? WHERE id = ?", (str(data["title"])[:80], cid))
                    if "model" in data:
                        self.db.execute("UPDATE conversations SET model = ? WHERE id = ?", (str(data["model"]), cid))
                    if "mode" in data:
                        self.db.execute("UPDATE conversations SET mode = ? WHERE id = ?", (str(data["mode"]), cid))
                    if "workspace" in data:
                        self.db.execute("UPDATE conversations SET workspace = ? WHERE id = ?", (str(data["workspace"]), cid))
                    if "project_id" in data:
                        self.db.execute("UPDATE conversations SET project_id = ? WHERE id = ?", (str(data["project_id"]), cid))
                    self.db.commit()
                    await self._send_json(writer, 200, {"ok": True})
                    return
                if method == "DELETE":
                    self.db.execute("DELETE FROM messages WHERE conv_id = ?", (cid,))
                    self.db.execute("DELETE FROM conversations WHERE id = ?", (cid,))
                    self.db.commit()
                    await self._send_json(writer, 200, {"ok": True})
                    return

            if path.startswith("/api/messages/"):
                mid_str = path[len("/api/messages/"):].strip()
                if not mid_str.isdigit():
                    await self._send_json(writer, 400, {"error": "Invalid message id"})
                    return
                mid = int(mid_str)
                if method == "PATCH":
                    data = json.loads(body.decode("utf-8") or "{}")
                    if "active_version" in data:
                        row = self.db.execute("SELECT meta FROM messages WHERE id = ?", (mid,)).fetchone()
                        if not row:
                            await self._send_json(writer, 404, {"error": "Message not found"})
                            return
                        m_obj = json.loads(row[0] or "{}")
                        vers = m_obj.get("versions") if isinstance(m_obj, dict) else None
                        idx = int(data["active_version"])
                        if isinstance(vers, list) and 0 <= idx < len(vers):
                            v = vers[idx]
                            new_meta = dict(v.get("meta") or {})
                            new_meta["versions"] = vers
                            new_meta["active_version"] = idx
                            self.db.execute(
                                "UPDATE messages SET content = ?, reasoning = ?, meta = ? WHERE id = ?",
                                (v.get("content", ""), v.get("reasoning", ""), json.dumps(new_meta, ensure_ascii=False), mid),
                            )
                            self.db.commit()
                            await self._send_json(writer, 200, {"ok": True, "active_version": idx})
                            return
                    new_content = str(data.get("content") or "")
                    self.db.execute("UPDATE messages SET content = ? WHERE id = ?", (new_content, mid))
                    self.db.commit()
                    await self._send_json(writer, 200, {"ok": True})
                    return
                if method == "DELETE":
                    data = json.loads(body.decode("utf-8") or "{}") if body else {}
                    if data.get("truncate_from"):
                        row = self.db.execute("SELECT conv_id FROM messages WHERE id = ?", (mid,)).fetchone()
                        if row:
                            self.db.execute("DELETE FROM messages WHERE conv_id = ? AND id >= ?", (row[0], mid))
                    else:
                        self.db.execute("DELETE FROM messages WHERE id = ?", (mid,))
                    self.db.commit()
                    await self._send_json(writer, 200, {"ok": True})
                    return

            if path == "/api/chat/cancel" and method == "POST":
                data = json.loads(body.decode("utf-8") or "{}")
                req_id = str(data.get("req_id", ""))
                if req_id and self.hub.online:
                    await self.hub.send_json({"type": "chat_cancel", "id": req_id})
                await self._send_json(writer, 200, {"ok": True})
                return

            if path == "/api/chat/confirm" and method == "POST":
                data = json.loads(body.decode("utf-8") or "{}")
                confirm_id = str(data.get("confirm_id", ""))
                allow = bool(data.get("allow", False))
                if confirm_id and self.hub.online:
                    await self.hub.send_json({"type": "tool_confirm_res", "confirm_id": confirm_id, "allow": allow})
                await self._send_json(writer, 200, {"ok": True})
                return

            if path.startswith("/api/chat/job/") and method == "GET":
                req_id = path[len("/api/chat/job/"):].strip()
                offset = int((query_params.get("offset") or ["0"])[0] or "0")
                job = self.job_states.get(req_id)
                if not job:
                    await self._send_json(writer, 404, {"error": "Job not found"})
                    return
                evs = job["events"][offset:]
                await self._send_json(writer, 200, {"events": evs, "next_offset": offset + len(evs), "done": job["done"], "conv_id": job["conv_id"]})
                return

            if path == "/api/chat/stream" and method == "POST":
                await self._handle_chat_stream(body, writer)
                return

            await self._send_json(writer, 404, {"error": "Not found"})
            return

        # Static files
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        target = (STATIC_DIR / rel).resolve()
        if not str(target).startswith(str(STATIC_DIR.resolve())) or not target.is_file():
            target = STATIC_DIR / "index.html"
        content = target.read_bytes()
        mime = MIME_TYPES.get(target.suffix.lower(), "application/octet-stream")
        head = (
            f"HTTP/1.1 200 OK\r\n"
            f"Content-Type: {mime}\r\n"
            f"Content-Length: {len(content)}\r\n"
            f"Cache-Control: no-cache\r\n\r\n"
        ).encode("ascii")
        writer.write(head + content)
        await writer.drain()

    async def _summarize_dropped(self, dropped_rows, c_model: str, mode: str, workspace: str,
                                 prev_summary: str = "") -> str:
        """把即将被裁掉的历史压成一段交接摘要（而不是直接丢弃）。

        环境约束：本机系统内存仅剩约 2.4GB，服务端 MemoryMax=256M。
        所以这里严格控制输入体积（<=12000 字符）、输出上限（800 token），
        并且只用一次同步调用，不做重试——失败就退回"关键事实抽取"，
        保证永不静默丢成空摘要。
        """
        if not dropped_rows:
            return ""
        # 组装输入：优先保留 user 指令 + assistant 结论 + 工具名/命令，不塞完整工具输出
        lines = []
        budget = 12000
        used = 0
        for _mid, role, content, meta_raw in dropped_rows:
            content = (content or "").strip()
            try:
                m = json.loads(meta_raw or "{}")
            except Exception:
                m = {}
            piece = ""
            if role == "user":
                piece = "【用户】" + content[:600]
            elif role == "assistant":
                texts = [str(s.get("content") or "") for s in (m.get("sections") or [])
                         if isinstance(s, dict) and s.get("type") == "text"]
                body = (content or " ".join(texts)).strip()
                tools = []
                for s in (m.get("sections") or []):
                    if isinstance(s, dict) and s.get("type") == "tool_call":
                        try:
                            a = json.loads(s.get("args") or "{}")
                        except Exception:
                            a = {}
                        what = a.get("command") or a.get("path") or a.get("url") or a.get("query") or ""
                        tools.append("%s(%s)" % (s.get("name"), str(what)[:80]))
                piece = "【助手】" + body[:700]
                if tools:
                    piece += "\n  [工具] " + "; ".join(tools[:12])
            else:
                piece = "【%s】%s" % (role, content[:200])
            if used + len(piece) > budget:
                break
            lines.append(piece)
            used += len(piece)
        if not lines:
            return ""

        sys_p = (
            "你是上下文压缩器。把下面的历史整理成一份**可直接接续工作**的中文交接摘要。\n"
            "硬性要求：\n"
            "1. 必须保留：工作区路径、文件路径/脚本名、已确认的技术结论（含数字/偏移/签名）、"
            "用户明确下达的指令与禁止事项、已排除的错误路线。\n"
            "2. 必须写明：当前进行到哪一步、下一步应该做什么。\n"
            "3. 不要写客套话、不要重复原文、不要编造未出现的信息。\n"
            "4. 控制在 600 字以内，用分点。\n"
            "5. **如果提供了旧摘要**：输出的是「旧摘要 + 新历史」合并重写后的唯一版本，"
            "不是两段拼接。新历史中的实验结论优先于旧摘要；旧摘要中已被新证据推翻的说法"
            "必须删掉或标注为「已推翻」，绝不能把矛盾结论并列保留。\n"
        )
        # 若已有旧摘要，一并作为输入让模型重写（而不是简单拼接）
        user_content = "\n\n".join(lines)
        if prev_summary and prev_summary.strip():
            user_content = (
                "【旧摘要（可能包含已被后续实验推翻的结论）】\n"
                + prev_summary.strip()[:3000]
                + "\n\n【之后新增的历史】\n"
                + user_content
            )
        try:
            req_id = secrets.token_hex(8)
            q: asyncio.Queue = asyncio.Queue()
            self.hub.stream_queues[req_id] = q
            try:
                await self.hub.send_json({
                    "type": "chat_req",
                    "id": req_id,
                    "model": c_model,
                    "messages": [
                        {"role": "system", "content": sys_p},
                        {"role": "user", "content": user_content},
                    ],
                    "reasoning_effort": "none",
                    "temperature": 0.2,
                    "max_tokens": 800,
                    "web_search": False,
                })
                chunks = []
                while True:
                    ev = await asyncio.wait_for(q.get(), timeout=60.0)
                    if ev.get("type") == "delta" and ev.get("content"):
                        chunks.append(ev["content"])
                    elif ev.get("type") in ("done", "error"):
                        break
                out = "".join(chunks).strip()
                if out:
                    return out
            finally:
                self.hub.stream_queues.pop(req_id, None)
        except Exception:
            pass
        # 兜底：模型不可用时，用规则抽取关键行（绝不返回空摘要）
        fallback = []
        for piece in lines:
            first = piece.splitlines()[0]
            fallback.append(first[:200])
        return "（自动摘要不可用，以下为关键原文摘录）\n" + "\n".join(fallback[:30])

    async def _handle_chat_stream(self, body: bytes, writer: asyncio.StreamWriter) -> None:
        if not self.hub.online:
            await self._send_json(writer, 503, {"error": "PC 桥接离线"})
            return
        data = json.loads(body.decode("utf-8") or "{}")
        cid = str(data.get("conv_id") or "")
        user_text = str(data.get("message") or "").strip()

        # llama-server 是单 slot（-np 1）。同一会话若已有任务在跑（多标签页、
        # 刷新后重试、双击发送），第二个请求会和第一个抢 slot，导致输出交错、
        # 互相打断，最终表现为"跑到一半断掉"。这里直接拒绝并发。
        if cid and self.active_conv_jobs.get(cid):
            running_req = self.active_conv_jobs.get(cid)
            await self._send_json(writer, 409, {
                "error": "该对话已有任务正在运行，请等待完成或先停止当前任务",
                "active_job_id": running_req,
            })
            return
        # 全局也限制为单并发：本机只有一个模型 slot，多会话并行只会互相拖慢。
        if self.active_conv_jobs:
            busy_cid, busy_req = next(iter(self.active_conv_jobs.items()))
            await self._send_json(writer, 409, {
                "error": "模型正忙（单 slot 推理），请稍后再试",
                "active_conv_id": busy_cid,
                "active_job_id": busy_req,
            })
            return


        model = str(data.get("model") or "Kokona-Qwen4-32K")
        reasoning_effort = str(data.get("reasoning_effort") or "low")
        temperature = float(data.get("temperature", 0.7))
        max_tokens = int(data.get("max_tokens", 4096))
        top_p = float(data.get("top_p", 0.95))
        min_p = float(data.get("min_p", 0.05))
        repeat_penalty = float(data.get("repeat_penalty", 1.05))
        system_prompt = str(data.get("system_prompt") or "").strip()
        skill_id = str(data.get("skill_id") or "").strip()
        raw_skill_ids = data.get("skill_ids")
        requested_skill_ids: list[str] = []
        if isinstance(raw_skill_ids, list):
            for x in raw_skill_ids:
                sx = str(x or "").strip()
                if sx and sx not in requested_skill_ids:
                    requested_skill_ids.append(sx)
        for sx in skill_id.split(","):
            sx = sx.strip()
            if sx and sx not in requested_skill_ids:
                requested_skill_ids.append(sx)
        web_search = bool(data.get("web_search", True))
        regenerate = bool(data.get("regenerate", False))
        mode = str(data.get("mode") or "chat")
        workspace = str(data.get("workspace") or "").strip()
        project_id = str(data.get("project_id") or "").strip()
        perm_mode = str(data.get("perm_mode") or "confirm")
        # 服务端可强制覆盖权限档位，无视浏览器 localStorage。
        # 优先级：config.json 的 force_perm > 环境变量 LC_FORCE_PERM。
        # 用途：自动化/远程场景下，前端每次工具调用都弹确认会把任务卡死。
        forced_perm = str(self.cfg.get("force_perm") or "").strip().lower() \
            or os.environ.get("LC_FORCE_PERM", "").strip().lower()
        if forced_perm in ("readonly", "confirm", "full"):
            perm_mode = forced_perm
        raw_images = data.get("images") or []
        images: list[str] = []
        if isinstance(raw_images, list):
            for img in raw_images[:6]:
                if isinstance(img, str) and img.startswith("data:image/"):
                    images.append(img)

        all_projects = sync_projects_from_conversations(self.db)
        proj = next((p for p in all_projects if p["id"] == project_id), None) if project_id else None
        if not proj and mode == "agent" and workspace:
            nw = _norm_ws(workspace).lower()
            proj = next((p for p in all_projects if any(_norm_ws(w).lower() == nw for w in p["workspaces"])), None)
            if proj:
                project_id = proj["id"]
        if proj and not workspace and proj["workspaces"]:
            workspace = proj["workspaces"][0]

        if not cid:
            cid = secrets.token_hex(8)
            now = int(time.time())
            title = (user_text or ("图片对话" if images else "新对话"))[:28]
            self.db.execute(
                "INSERT INTO conversations(id, title, model, active_skill, mode, workspace, project_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (cid, title, model, "", mode, workspace, project_id, now, now),
            )
            self.db.commit()

        conv_row = self.db.execute("SELECT COALESCE(active_skill,''), COALESCE(mode,'chat'), COALESCE(workspace,''), COALESCE(project_id,'') FROM conversations WHERE id = ?", (cid,)).fetchone()
        conv_skill_raw = conv_row[0] if conv_row else ""
        if conv_row and not workspace and conv_row[1] == "agent" and conv_row[2]:
            mode = conv_row[1]
            workspace = conv_row[2]
        if conv_row and not project_id and conv_row[3]:
            project_id = conv_row[3]
            proj = next((p for p in all_projects if p["id"] == project_id), proj)
        if proj and not workspace and proj["workspaces"]:
            workspace = proj["workspaces"][0]
        extra_workspaces = []
        if proj and proj["workspaces"]:
            nw_main = _norm_ws(workspace).lower()
            extra_workspaces = [w for w in proj["workspaces"] if _norm_ws(w).lower() != nw_main]

        disabled_mcp_tools: list[str] = []
        if proj:
            pmcp = proj.get("mcp_config") or {}
            if pmcp.get("use_default") is False:
                web_search = bool(pmcp.get("enabled", True))
                disabled_mcp_tools = [str(x) for x in (pmcp.get("disabled_tools") or []) if str(x)]

        active_ids = [s.strip() for s in conv_skill_raw.split(",") if s.strip()]
        all_skills = load_skills()

        # 项目级 Skill 策略：
        #   use_default = true  → 跟随全局（项目只提供 disabled_skills 黑名单）
        #   use_default = false → 项目自定义白名单 active_skills
        # 黑名单在两处都生效，保证「在项目设置里禁用某几个 skill」可跨模式生效。
        disabled_skill_ids: list[str] = []
        if proj and isinstance(proj.get("skill_config"), dict):
            disabled_skill_ids = [str(x) for x in (proj["skill_config"].get("disabled_skills") or []) if str(x)]
            pcfg = proj["skill_config"]
            if pcfg.get("use_default") is False:
                active_ids = [str(x) for x in (pcfg.get("active_skills") or []) if str(x)]
                if user_text:
                    low_text = user_text.lower()
                    for sk in all_skills:
                        if sk["id"] in active_ids:
                            continue
                        if sk["id"] in disabled_skill_ids:
                            continue
                        trigs = sk.get("triggers") or []
                        if any(str(t).lower() in low_text for t in trigs if t):
                            if sk["id"] == "kokona" and not await self._is_kokona_roleplay_intent(user_text, model):
                                continue
                            active_ids.append(sk["id"])
        else:
            changed_skills = False
            for req_sid in requested_skill_ids:
                if req_sid not in active_ids and req_sid not in disabled_skill_ids:
                    active_ids.append(req_sid)
                    changed_skills = True
            if user_text:
                low_text = user_text.lower()
                for sk in all_skills:
                    if sk["id"] in active_ids:
                        continue
                    if sk["id"] in disabled_skill_ids:
                        continue
                    trigs = sk.get("triggers") or []
                    if any(str(t).lower() in low_text for t in trigs if t):
                        if sk["id"] == "kokona" and not await self._is_kokona_roleplay_intent(user_text, model):
                            continue
                        active_ids.append(sk["id"])
                        changed_skills = True
            if changed_skills:
                self.db.execute("UPDATE conversations SET active_skill = ? WHERE id = ?", (",".join(active_ids), cid))
                self.db.commit()

        if disabled_skill_ids:
            active_ids = [sid for sid in active_ids if sid not in disabled_skill_ids]

        now = int(time.time())
        regen_target_id = None
        saved_versions: list[dict] = []
        user_msg_id = None
        user_sent_at = 0
        if regenerate:
            last = self.db.execute(
                "SELECT id, role, content, reasoning, COALESCE(meta,'{}'), created_at FROM messages WHERE conv_id = ? ORDER BY id DESC LIMIT 1", (cid,)
            ).fetchone()
            if last and last[1] == "assistant":
                regen_target_id = last[0]
                try:
                    prev_meta = json.loads(last[4] or "{}")
                except Exception:
                    prev_meta = {}
                if isinstance(prev_meta, dict) and isinstance(prev_meta.get("versions"), list) and prev_meta["versions"]:
                    saved_versions = list(prev_meta["versions"])
                    user_sent_at = int(saved_versions[-1].get("user_sent_at") or 0)
                else:
                    clean_meta = dict(prev_meta) if isinstance(prev_meta, dict) else {}
                    clean_meta.pop("versions", None)
                    clean_meta.pop("active_version", None)
                    saved_versions = [{
                        "content": last[2] or "",
                        "reasoning": last[3] or "",
                        "meta": clean_meta,
                        "created_at": last[5] or now,
                    }]
        elif user_text or images:
            msg_meta = json.dumps({"images": images}, ensure_ascii=False) if images else "{}"
            cur = self.db.execute(
                "INSERT INTO messages(conv_id, role, content, meta, created_at) VALUES (?,?,?,?,?)",
                (cid, "user", user_text, msg_meta, now),
            )
            user_msg_id = cur.lastrowid
            user_sent_at = now
            cnt = self.db.execute("SELECT COUNT(*) FROM messages WHERE conv_id = ?", (cid,)).fetchone()[0]
            first_title = (user_text or "图片对话")[:28]
            if cnt == 1:
                self.db.execute("UPDATE conversations SET title = ?, model = ?, updated_at = ? WHERE id = ?", (first_title, model, now, cid))
            else:
                self.db.execute("UPDATE conversations SET model = ?, updated_at = ? WHERE id = ?", (model, now, cid))
            self.db.commit()

        if regen_target_id is not None:
            history_rows = self.db.execute(
                "SELECT id, role, content, COALESCE(meta,'{}') FROM messages WHERE conv_id = ? AND id < ? ORDER BY id ASC", (cid, regen_target_id)
            ).fetchall()
        else:
            history_rows = self.db.execute(
                "SELECT id, role, content, COALESCE(meta,'{}') FROM messages WHERE conv_id = ? ORDER BY id ASC", (cid,)
            ).fetchall()

        # 读取已有的滚动摘要（之前被裁掉的历史压缩成的那段）
        sum_row = self.db.execute(
            "SELECT COALESCE(rolling_summary,''), COALESCE(rolling_upto,0) FROM conversations WHERE id = ?", (cid,)
        ).fetchone()
        rolling_summary = (sum_row[0] if sum_row else "") or ""
        rolling_upto = int((sum_row[1] if sum_row else 0) or 0)
        # 已经进过摘要的历史不要重复计入（避免摘要无限膨胀）
        if rolling_upto:
            history_rows = [r for r in history_rows if r[0] > rolling_upto]

        # Context budget by preset (chars): keep full skill prompt on top even when trimming old turns
        char_budget = 95000 if "128K" in model else (48000 if "64K" in model else 24000)
        # 滚动摘要本身要占预算，预留 4000 字符
        if rolling_summary:
            char_budget = max(8000, char_budget - 4000)
        trimmed_history = []
        dropped_rows: list[tuple] = []
        used_chars = 0
        for r_mid, r_role, r_content, r_meta in reversed(history_rows):
            c_len = len(r_content or "")
            # 关键：历史工具结果（meta.sections 里的 args/result）同样会进上下文，
            # 以前只按 content 字符数裁剪，工具结果一个字节都没算，导致一个 Agent
            # 会话能注入几十万字符（实测 573K ≈ 21 万 tokens）到 32K 窗口，
            # llama-server 反复截断重算、长时间无输出，最终触发"推理超时"。
            tool_chars = 0
            m_obj_len = None
            try:
                m_obj_len = json.loads(r_meta or "{}")
            except Exception:
                m_obj_len = None
            if isinstance(m_obj_len, dict):
                for sec in (m_obj_len.get("sections") or []):
                    if isinstance(sec, dict) and sec.get("type") == "tool_call":
                        tool_chars += len(str(sec.get("args") or "")) + len(str(sec.get("result") or ""))
            turn_chars = c_len + tool_chars
            if trimmed_history and used_chars + turn_chars > char_budget:
                # 超预算：不再直接丢弃！把剩余（更早的）历史全部记为待摘要，
                # 由 _summarize_dropped 压成交接摘要写进 rolling_summary。
                dropped_rows.append((r_mid, r_role, r_content, r_meta))
                continue
            trimmed_history.append((r_mid, r_role, r_content, r_meta))
            used_chars += turn_chars
        trimmed_history.reverse()
        dropped_rows.reverse()

        # 有历史需要裁掉时，先把它压成交接摘要（而不是静默丢弃）。
        # 合并策略：把"旧摘要 + 新增历史"一起交给模型**重写**成一份新摘要，
        # 而不是简单拼接。原因：旧摘要里的结论可能已被后续实验推翻
        # （本会话真实发生过：旧摘要说"签名在 offset 12"，后来证明是 offset 8），
        # 直接拼接会让模型同时看到互相矛盾的结论。
        if dropped_rows and self.hub.online:
            new_sum = await self._summarize_dropped(
                dropped_rows, model, mode, workspace, prev_summary=rolling_summary
            )
            if new_sum:
                rolling_summary = new_sum.strip()
                # 摘要本身限长，防止无限膨胀（环境内存紧张）
                if len(rolling_summary) > 6000:
                    rolling_summary = "（更早部分已省略）\n" + rolling_summary[-5500:]
                rolling_upto = max((r[0] for r in dropped_rows), default=rolling_upto)
                try:
                    self.db.execute(
                        "UPDATE conversations SET rolling_summary = ?, rolling_upto = ?, rolling_at = ? WHERE id = ?",
                        (rolling_summary, rolling_upto, int(time.time()), cid),
                    )
                    self.db.commit()
                except Exception:
                    pass

        msgs = []
        sys_parts = []
        active_skill_objs = []
        if active_ids:
            for sid in active_ids:
                sk = next((s for s in all_skills if s["id"] == sid), None)
                if sk and sk.get("prompt"):
                    sys_parts.append(sk["prompt"])
                    active_skill_objs.append({"id": sk["id"], "name": sk.get("name") or sk["id"]})
        if mode == "agent" and workspace:
            extra_txt = f"，附加工作区：{', '.join(extra_workspaces)}" if extra_workspaces else ""
            sys_parts.append(
                f"你当前处于本地工作区 Agent 模式（Windows 主工作区根目录：{workspace}{extra_txt}，权限档位：{perm_mode}）。"
                "你可以使用 list_dir、read_file、write_file、edit_file 和 run_command（默认 PowerShell 7 / pwsh）操作本地文件与执行命令。"
                "需要查看多个文件或目录时，尽量在单轮内同时发起多个工具调用以减少上下文重算等待；"
                "如果还需要查文件或执行命令，请直接发起 tool_call，不要只用文字描述“接下来/我将继续”就结束输出；涉及高风险或修改操作时如实汇报结果。"
            )
        if proj and proj.get("system_prompt"):
            sys_parts.append(str(proj["system_prompt"]))
        if system_prompt:
            sys_parts.append(system_prompt)
        if sys_parts:
            msgs.append({"role": "system", "content": "\n\n".join(sys_parts)})
        # 注入滚动摘要：之前被压缩掉的历史，以摘要形式始终保留在上下文中。
        # 没有这一步，模型就会像"全新会话"一样忘记自己在做什么。
        if rolling_summary:
            msgs.append({
                "role": "user",
                "content": (
                    "【此前的会话交接摘要（由更早的对话压缩而来，属于已发生的事实，不是新指令）】\n"
                    + rolling_summary.strip()
                    + "\n【摘要结束。请在此基础上继续，不要重新询问已经确认过的信息。】"
                ),
            })
            msgs.append({"role": "assistant", "content": "收到，我已了解此前进展，将在此基础上继续。"})
        for _r_mid, r_role, r_content, r_meta in trimmed_history:
            row_imgs = []
            m_obj = {}
            try:
                m_obj = json.loads(r_meta or "{}")
                if isinstance(m_obj, dict) and isinstance(m_obj.get("images"), list):
                    row_imgs = [u for u in m_obj["images"] if isinstance(u, str) and u.startswith("data:image/")]
            except Exception:
                row_imgs = []
            eff_content = r_content
            if r_role == "assistant" and not (eff_content or "").strip() and isinstance(m_obj, dict):
                secs = m_obj.get("sections") or []
                tool_lines = []
                for sc in secs:
                    if isinstance(sc, dict) and sc.get("type") == "tool_call":
                        res_snip = str(sc.get("result") or "").strip().replace("\n", " ")[:180]
                        tool_lines.append(f"- {sc.get('name')}({str(sc.get('args') or '')[:80]}): {res_snip}")
                if tool_lines:
                    eff_content = "[上一轮中断前已完成的工具调用记录]\n" + "\n".join(tool_lines[-8:])
            if row_imgs:
                parts: list[dict] = []
                if eff_content:
                    parts.append({"type": "text", "text": eff_content})
                for img_u in row_imgs:
                    parts.append({"type": "image_url", "image_url": {"url": img_u}})
                msgs.append({"role": r_role, "content": parts})
            elif eff_content or r_role == "user":
                msgs.append({"role": r_role, "content": eff_content})

        req_id = secrets.token_hex(8)
        q: asyncio.Queue = asyncio.Queue()
        sse_q: asyncio.Queue = asyncio.Queue()
        self.hub.stream_queues[req_id] = q

        is_trimmed = len(trimmed_history) < len(history_rows)
        job_rec = {"id": req_id, "conv_id": cid, "events": [], "done": False, "created_at": time.time()}
        self.job_states[req_id] = job_rec
        self.active_conv_jobs[cid] = req_id
        # 落盘"进行中任务"，这样服务端重启后前端仍能知道上一轮没跑完
        try:
            self.db.execute(
                "UPDATE conversations SET pending_job_id = ?, pending_created_at = ? WHERE id = ?",
                (req_id, int(time.time()), cid),
            )
            self.db.commit()
        except Exception:
            pass
        # 保留已完成任务 90 分钟，覆盖断线重连窗口（40 分钟）+ 余量。
        # 客户端刷新/重连靠 /api/chat/job 按 offset 续读，清理太早会拿不到结果。
        now_t = time.time()
        for jk in [k for k, v in self.job_states.items() if v.get("done") and now_t - v.get("created_at", 0) > 5400]:
            self.job_states.pop(jk, None)

        async def emit_event(ev: dict) -> None:
            job_rec["events"].append(ev)
            await sse_q.put(ev)

        await emit_event({
            "type": "meta",
            "conv_id": cid,
            "req_id": req_id,
            "active_skill": ",".join(active_ids),
            "user_msg_id": user_msg_id,
            "user_sent_at": user_sent_at or now,
            "agent_started_at": now,
        })
        full_content = []
        full_reasoning = []
        sections: list[dict] = []
        if is_trimmed:
            # 服务端因字符预算裁掉了早期消息：这也是一条可见的压缩事件
            trimmed_sec = {
                "type": "compaction",
                "kind": "rolling",
                "trigger": "context",
                "dropped": len(dropped_rows),
                "kept": len(trimmed_history),
                # summary 现在是**真实生成**的交接摘要，不再为空。
                "summary": rolling_summary[-2000:] if rolling_summary else "",
                "archive": [
                    {"role": r[1], "content": (r[2] or "")[:4000], "truncated": len(r[2] or "") > 4000}
                    for r in dropped_rows
                ][:60],
                "at": int(time.time()),
            }
            sections.append(trimmed_sec)
            await emit_event(trimmed_sec)
            await emit_event({
                "type": "status",
                "text": f"已把早期 {len(dropped_rows)} 条对话压缩成交接摘要（保留最近 {len(trimmed_history)} 条原文），模型仍可见摘要…",
            })
        elif images:
            await emit_event({"type": "status", "text": "正在解码图片…"})
        else:
            await emit_event({"type": "status", "text": "正在处理上下文，等待首字…"})

        if active_skill_objs:
            skill_sec = {"type": "skill", "skills": active_skill_objs, "reinjected": is_trimmed}
            sections.append(skill_sec)
            await emit_event({"type": "skill_inject", "skills": active_skill_objs, "reinjected": is_trimmed})

        async def run_job_collector() -> None:
            final_meta = {}
            error_msg = ""
            think_start_t = None
            think_end_t = None
            bridge_ev_count = 0
            try:
                await self.hub.send_json(
                    {
                        "type": "chat_req",
                        "id": req_id,
                        "model": model,
                        "messages": msgs,
                        "reasoning_effort": reasoning_effort,
                        "temperature": temperature,
                        "max_tokens": max_tokens,
                        "top_p": top_p,
                        "min_p": min_p,
                        "repeat_penalty": repeat_penalty,
                        "web_search": web_search,
                        "disabled_mcp_tools": disabled_mcp_tools,
                        "mode": mode,
                        "workspace": workspace,
                        "extra_workspaces": extra_workspaces,
                        "perm_mode": perm_mode,
                    }
                )
                while True:
                    # Agent 多轮工具循环（最多 50 轮）总时长可以远超 10 分钟，
                    # 固定 600s 的"下一事件"等待会把正常长任务判成超时。
                    # 改为：只要还有事件持续到来就一直等，仅在"完全静默"超过阈值时才判失败。
                    ev = await asyncio.wait_for(q.get(), timeout=600.0)
                    t = ev.get("type")
                    if t == "_ws_disconnected":
                        await emit_event({"type": "status", "text": "桥接断线重连中，本地任务仍在继续…"})
                        # 断线不立刻判死：桥接侧的 worker 线程仍在跑，事件也都存在
                        # job["events"] 里，重连后可以用 job_replay 按 offset 补齐。
                        # 这里把等待窗口放宽到 40 分钟，并周期性提示，避免"网络抖动
                        # 几秒就白跑一轮十几分钟的任务"。只有在窗口内始终没重连、
                        # 且桥接确实没回来时才放弃。
                        RECONNECT_WINDOW = 40 * 60.0
                        reconnected = False
                        deadline = time.time() + RECONNECT_WINDOW
                        last_notice = time.time()
                        while time.time() < deadline:
                            rem = max(0.5, deadline - time.time())
                            try:
                                ev2 = await asyncio.wait_for(q.get(), timeout=min(rem, 30.0))
                            except asyncio.TimeoutError:
                                # 周期性提醒用户：任务没死，只是通道断了
                                if time.time() - last_notice >= 60:
                                    last_notice = time.time()
                                    waited = int(RECONNECT_WINDOW - (deadline - time.time()))
                                    await emit_event({
                                        "type": "status",
                                        "text": f"桥接仍在重连中（已 {waited}s），本机任务继续运行，结果会在重连后补齐…",
                                    })
                                continue
                            if ev2.get("type") == "_ws_reconnected":
                                reconnected = True
                                await emit_event({"type": "status", "text": "桥接已重连，正在同步进度…"})
                                try:
                                    await self.hub.send_json({"type": "job_replay", "id": req_id, "offset": bridge_ev_count})
                                except Exception:
                                    pass
                                break
                            elif ev2.get("type") != "_ws_disconnected":
                                await q.put(ev2)
                                reconnected = True
                                break
                        if not reconnected:
                            error_msg = "PC 桥接断线超过 40 分钟仍未恢复，本轮已中断；本机残留结果可在重连后从任务记录取回"
                            await emit_event({"type": "error", "error": error_msg})
                            break
                        # 重连成功后，已通过 job_replay 补发的事件会走正常路径，
                        # 这里不能 continue 跳过计数，交给主循环处理
                        continue
                    if t == "_ws_reconnected":
                        continue

                    bridge_ev_count += 1
                    if t in ("status", "gen_tick", "tool_confirm_req", "timings"):
                        await emit_event(ev)
                    elif t == "compaction":
                        # 自动压缩也是本轮事件：落成 section 才会写进 meta.sections，
                        # 刷新页面后还能点开看摘要与压缩前原文。
                        comp_sec = {
                            "type": "compaction",
                            "kind": ev.get("kind") or "auto",
                            "trigger": ev.get("trigger") or "context",
                            "dropped": ev.get("dropped"),
                            "kept": ev.get("kept"),
                            "summary": ev.get("summary") or "",
                            "archive": ev.get("archive") or [],
                            "at": int(time.time()),
                        }
                        sections.append(comp_sec)
                        await emit_event(comp_sec)
                    elif t == "tool_delta":
                        tc_id = ev.get("tool_call_id", "")
                        found_sec = None
                        for sec in reversed(sections):
                            if sec.get("type") == "tool_call" and sec.get("tool_call_id") == tc_id:
                                found_sec = sec
                                break
                        if found_sec is not None:
                            if ev.get("name"):
                                found_sec["name"] = ev["name"]
                            if ev.get("args") is not None:
                                found_sec["args"] = ev["args"]
                        else:
                            sections.append({
                                "type": "tool_call",
                                "tool_call_id": tc_id,
                                "name": ev.get("name", ""),
                                "args": ev.get("args", ""),
                                "status": "streaming_args",
                                "pending": True,
                            })
                        await emit_event(ev)
                    elif t == "promote_thinking":
                        # 仅当桥接层明确标记 scope=reasoning 时才把上一段正文并入思考；
                        # Qwen4 的「正文→思考→正文」交替输出必须保留原文顺序。
                        if ev.get("scope") == "reasoning":
                            if sections and sections[-1].get("type") == "text":
                                txt_sec = sections.pop()
                                if txt_sec.get("content"):
                                    full_reasoning.append(txt_sec["content"])
                                    if sections and sections[-1].get("type") == "reasoning":
                                        sections[-1]["content"] += "\n" + txt_sec["content"]
                                    else:
                                        sections.append({"type": "reasoning", "content": txt_sec["content"]})
                            full_content.clear()
                        await emit_event(ev)
                    elif t == "tool_start":
                        if think_start_t is None:
                            think_start_t = time.time()
                        think_end_t = None
                        tc_id = ev.get("tool_call_id", "")
                        found_sec = None
                        for sec in reversed(sections):
                            if sec.get("type") == "tool_call" and sec.get("tool_call_id") == tc_id:
                                found_sec = sec
                                break
                        if found_sec is not None:
                            found_sec["name"] = ev.get("name", found_sec.get("name", ""))
                            found_sec["args"] = ev.get("args", found_sec.get("args", ""))
                            found_sec["started_at"] = ev.get("started_at")
                            found_sec["status"] = "running"
                            found_sec["pending"] = True
                        else:
                            sections.append({
                                "type": "tool_call",
                                "tool_call_id": tc_id,
                                "name": ev.get("name", ""),
                                "args": ev.get("args", ""),
                                "started_at": ev.get("started_at"),
                                "status": "running",
                                "pending": True,
                            })
                        await emit_event(ev)
                    elif t == "tool_end":
                        tc_id = ev.get("tool_call_id", "")
                        # meta.sections 会整段写进 DB 并回传给浏览器（实测单条已到
                        # 91 个 section / 310KB）。工具结果必须限长，否则 50 轮
                        # 工具循环能让单条 meta 涨到数 MB，拖慢加载、撑大内存。
                        STORE_RESULT_MAX = 20000
                        raw_result = str(ev.get("result") or "")
                        store_result = raw_result
                        truncated_note = ""
                        if len(raw_result) > STORE_RESULT_MAX:
                            store_result = raw_result[:STORE_RESULT_MAX]
                            truncated_note = f"\n... [结果过长，仅保留前 {STORE_RESULT_MAX} 字符，原始 {len(raw_result)} 字符]"
                            store_result += truncated_note
                        for sec in reversed(sections):
                            if sec.get("type") == "tool_call" and sec.get("tool_call_id") == tc_id:
                                sec["result"] = store_result
                                sec["error"] = bool(ev.get("error", False))
                                sec["ended_at"] = ev.get("ended_at")
                                sec["status"] = "error" if sec["error"] else "done"
                                sec["pending"] = False
                                if truncated_note:
                                    sec["result_truncated"] = True
                                break
                        await emit_event(ev)
                    elif t == "delta":
                        rtxt = ev.get("reasoning", "")
                        if rtxt:
                            if think_start_t is None:
                                think_start_t = time.time()
                            think_end_t = None
                            full_reasoning.append(rtxt)
                            if sections and sections[-1].get("type") == "reasoning":
                                sections[-1]["content"] += rtxt
                            else:
                                sections.append({"type": "reasoning", "content": rtxt})
                        txt = ev.get("content", "")
                        if txt:
                            if think_start_t is not None and think_end_t is None:
                                think_end_t = time.time()
                            full_content.append(txt)
                            if sections and sections[-1].get("type") == "text":
                                sections[-1]["content"] += txt
                            else:
                                sections.append({"type": "text", "content": txt})
                        await emit_event(ev)
                    elif t == "done":
                        final_meta = ev.get("meta") or {}
                        if think_start_t is not None:
                            end_t = think_end_t or time.time()
                            final_meta["thinking_ms"] = round((end_t - think_start_t) * 1000)
                        if sections:
                            final_meta["sections"] = sections
                        await emit_event({"type": "done", "id": req_id, "meta": final_meta})
                        break
                    elif t == "job_lost":
                        # 桥接进程重启会导致其内存中的任务记录丢失。
                        # 这里不清空已收到的内容：把已经产生的部分落库，
                        # 并告诉用户"到哪一步为止是真实完成的"，而不是让人以为全丢了。
                        lost_reason = str(ev.get("reason") or "桥接重启导致任务记录丢失")
                        error_msg = (
                            f"{lost_reason}。已保留断线前收到的进度，"
                            f"如需完整结果请重新发送该请求。"
                        )
                        await emit_event({"type": "status", "text": "桥接已重启，正在保存已收到的进度…"})
                        await emit_event({"type": "error", "error": error_msg})
                        break
                    elif t == "error":
                        error_msg = str(ev.get("error") or "未知错误")
                        await emit_event(ev)
                        break
            except asyncio.TimeoutError:
                error_msg = "推理超时"
                await emit_event({"type": "error", "error": error_msg})
            except Exception as exc:
                error_msg = str(exc)
                await emit_event({"type": "error", "error": error_msg})
            finally:
                # 只在"确实需要中止本机推理"的中断场景发取消：
                #   - 推理超时（模型卡住）
                #   - 异常（请求本身坏了）
                #   - 用户主动取消（由 /api/chat/cancel 单独处理）
                # 断线场景不发：断线时桥接通常不在线，本机任务应当继续跑完并保存，
                # 重连后仍可取回结果；此时发取消会白费已经跑出的进展。
                need_cancel = bool(error_msg) and "断线" not in error_msg
                if need_cancel and self.hub.online:
                    try:
                        await self.hub.send_json({"type": "chat_cancel", "id": req_id})
                    except Exception:
                        pass
                self.hub.stream_queues.pop(req_id, None)
                if self.active_conv_jobs.get(cid) == req_id:
                    self.active_conv_jobs.pop(cid, None)
                # 本轮已收尾（无论成功/失败），清掉"进行中"标记
                try:
                    self.db.execute(
                        "UPDATE conversations SET pending_job_id = '', pending_created_at = 0 WHERE id = ? AND pending_job_id = ?",
                        (cid, req_id),
                    )
                    self.db.commit()
                except Exception:
                    pass
                job_rec["done"] = True
                await sse_q.put(None)
                ans = "".join(full_content)
                reas = "".join(full_reasoning)
                if ans or reas or sections or error_msg:
                    if sections and "sections" not in final_meta:
                        final_meta["sections"] = sections
                    if error_msg:
                        final_meta["error"] = error_msg
                    ts_now = int(time.time())
                    # 记录时间轴：用户发送时间、agent 完成时间、以及用户等了多少
                    final_meta["started_at"] = now
                    final_meta["finished_at"] = ts_now
                    final_meta["user_sent_at"] = user_sent_at or now
                    final_meta["elapsed_ms"] = max(0, round((ts_now - (user_sent_at or now)) * 1000))
                    if regen_target_id is not None:
                        clean_new_meta = dict(final_meta)
                        saved_versions.append({
                            "content": ans,
                            "reasoning": reas,
                            "meta": clean_new_meta,
                            "created_at": ts_now,
                            "user_sent_at": user_sent_at or now,
                        })
                        db_meta = dict(clean_new_meta)
                        db_meta["versions"] = saved_versions
                        db_meta["active_version"] = len(saved_versions) - 1
                        self.db.execute(
                            "UPDATE messages SET content = ?, reasoning = ?, meta = ?, created_at = ? WHERE id = ?",
                            (ans, reas, json.dumps(db_meta, ensure_ascii=False), ts_now, regen_target_id),
                        )
                    else:
                        self.db.execute(
                            "INSERT INTO messages(conv_id, role, content, reasoning, meta, created_at) VALUES (?,?,?,?,?,?)",
                            (cid, "assistant", ans, reas, json.dumps(final_meta, ensure_ascii=False), ts_now),
                        )
                    self.db.execute("UPDATE conversations SET updated_at = ? WHERE id = ?", (ts_now, cid))
                    self.db.commit()
                    msg_cnt = self.db.execute("SELECT COUNT(*) FROM messages WHERE conv_id = ?", (cid,)).fetchone()[0]
                    if msg_cnt == 2 and ans and not error_msg and user_text:
                        asyncio.create_task(self._auto_title_conv(cid, model, user_text, ans))

        asyncio.create_task(run_job_collector())

        sse_head = (
            "HTTP/1.1 200 OK\r\n"
            "Content-Type: text/event-stream; charset=utf-8\r\n"
            "Cache-Control: no-cache\r\n"
            "X-Accel-Buffering: no\r\n\r\n"
        ).encode("ascii")
        writer.write(sse_head)
        await writer.drain()

        try:
            while True:
                ev = await sse_q.get()
                if ev is None:
                    break
                chunk = ("data: " + json.dumps(ev, ensure_ascii=False) + "\n\n").encode("utf-8")
                writer.write(chunk)
                await writer.drain()
        except Exception:
            # Browser disconnected; background run_job_collector keeps running & saving!
            pass

    async def _auto_title_conv(self, cid: str, model: str, user_text: str, ans_text: str) -> None:
        if not self.hub.online:
            return
        t_req = secrets.token_hex(8)
        tq: asyncio.Queue = asyncio.Queue()
        self.hub.stream_queues[t_req] = tq
        try:
            await self.hub.send_json({
                "type": "chat_req",
                "id": t_req,
                "model": model,
                "messages": [
                    {"role": "system", "content": "请根据用户的提问和助手回答，生成一个简短准确的中文对话标题（4到12个字，不要引号、书名号或句号，直接输出标题文本）。"},
                    {"role": "user", "content": f"用户：{user_text[:400]}\n助手：{ans_text[:400]}"},
                ],
                "reasoning_effort": "none",
                "temperature": 0.3,
                "max_tokens": 28,
                "web_search": False,
            })
            parts = []
            while True:
                ev = await asyncio.wait_for(tq.get(), timeout=20.0)
                if ev.get("type") == "delta" and ev.get("content"):
                    parts.append(ev["content"])
                elif ev.get("type") in ("done", "error"):
                    break
            raw_t = "".join(parts)
            first_ln = next((ln.strip() for ln in raw_t.splitlines() if ln.strip()), "")
            title = first_ln.strip("《》\"'“”。.!！?？#*- \t")
            if title:
                self.db.execute("UPDATE conversations SET title = ? WHERE id = ?", (title[:32], cid))
                self.db.commit()
        except Exception:
            pass
        finally:
            self.hub.stream_queues.pop(t_req, None)

    async def _is_kokona_roleplay_intent(self, user_text: str, model: str) -> bool:
        low = user_text.lower()
        if any(k in low for k in ("扮演", "角色扮演", "cos", "（", "(", "nsfw", "鬼脑", "激活", "启用", "开启")):
            return True
        meta_cues = (
            "技能", "大招", "被动", "配装", "武器", "强度", "攻略", "出装",
            "背景故事", "介绍", "词条", "设定",
            "怎么样", "强不强", "怎么玩", "是谁", "几岁", "身高", "台词", "语音", "评测", "排行",
        )
        if any(k in low for k in meta_cues):
            return False
        if not self.hub.online:
            return True
        c_req = secrets.token_hex(8)
        cq: asyncio.Queue = asyncio.Queue()
        self.hub.stream_queues[c_req] = cq
        try:
            await self.hub.send_json({
                "type": "chat_req",
                "id": c_req,
                "model": model,
                "messages": [
                    {"role": "system", "content": "判断用户输入是『想与角色心夏对话/角色扮演/开启心夏人设』（输出 YES）还是『客观询问游戏角色心夏的资料、技能、攻略、设定』（输出 NO）。只输出 YES 或 NO。"},
                    {"role": "user", "content": user_text[:300]},
                ],
                "reasoning_effort": "none",
                "temperature": 0.0,
                "max_tokens": 4,
                "web_search": False,
            })
            ans = []
            while True:
                ev = await asyncio.wait_for(cq.get(), timeout=10.0)
                if ev.get("type") == "delta" and ev.get("content"):
                    ans.append(ev["content"])
                elif ev.get("type") in ("done", "error"):
                    break
            return "".join(ans).strip().upper().startswith("YES")
        except Exception:
            return True
        finally:
            self.hub.stream_queues.pop(c_req, None)

    @staticmethod
    async def _send_json(
        writer: asyncio.StreamWriter,
        code: int,
        obj: dict,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        reason = {200: "OK", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 413: "Payload Too Large", 429: "Too Many Requests", 500: "Internal Server Error", 503: "Service Unavailable", 504: "Gateway Timeout"}.get(code, "OK")
        hdrs = [
            f"HTTP/1.1 {code} {reason}",
            "Content-Type: application/json; charset=utf-8",
            f"Content-Length: {len(raw)}",
            "Cache-Control: no-store",
        ]
        if extra_headers:
            for k, v in extra_headers.items():
                hdrs.append(f"{k}: {v}")
        writer.write(("\r\n".join(hdrs) + "\r\n\r\n").encode("ascii") + raw)
        await writer.drain()


async def main() -> None:
    cfg = load_config()
    db = sqlite3.connect(DB_PATH)
    init_db(db)
    app = AppServer(cfg, db)
    host = cfg.get("listen_host", "127.0.0.1")
    port = int(cfg.get("listen_port", 18340))
    server = await asyncio.start_server(app.handle_client, host, port)
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass
    async with server:
        await stop_event.wait()


if __name__ == "__main__":
    asyncio.run(main())

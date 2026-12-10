import asyncio
import base64
import ctypes
import hashlib
import json
import os
import re
import secrets
import shutil
import socket
import ssl
import string
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
ROUTER_SCRIPT = ROOT_DIR / "Start-Qwen4Router.ps1"
SECRET_FILE = Path(os.environ.get("LOCALAPPDATA", "")) / "Qwen4Local" / "lc-bridge-secret.txt"
BRIDGE_URL = os.environ.get("LC_BRIDGE_URL", "wss://lc.akizukikokona.com/ws/bridge")
LOCAL_LLAMA = "http://127.0.0.1:18240"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

PRESETS = [
    "Kokona-Qwen4-32K",
    "Kokona-Qwen4-64K",
    "Kokona-Qwen4-128K",
    "Kokona-Qwen4-32K-Vision",
    "Kokona-Qwen4-64K-Vision",
    "Kokona-Qwen4-128K-Vision",
]

AGENT_TOOL_NAMES = {"list_dir", "read_file", "write_file", "edit_file", "run_command"}

AGENT_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "list_dir",
            "description": "列出工作区指定目录下的子目录和文件。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对工作区的路径，默认为 '.'"}
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "读取本地文本文件指定行范围的内容。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对工作区或绝对文件路径"},
                    "start_line": {"type": "integer", "description": "起始行号（从1开始，默认1）"},
                    "end_line": {"type": "integer", "description": "结束行号（默认200）"},
                },
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "write_file",
            "description": "创建或覆盖写入本地文件（会自动创建父目录）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "文件路径"},
                    "content": {"type": "string", "description": "完整文件内容"},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edit_file",
            "description": "对本地文件执行精确文本替换。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "文件路径"},
                    "target": {"type": "string", "description": "要替换的原文本（必须精确匹配）"},
                    "replacement": {"type": "string", "description": "替换后的新文本"},
                },
                "required": ["path", "target", "replacement"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_command",
            "description": "在工作区中通过 PowerShell 7 (pwsh) 执行本地命令，返回退出码和输出。",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "要执行的 PowerShell 命令"},
                    "cwd": {"type": "string", "description": "执行目录（默认工作区根目录）"},
                },
                "required": ["command"],
            },
        },
    },
]


def get_win_drives() -> list[str]:
    drives = []
    try:
        bitmask = ctypes.windll.kernel32.GetLogicalDrives()
        for i, letter in enumerate(string.ascii_uppercase):
            if bitmask & (1 << i):
                drives.append(f"{letter}:\\")
    except Exception:
        drives = ["C:\\", "D:\\"]
    return drives


def browse_dirs(path_str: str = "") -> dict:
    drives = get_win_drives()
    raw = (path_str or "").strip()
    target = ROOT_DIR if not raw else Path(raw)
    if not target.exists() or not target.is_dir():
        target = ROOT_DIR
    target = target.resolve()
    dirs = []
    try:
        for entry in sorted(target.iterdir(), key=lambda x: x.name.lower()):
            if entry.is_dir() and not entry.name.startswith("."):
                dirs.append(entry.name)
                if len(dirs) >= 200:
                    break
    except Exception as exc:
        return {"ok": False, "error": str(exc), "path": str(target), "drives": drives, "dirs": []}
    parent = str(target.parent) if target.parent != target else ""
    return {"ok": True, "path": str(target), "parent": parent, "dirs": dirs, "drives": drives}


def import_mcp_zip(filename: str, zip_b64: str) -> dict:
    import io
    raw_bytes = base64.b64decode(zip_b64)
    stem = re.sub(r"[^a-zA-Z0-9_-]+", "_", Path(filename or "mcp_plugin").stem).strip("_") or "mcp_plugin"
    plugin_root = ROOT_DIR / "mcp_plugins" / stem
    if plugin_root.exists():
        shutil.rmtree(plugin_root, ignore_errors=True)
    plugin_root.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
        for member in zf.infolist():
            rel = Path(member.filename)
            if rel.is_absolute() or ".." in rel.parts:
                continue
            dest = (plugin_root / rel).resolve()
            if not dest.is_relative_to(plugin_root.resolve()):
                continue
            if member.is_dir():
                dest.mkdir(parents=True, exist_ok=True)
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(member) as src, open(dest, "wb") as dst:
                    shutil.copyfileobj(src, dst)

    children = list(plugin_root.iterdir())
    work_dir = children[0] if len(children) == 1 and children[0].is_dir() else plugin_root

    mcp_cfg_path = ROOT_DIR / "qwen-web-mcp.json"
    cfg = {"mcpServers": {}}
    if mcp_cfg_path.is_file():
        try:
            cfg = json.loads(mcp_cfg_path.read_text(encoding="utf-8"))
        except Exception:
            cfg = {"mcpServers": {}}
    servers = cfg.setdefault("mcpServers", {})
    added = []

    mcp_json = work_dir / "mcp.json"
    if mcp_json.is_file():
        sub = json.loads(mcp_json.read_text(encoding="utf-8"))
        sub_servers = sub.get("mcpServers") if isinstance(sub, dict) else None
        if isinstance(sub_servers, dict) and sub_servers:
            for k, v in sub_servers.items():
                if isinstance(v, dict):
                    args = [
                        str((work_dir / a).resolve()) if isinstance(a, str) and (work_dir / a).exists() else a
                        for a in (v.get("args") or [])
                    ]
                    entry = dict(v)
                    entry["args"] = args
                    servers[k] = entry
                    added.append(k)

    if not added:
        py_candidates = [p for p in ("server.py", "main.py", "app.py", "mcp_server.py") if (work_dir / p).is_file()]
        if not py_candidates:
            py_candidates = [p.name for p in sorted(work_dir.glob("*.py"))]
        js_candidates = [p for p in ("index.js", "server.js", "dist/index.js", "build/index.js") if (work_dir / p).is_file()]
        if py_candidates:
            entry_py = str((work_dir / py_candidates[0]).resolve())
            servers[stem] = {"command": sys.executable, "args": ["-I", "-u", entry_py]}
            added.append(stem)
        elif js_candidates:
            node_exe = shutil.which("node") or "node"
            entry_js = str((work_dir / js_candidates[0]).resolve())
            servers[stem] = {"command": node_exe, "args": [entry_js]}
            added.append(stem)
        else:
            return {"ok": False, "error": "压缩包内未找到 mcp.json、*.py 或 *.js 入口文件"}

    mcp_cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"ok": True, "added": added, "path": str(work_dir)}


def resolve_ws_path(workspace: str, rel_or_abs: str, allow_outside: bool, extra_workspaces: list[str] | None = None) -> Path:
    roots = [Path(workspace).resolve()]
    for ew in (extra_workspaces or []):
        if str(ew or "").strip():
            try:
                roots.append(Path(str(ew).strip()).resolve())
            except Exception:
                pass
    raw = (rel_or_abs or ".").strip()
    p = Path(raw)
    target = (p if p.is_absolute() else (roots[0] / p)).resolve()
    if not allow_outside and not any(target.is_relative_to(r) for r in roots):
        raise PermissionError(f"路径超出工作区沙箱范围 ({roots[0]})，如需访问请开启完全权限")
    return target


def _kill_process_tree(proc: subprocess.Popen) -> None:
    """终止整个进程树（Windows 用 taskkill /T，其它平台先 killpg 再兜底）。

    subprocess.run(timeout=) 只终止直接子进程；PowerShell 命令里的管道/子进程
    会留下孤儿并继续持有 stdout 管道，父进程读管道就永远阻塞。
    """
    try:
        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
            )
        else:
            import os as _os
            import signal as _signal
            try:
                _os.killpg(_os.getpgid(proc.pid), _signal.SIGKILL)
            except Exception:
                proc.kill()
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
    finally:
        try:
            proc.wait(timeout=5)
        except Exception:
            pass


def execute_agent_tool(fn_name: str, args: dict, workspace: str, allow_outside: bool, extra_workspaces: list[str] | None = None) -> tuple[str, bool]:
    try:
        if fn_name == "list_dir":
            target = resolve_ws_path(workspace, str(args.get("path") or "."), allow_outside, extra_workspaces)
            if not target.is_dir():
                return f"目录不存在: {target}", True
            skip_dirs = {".git", "node_modules", "__pycache__", ".venv", "venv"}
            lines = []
            is_root = target == resolve_ws_path(workspace, ".", allow_outside, extra_workspaces)
            for entry in sorted(target.iterdir(), key=lambda x: (not x.is_dir(), x.name.lower())):
                if entry.is_dir() and entry.name in skip_dirs and is_root:
                    continue
                tag = "[DIR]" if entry.is_dir() else f"[FILE {entry.stat().st_size}B]"
                lines.append(f"{tag} {entry.name}")
                if len(lines) >= 150:
                    lines.append("... (已截断，最多显示 150 项)")
                    break
            return "\n".join(lines) if lines else "(空目录)", False

        if fn_name == "read_file":
            target = resolve_ws_path(workspace, str(args.get("path") or ""), allow_outside, extra_workspaces)
            if not target.is_file():
                return f"文件不存在: {target}", True
            s_line = max(1, int(args.get("start_line") or 1))
            e_line = max(s_line, min(s_line + 249, int(args.get("end_line") or (s_line + 149))))
            out = []
            total_lines = 0
            with open(target, "r", encoding="utf-8", errors="replace") as f:
                for idx, line in enumerate(f, 1):
                    total_lines = idx
                    if idx < s_line:
                        continue
                    if idx <= e_line:
                        out.append(f"{idx}: {line.rstrip()}")
            text = "\n".join(out)
            if len(text) > 12288:
                text = text[:12288] + "\n... (输出已截断至 12KB)"
            if total_lines > e_line:
                text += f"\n[共 {total_lines} 行，以上为 {s_line}-{e_line} 行，可传 start_line/end_line 继续读取]"
            return text or "(空文件)", False

        if fn_name == "write_file":
            target = resolve_ws_path(workspace, str(args.get("path") or ""), allow_outside, extra_workspaces)
            content = str(args.get("content") or "")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
            return f"已写入文件: {target} ({len(content)} 字符)", False

        if fn_name == "edit_file":
            target = resolve_ws_path(workspace, str(args.get("path") or ""), allow_outside, extra_workspaces)
            if not target.is_file():
                return f"文件不存在: {target}", True
            old_text = str(args.get("target") or "")
            new_text = str(args.get("replacement") or "")
            raw = target.read_text(encoding="utf-8", errors="replace")
            if old_text not in raw:
                return "未找到精确匹配的 target 文本，未修改文件", True
            updated = raw.replace(old_text, new_text, 1)
            target.write_text(updated, encoding="utf-8")
            return f"已更新文件: {target}", False

        if fn_name == "run_command":
            command = str(args.get("command") or "").strip()
            if not command:
                return "命令不能为空", True
            cwd = resolve_ws_path(workspace, str(args.get("cwd") or "."), allow_outside, extra_workspaces)
            if not cwd.is_dir():
                return f"执行目录不存在: {cwd}", True
            shell_exe = shutil.which("pwsh") or shutil.which("powershell") or "powershell.exe"
            # 用 Popen 而非 subprocess.run：run() 超时只 kill 直接子进程，
            # 管道里残留的子孙进程仍持有 stdout，导致父进程读管道永久阻塞
            # （实测会留下孤儿 pwsh），表现为工具卡在 running 且永不返回。
            proc = subprocess.Popen(
                [shell_exe, "-NoProfile", "-NonInteractive", "-Command", command],
                cwd=str(cwd),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                stdin=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                errors="replace",
                creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0,
            )
            try:
                stdout, stderr = proc.communicate(timeout=120)
                returncode = proc.returncode
            except subprocess.TimeoutExpired:
                _kill_process_tree(proc)
                try:
                    stdout, stderr = proc.communicate(timeout=5)
                except Exception:
                    stdout, stderr = "", ""
                return (
                    f"命令执行超时（120s）已被终止，可能产生残留进程。命令: {command[:200]}",
                    True,
                )
            out_parts = [f"[退出码: {returncode}]"]
            if (stdout or "").strip():
                out_parts.append(stdout.strip())
            if (stderr or "").strip():
                out_parts.append("[STDERR]\n" + stderr.strip())
            joined = "\n".join(out_parts)
            if len(joined) > 16384:
                joined = joined[:16384] + "\n... (输出已截断至 16KB)"
            return joined, returncode != 0

        return f"未知工具: {fn_name}", True
    except Exception as exc:
        return f"工具执行失败: {exc}", True


def read_secret() -> str:
    if not SECRET_FILE.is_file():
        raise RuntimeError(f"Missing bridge secret file: {SECRET_FILE}")
    return SECRET_FILE.read_text(encoding="utf-8").strip()


def http_json(method: str, url: str, body: dict | None = None, timeout: float = 5.0) -> dict:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def query_gpu() -> dict:
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
            text=True,
            timeout=3,
        ).strip()
        parts = [p.strip() for p in out.split(",")]
        return {
            "name": parts[0],
            "vram_used_mib": round(float(parts[1])),
            "vram_total_mib": round(float(parts[2])),
            "gpu_util": round(float(parts[3])),
            "gpu_temp": round(float(parts[4])),
        }
    except Exception:
        return {}


def query_status() -> dict:
    gpu = query_gpu()
    llama_running = False
    active_model = None
    models = []
    mcp_tools = []
    try:
        h = http_json("GET", f"{LOCAL_LLAMA}/health", timeout=2.0)
        llama_running = h.get("status") == "ok"
        if llama_running:
            m = http_json("GET", f"{LOCAL_LLAMA}/models", timeout=2.5)
            for item in m.get("data", []):
                st = item.get("status", {}).get("value", "unloaded")
                models.append({"id": item["id"], "status": st})
                if st == "loaded":
                    active_model = item["id"]
            try:
                t_raw = http_json("GET", f"{LOCAL_LLAMA}/tools", timeout=2.0)
                if isinstance(t_raw, list):
                    mcp_tools = [t.get("tool") or t.get("display_name") for t in t_raw if isinstance(t, dict)]
            except Exception:
                pass
    except Exception:
        llama_running = False
    return {
        "llama_running": llama_running,
        "active_model": active_model,
        "models": models or [{"id": p, "status": "unloaded"} for p in PRESETS],
        "mcp_tools": mcp_tools,
        "gpu": gpu,
    }


def find_local_llama_pids() -> list[int]:
    ps = (
        "Get-CimInstance Win32_Process -Filter \"Name='llama-server.exe'\" | "
        "Where-Object { $_.CommandLine -match '--port\\s+18240' -and $_.CommandLine -match '--host\\s+127\\.0\\.0\\.1' } | "
        "Select-Object -ExpandProperty ProcessId"
    )
    out = subprocess.check_output(
        ["powershell", "-NoProfile", "-Command", ps], text=True, timeout=6
    ).strip()
    pids = []
    for line in out.splitlines():
        line = line.strip()
        if line.isdigit():
            pids.append(int(line))
    return pids


class LocalController:
    def __init__(self):
        self.router_proc: subprocess.Popen | None = None
        self.active_chats: dict[str, bool] = {}

    def start_llama(self, model: str = "Kokona-Qwen4-32K") -> dict:
        st = query_status()
        if not st["llama_running"]:
            ps_exe = shutil.which("pwsh") or "powershell"
            self.router_proc = subprocess.Popen(
                [
                    ps_exe,
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(ROUTER_SCRIPT),
                    "-Port",
                    "18240",
                ],
                cwd=str(ROOT_DIR),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
            )
            for _ in range(60):
                try:
                    h = http_json("GET", f"{LOCAL_LLAMA}/health", timeout=1.5)
                    if h.get("status") == "ok":
                        break
                except Exception:
                    pass
                if self.router_proc.poll() is not None:
                    return {"ok": False, "error": f"Router 提前退出 ({self.router_proc.returncode})"}
                import time
                time.sleep(0.5)
            else:
                return {"ok": False, "error": "启动 Router 超时"}

        return self.switch_model(model)

    def switch_model(self, model: str) -> dict:
        if model not in PRESETS:
            return {"ok": False, "error": f"未知档位: {model}"}
        try:
            http_json("POST", f"{LOCAL_LLAMA}/models/load", {"model": model}, timeout=30.0)
            import time
            for _ in range(120):
                st = query_status()
                if st["active_model"] == model:
                    return {"ok": True, **st}
                time.sleep(0.5)
            return {"ok": False, "error": f"等待 {model} 加载超时"}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def stop_llama(self) -> dict:
        if self.router_proc and self.router_proc.poll() is None:
            self.router_proc.terminate()
            try:
                self.router_proc.wait(timeout=5)
            except Exception:
                self.router_proc.kill()
        self.router_proc = None
        for pid in find_local_llama_pids():
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        import time
        time.sleep(1.0)
        return {"ok": True, **query_status()}


class WsClient:
    def __init__(self, url: str, secret: str):
        self.url = url
        self.secret = secret
        self.reader: asyncio.StreamReader | None = None
        self.writer: asyncio.StreamWriter | None = None
        self.write_lock = asyncio.Lock()
        self.ctrl = LocalController()
        self.pending_confirms: dict[str, tuple[threading.Event, dict]] = {}
        self.jobs: dict[str, dict] = {}

    async def connect(self) -> None:
        if not self.url.startswith("wss://"):
            raise RuntimeError(f"bridge url 必须是 wss://，当前: {self.url}")
        rest = self.url[6:]
        host_port, _, path = rest.partition("/")
        path = "/" + path
        host, _, port_s = host_port.partition(":")
        port = int(port_s) if port_s else 443
        ctx = ssl.create_default_context()
        # DNS 抖动时 getaddrinfo 可能卡很久，加硬超时让主循环能及时重试
        self.reader, self.writer = await asyncio.wait_for(
            asyncio.open_connection(host, port, ssl=ctx), timeout=20.0
        )
        ws_key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host_port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {ws_key}\r\n"
            "Sec-WebSocket-Version: 13\r\n"
            f"X-Bridge-Secret: {self.secret}\r\n\r\n"
        ).encode("ascii")
        self.writer.write(req)
        await self.writer.drain()
        sock = self.writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except Exception:
                pass
        head = (await asyncio.wait_for(self.reader.readuntil(b"\r\n\r\n"), timeout=15)).decode("utf-8", "replace")
        if " 101 " not in head.splitlines()[0]:
            raise RuntimeError(f"WS handshake failed: {head.splitlines()[0]}")

    async def send_frame(self, opcode: int, payload: bytes) -> None:
        mask = secrets.token_bytes(4)
        length = len(payload)
        header = bytearray([0x80 | (opcode & 0x0F)])
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytearray(payload)
        for i in range(length):
            masked[i] ^= mask[i & 3]
        async with self.write_lock:
            self.writer.write(bytes(header) + bytes(masked))
            await self.writer.drain()

    async def send_json(self, obj: dict) -> None:
        await self.send_frame(0x1, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    async def read_frame(self) -> tuple[int, bytes]:
        b1, b2 = await self.reader.readexactly(2)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack("!H", await self.reader.readexactly(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
        mask = await self.reader.readexactly(4) if masked else b""
        payload = bytearray(await self.reader.readexactly(length))
        if masked:
            for i in range(length):
                payload[i] ^= mask[i & 3]
        return opcode, bytes(payload)

    def _run_tool_with_heartbeat(self, fn_name, parsed_args, workspace, allow_outside,
                                 extra_workspaces, main_loop, q, req_id):
        """执行工具，同时每 20s 发一次心跳。

        服务端等待"下一个事件"的阈值是 600s。像 Get-ChildItem -Recurse 这类
        慢命令一旦跑上十几分钟，期间没有任何事件，服务端就会判"推理超时"，
        前端表现为长时间无响应后报错。这里把心跳与执行解耦，保证任务可见。
        """
        done = threading.Event()
        started = time.monotonic()

        def beat():
            while not done.wait(20.0):
                elapsed = int(time.monotonic() - started)
                main_loop.call_soon_threadsafe(
                    q.put_nowait,
                    {
                        "type": "status",
                        "id": req_id,
                        "text": f"{fn_name} 执行中… 已 {elapsed}s",
                    },
                )

        th = threading.Thread(target=beat, daemon=True)
        th.start()
        try:
            return execute_agent_tool(fn_name, parsed_args, workspace, allow_outside, extra_workspaces)
        finally:
            done.set()

    async def handle_message(self, msg: dict) -> None:
        t = msg.get("type")
        req_id = msg.get("id")
        if t == "status":
            res = await asyncio.to_thread(query_status)
            await self.send_json({"type": "status_res", "id": req_id, **res})
        elif t == "control":
            action = msg.get("action")
            model = msg.get("model") or "Kokona-Qwen4-32K"
            if action == "start":
                res = await asyncio.to_thread(self.ctrl.start_llama, model)
            elif action == "stop":
                res = await asyncio.to_thread(self.ctrl.stop_llama)
            elif action == "switch_model":
                res = await asyncio.to_thread(self.ctrl.switch_model, model)
            else:
                res = {"ok": False, "error": f"Unknown action: {action}"}
            await self.send_json({"type": "control_res", "id": req_id, **res})
        elif t == "browse_dirs":
            res = await asyncio.to_thread(browse_dirs, str(msg.get("path") or ""))
            await self.send_json({"type": "browse_dirs_res", "id": req_id, **res})
        elif t == "import_mcp":
            try:
                res = await asyncio.to_thread(import_mcp_zip, str(msg.get("filename") or ""), str(msg.get("zip_b64") or ""))
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}
            await self.send_json({"type": "import_mcp_res", "id": req_id, **res})
        elif t == "tool_confirm_res":
            cid = str(msg.get("confirm_id") or "")
            pair = self.pending_confirms.get(cid)
            if pair:
                ev, box = pair
                box["allow"] = bool(msg.get("allow", False))
                ev.set()
        elif t == "job_replay":
            job = self.jobs.get(req_id or "")
            offset = int(msg.get("offset") or 0)
            if job:
                evs = job["events"][offset:]
                for ev in evs:
                    await self.send_json(ev)
                # 断线期间如果任务已经跑完，重放的最后一条可能不是 done（例如
                # 收尾事件是在断线后产生的）。补发一条 done，避免前端永远等待。
                if job.get("done") and not any(
                    isinstance(e, dict) and e.get("type") == "done" for e in evs
                ):
                    await self.send_json({
                        "type": "done",
                        "id": req_id,
                        "meta": job.get("meta") or {},
                    })
            else:
                # 桥接进程重启后内存里的任务记录会丢失（这是进程级状态，无法保留）。
                # 明确告知服务端"任务已丢失"而不是含糊的"记录已过期"，
                # 让服务端能把已收到的部分落库，并给用户一个可理解的交代。
                await self.send_json({
                    "type": "job_lost",
                    "id": req_id,
                    "reason": "桥接进程已重启，本机任务记录随进程丢失",
                })
        elif t == "chat_cancel":
            self.ctrl.active_chats[req_id] = False
        elif t == "chat_req":
            asyncio.create_task(self.run_chat(msg))

    async def run_chat(self, msg: dict) -> None:
        req_id = msg["id"]
        self.ctrl.active_chats[req_id] = True
        try:
            await asyncio.to_thread(self._stream_chat_sync, msg)
        except Exception as exc:
            await self.send_json({"type": "error", "id": req_id, "error": str(exc)})
        finally:
            self.ctrl.active_chats.pop(req_id, None)

    def _stream_chat_sync(self, msg: dict) -> None:
        req_id = msg["id"]
        loop = asyncio.new_event_loop()

        def emit(obj: dict) -> None:
            # Schedule onto main loop safely? We'll use a thread-safe queue or run via main_loop!
            pass

        raise NotImplementedError

    async def run_chat_async(self, msg: dict) -> None:
        req_id = msg["id"]
        self.ctrl.active_chats[req_id] = True
        main_loop = asyncio.get_running_loop()
        q: asyncio.Queue = asyncio.Queue()

        def worker():
            try:
                st_now = query_status()
                if not st_now.get("llama_running"):
                    main_loop.call_soon_threadsafe(
                        q.put_nowait,
                        {"type": "status", "id": req_id, "text": "正在冷启动本机模型，请稍候…"},
                    )
                    res_st = self.ctrl.start_llama(msg.get("model", "Kokona-Qwen4-32K"))
                    if not res_st.get("ok"):
                        raise RuntimeError(res_st.get("error") or "冷启动模型失败")
                elif st_now.get("active_model") != msg.get("model", "Kokona-Qwen4-32K"):
                    want = msg.get("model", "Kokona-Qwen4-32K")
                    have = st_now.get("active_model") or ""
                    # 以前只要档位名不同就硬切：/models/load 对"同权重不同别名"会失败，
                    # 直接抛 HTTP 500 让整轮对话挂掉。现在改为：切档失败就退回到当前已加载
                    # 的档位继续推理，并把差异如实告诉用户，绝不让一条消息白掉。
                    main_loop.call_soon_threadsafe(
                        q.put_nowait,
                        {"type": "status", "id": req_id, "text": f"正在切换至 {want}…"},
                    )
                    res_sw = self.ctrl.switch_model(want)
                    if not res_sw.get("ok"):
                        main_loop.call_soon_threadsafe(
                            q.put_nowait,
                            {
                                "type": "status",
                                "id": req_id,
                                "text": f"切换到 {want} 未成功（{res_sw.get('error') or '未知原因'}），沿用当前 {have or '已加载'} 继续回答…",
                            },
                        )
                        # 沿用当前已加载档位，而不是让整轮请求失败
                        msg["model"] = have or want

                messages = list(msg["messages"])
                mode = str(msg.get("mode") or "chat")
                workspace = str(msg.get("workspace") or "").strip()
                extra_workspaces = [str(w).strip() for w in (msg.get("extra_workspaces") or []) if str(w).strip()]
                perm_mode = str(msg.get("perm_mode") or "confirm")
                enable_web = bool(msg.get("web_search", False))
                disabled_mcp = {str(x) for x in (msg.get("disabled_mcp_tools") or []) if str(x)}
                tools_def = []
                if enable_web:
                    try:
                        raw_tools = http_json("GET", f"{LOCAL_LLAMA}/tools", timeout=3.0)
                        if isinstance(raw_tools, list) and raw_tools:
                            for t in raw_tools:
                                if not isinstance(t, dict) or not t.get("definition"):
                                    continue
                                t_name = str(t.get("tool") or t.get("display_name") or t["definition"].get("function", {}).get("name") or "")
                                if t_name and t_name in disabled_mcp:
                                    continue
                                tools_def.append(t["definition"])
                    except Exception:
                        pass
                if mode == "agent" and workspace:
                    tools_def.extend(AGENT_TOOLS)
                if not tools_def:
                    tools_def = None

                has_images = any(
                    isinstance(m.get("content"), list)
                    and any(isinstance(p, dict) and p.get("type") == "image_url" for p in m["content"])
                    for m in messages
                    if isinstance(m, dict)
                )
                model_name = str(msg.get("model") or "Kokona-Qwen4-32K")
                ctx_limit = 131072 if "128K" in model_name else (65536 if "64K" in model_name else 32768)

                def est_tokens(msgs_list: list[dict]) -> int:
                    # 分开估算：中文内容按 2.8 字符/token，工具输出多为 ASCII 路径与
                    # 表格，实际 token 密度接近 3.2；统一按 2.8 会低估工具结果体积。
                    text_ch = 0
                    tool_ch = 0
                    for mm in msgs_list:
                        if not isinstance(mm, dict):
                            continue
                        c_len = len(str(mm.get("content") or ""))
                        if mm.get("role") == "tool":
                            tool_ch += c_len
                        else:
                            text_ch += c_len
                        if mm.get("tool_calls"):
                            text_ch += len(json.dumps(mm["tool_calls"], ensure_ascii=False))
                    return int(text_ch / 2.8 + tool_ch / 3.2) + 800

                def compact_old_tools(msgs_list: list[dict], keep_recent_tools: int = 2) -> None:
                    tool_indices = [idx for idx, mm in enumerate(msgs_list) if isinstance(mm, dict) and mm.get("role") == "tool"]
                    cutoff = len(tool_indices) - keep_recent_tools if keep_recent_tools > 0 else len(tool_indices)
                    for idx in tool_indices[:max(0, cutoff)]:
                        c = str(msgs_list[idx].get("content") or "")
                        if len(c) > 360 and not c.startswith("[工具结果已总结"):
                            msgs_list[idx]["content"] = f"[工具结果已总结 ({len(c)} 字符) — 已在前轮读取]\n{c[:240]}\n..."

                def snapshot_for_archive(msgs_list: list[dict], budget: int = 120000) -> list[dict]:
                    """把即将被压缩掉的消息留一份可回看的快照（供 WebUI 展开）。"""
                    preview: list[dict] = []
                    used = 0
                    for hm in msgs_list:
                        role = str(hm.get("role") or "user")
                        c_str = str(hm.get("content") or "")
                        tc = hm.get("tool_calls")
                        if isinstance(tc, list) and tc:
                            names = ", ".join(
                                str(((t or {}).get("function") or {}).get("name") or "")
                                for t in tc if isinstance(t, dict)
                            ).strip(", ")
                            c_str = (f"[工具调用: {names}] " + c_str).strip()
                        if used >= budget:
                            preview.append({"role": role, "content": "", "truncated": True})
                            break
                        room = budget - used
                        item = {"role": role, "content": c_str[:room]}
                        if len(c_str) > room:
                            item["truncated"] = True
                        preview.append(item)
                        used += len(item["content"])
                    return preview

                def auto_compact_messages(msgs_list: list[dict], force: bool = False) -> dict | None:
                    compact_old_tools(msgs_list, keep_recent_tools=0 if force else 2)
                    if not force and est_tokens(msgs_list) <= int(ctx_limit * 0.80):
                        return None
                    sys_msgs = [mm for mm in msgs_list if isinstance(mm, dict) and mm.get("role") == "system"]
                    non_sys = [mm for mm in msgs_list if isinstance(mm, dict) and mm.get("role") != "system"]
                    if len(non_sys) <= 2:
                        return None
                    tail_n = min(2, len(non_sys) - 1)
                    head, tail = non_sys[:-tail_n], non_sys[-tail_n:]
                    for tm in tail:
                        if tm.get("role") == "tool":
                            tc = str(tm.get("content") or "")
                            if len(tc) > (600 if force else 1800):
                                tm["content"] = tc[: (500 if force else 1500)] + "\n... [已截断]"
                    flat_lines = []
                    cap_chars = int(ctx_limit * 0.55 * 2.8)
                    tot_c = 0
                    for hm in reversed(head):
                        r_name = hm.get("role", "user")
                        c_str = str(hm.get("content") or "")
                        if r_name == "tool":
                            line = f"tool: {c_str[:800]}"
                        elif hm.get("tool_calls"):
                            line = f"assistant: {c_str[:300]} [tool_calls]"
                        else:
                            line = f"{r_name}: {c_str[:1200]}"
                        if tot_c + len(line) > cap_chars and flat_lines:
                            break
                        flat_lines.append(line)
                        tot_c += len(line)
                    flat_lines.reverse()
                    summary = ""
                    try:
                        sum_prompt = (
                            "你是自主编码/逆向 Agent 的上下文交接压缩器。压缩后模型只能看到你的摘要与最近几条消息。\n"
                            "请按以下结构化清单输出详尽、可直接接续工作的交接摘要（禁止空泛废话，必须保留精确文件路径、命令结论与数字，不要遗漏任何已确认存在的资产）：\n"
                            "1. 核心目标与用户约束（含用户的明确要求、禁止事项与工作区路径）\n"
                            "2. 已确认存在的资产与关键文件（列出发现/创建/修改的精确路径、大小及用途，切勿丢失路径）\n"
                            "3. 已完成进度与已验证结论（精确字节偏移、签名、密钥、解码/测试结果）\n"
                            "4. 踩过的坑与已排除路线（具体报错、失败尝试，避免重复走弯路）\n"
                            "5. 待办事项与下一步立即动作（恢复后应直接调用哪个工具继续推进）"
                        )
                        sum_body = {
                            "model": model_name,
                            "messages": [
                                {"role": "system", "content": sum_prompt},
                                {"role": "user", "content": "\n".join(flat_lines)},
                            ],
                            "temperature": 0.2,
                            "max_tokens": 1200,
                            "stream": False,
                            "chat_template_kwargs": {"enable_thinking": False},
                        }
                        s_req = urllib.request.Request(
                            f"{LOCAL_LLAMA}/v1/chat/completions",
                            data=json.dumps(sum_body, ensure_ascii=False).encode("utf-8"),
                            method="POST",
                            headers={"Content-Type": "application/json"},
                        )
                        with urllib.request.urlopen(s_req, timeout=45) as s_resp:
                            s_data = json.loads(s_resp.read().decode("utf-8", "replace"))
                            summary = ((s_data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
                    except Exception:
                        summary = ""
                    if not summary.strip():
                        summary = "\n".join(flat_lines[-6:])[:800]
                    msgs_list[:] = [*sys_msgs, {"role": "user", "content": f"[上下文自动压缩摘要]\n{summary.strip()}"}, *tail]
                    return {
                        "dropped": len(head),
                        "kept": len(tail),
                        "summary": summary.strip(),
                        "archive": snapshot_for_archive(head),
                    }

                acc_timings = {"prompt_n": 0, "prompt_ms": 0.0, "predicted_n": 0, "predicted_ms": 0.0, "cache_n": 0}
                last_ctx_tokens = 0
                len_cont = 0
                for _round in range(50):
                    if not self.ctrl.active_chats.get(req_id, False):
                        break
                    if _round >= 1:
                        # 每轮开头先发心跳，让服务端知道任务还活着。
                        # 服务端是"等下一个事件最多 600s"，多轮工具循环里若某轮
                        # 推理很久没有输出，会被误判成"推理超时"。
                        main_loop.call_soon_threadsafe(
                            q.put_nowait,
                            {"type": "status", "id": req_id,
                             "text": f"正在继续处理（第 {_round + 1} 轮工具循环）…"},
                        )
                        compact_old_tools(messages, keep_recent_tools=2)
                        if max(last_ctx_tokens, est_tokens(messages)) > int(ctx_limit * 0.70):
                            main_loop.call_soon_threadsafe(
                                q.put_nowait,
                                {"type": "status", "id": req_id, "text": "上下文接近上限，正在自动压缩早期对话…"},
                            )
                            snap = auto_compact_messages(messages, force=False)
                            if snap:
                                main_loop.call_soon_threadsafe(
                                    q.put_nowait,
                                    {
                                        "type": "compaction",
                                        "id": req_id,
                                        "kind": "auto",
                                        "trigger": "context",
                                        "dropped": snap["dropped"],
                                        "kept": snap["kept"],
                                        "summary": snap["summary"],
                                        "archive": snap["archive"],
                                    },
                                )
                    if _round == 0 and has_images:
                        main_loop.call_soon_threadsafe(
                            q.put_nowait,
                            {"type": "status", "id": req_id, "text": "正在解码图片…"},
                        )
                    effort = msg.get("reasoning_effort", "low")
                    thinking_on = effort not in ("none", "off")
                    eff_temp = float(msg.get("temperature", 0.6 if thinking_on else 0.4))
                    if mode == "agent" and tools_def:
                        eff_temp = min(eff_temp, 0.6 if thinking_on else 0.35)
                    body = {
                        "model": msg.get("model", "Kokona-Qwen4-32K"),
                        "messages": messages,
                        "temperature": eff_temp,
                        "max_tokens": int(msg.get("max_tokens", 4096)),
                        "top_p": float(msg.get("top_p", 0.95)),
                        "top_k": int(msg.get("top_k", 20)),
                        "min_p": float(msg.get("min_p", 0.05)),
                        "repeat_penalty": float(msg.get("repeat_penalty", 1.05)),
                        "presence_penalty": float(msg.get("presence_penalty", 0.5 if thinking_on else 0.0)),
                        "stream": True,
                        "stream_options": {"include_usage": True},
                        "timings_per_token": True,
                        "return_progress": True,
                    }
                    if tools_def and _round < 49:
                        body["tools"] = tools_def
                    if not thinking_on:
                        body["chat_template_kwargs"] = {"enable_thinking": False}
                    else:
                        body["reasoning_effort"] = effort

                    req = urllib.request.Request(
                        f"{LOCAL_LLAMA}/v1/chat/completions",
                        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                        method="POST",
                        headers={"Content-Type": "application/json"},
                    )
                    tool_calls_acc: dict[int, dict] = {}
                    assistant_text = []
                    finish_reason = None

                    round_timings = {}
                    last_pct = -1
                    last_status_t = 0.0
                    resp = None
                    for _attempt in range(2):
                        try:
                            resp = urllib.request.urlopen(req, timeout=600)
                            break
                        except urllib.error.HTTPError as he:
                            err_body = ""
                            try:
                                err_body = he.read().decode("utf-8", "replace")
                            except Exception:
                                pass
                            if he.code == 400 and _attempt == 0 and ("context" in err_body.lower() or "exceeds" in err_body.lower() or "n_ctx" in err_body.lower()):
                                main_loop.call_soon_threadsafe(
                                    q.put_nowait,
                                    {"type": "status", "id": req_id, "text": "上下文超限，正在自动压缩并重试…"},
                                )
                                snap = auto_compact_messages(messages, force=True)
                                if snap:
                                    main_loop.call_soon_threadsafe(
                                        q.put_nowait,
                                        {
                                            "type": "compaction",
                                            "id": req_id,
                                            "kind": "auto",
                                            "trigger": "overflow",
                                            "dropped": snap["dropped"],
                                            "kept": snap["kept"],
                                            "summary": snap["summary"],
                                            "archive": snap["archive"],
                                        },
                                    )
                                body["messages"] = messages
                                req = urllib.request.Request(
                                    f"{LOCAL_LLAMA}/v1/chat/completions",
                                    data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                                    method="POST",
                                    headers={"Content-Type": "application/json"},
                                )
                                continue
                            raise RuntimeError(f"HTTP {he.code}: {err_body or he.reason}")
                    speed_samples: list[tuple[int, float]] = []
                    last_tps_emit = 0.0
                    last_tc_emit: dict[int, float] = {}
                    cur_mode = ""
                    with resp:
                        for raw_line in resp:
                            if not self.ctrl.active_chats.get(req_id, False):
                                break
                            line = raw_line.decode("utf-8", "replace").strip()
                            if not line.startswith("data: "):
                                continue
                            data_s = line[6:]
                            if data_s == "[DONE]":
                                break
                            j = json.loads(data_s)
                            if "error" in j:
                                raise RuntimeError(json.dumps(j["error"], ensure_ascii=False))
                            if j.get("prompt_progress"):
                                pp = j["prompt_progress"]
                                cache = int(pp.get("cache", 0) or 0)
                                processed = int(pp.get("processed", 0) or 0) - cache
                                total = max(1, int(pp.get("total", 0) or 0) - cache)
                                pct = max(0, min(100, round(processed * 100 / total)))
                                now_m = time.monotonic()
                                if (pct != last_pct or now_m - last_status_t >= 0.2) and processed >= 0:
                                    last_pct = pct
                                    last_status_t = now_m
                                    if has_images and _round == 0 and processed <= 0:
                                        status_txt = "正在解码图片…"
                                    else:
                                        t_ms = float(pp.get("time_ms", 0) or 0)
                                        eta_str = ""
                                        if t_ms >= 300 and 0 < processed < total:
                                            eta_s = max(0.2, (t_ms / 1000.0) * (total / processed - 1))
                                            eta_str = f" (预计 {eta_s:.1f}s)" if eta_s < 10 else f" (预计 {round(eta_s)}s)"
                                        status_txt = f"正在处理上下文 {pct}%{eta_str}…"
                                    main_loop.call_soon_threadsafe(
                                        q.put_nowait,
                                        {"type": "status", "id": req_id, "text": status_txt},
                                    )
                            if j.get("timings"):
                                round_timings = j["timings"]
                                pn = int(round_timings.get("predicted_n", 0) or 0)
                                pms = float(round_timings.get("predicted_ms", 0) or 0)
                                if pn > 0 and pms > 0:
                                    speed_samples.append((pn, pms))
                                    while len(speed_samples) > 2 and pms - speed_samples[0][1] > 1500.0:
                                        speed_samples.pop(0)
                                    now_m = time.monotonic()
                                    if now_m - last_tps_emit >= 0.22:
                                        last_tps_emit = now_m
                                        dn = pn - speed_samples[0][0]
                                        dm = pms - speed_samples[0][1]
                                        # 首 token 时 predicted_ms 常为 0，除零会产生 1000000 tok/s
                                        # 这种假值；此时退回 predicted_per_second，仍无则跳过本次上报。
                                        reported = float(round_timings.get("predicted_per_second", 0) or 0)
                                        if dn > 0 and dm > 50.0:
                                            live_tps = dn * 1000.0 / dm
                                        elif reported > 0:
                                            live_tps = reported
                                        elif pms > 0:
                                            live_tps = pn * 1000.0 / pms
                                        else:
                                            live_tps = 0.0
                                        if live_tps <= 0 or live_tps > 10000:
                                            continue
                                        main_loop.call_soon_threadsafe(
                                            q.put_nowait,
                                            {
                                                "type": "timings",
                                                "id": req_id,
                                                "live_tps": round(live_tps, 2),
                                                "predicted_n": acc_timings["predicted_n"] + pn,
                                                "predicted_ms": round(acc_timings["predicted_ms"] + pms, 1),
                                                "prompt_n": int(round_timings.get("prompt_n", 0) or 0),
                                                "cache_n": int(round_timings.get("cache_n", 0) or 0),
                                                # ctx_used = 本轮实际输入 token。cache_n 是"本次
                                                # 命中了多少 KV 缓存"，多轮工具循环里会累加到几十万，
                                                # 它不是上下文占用，加进来会让显示爆表且乱跳。
                                                "ctx_used": int(round_timings.get("prompt_n", 0) or 0),
                                            },
                                        )
                            choices = j.get("choices") or []
                            if choices:
                                ch = choices[0]
                                if ch.get("finish_reason"):
                                    finish_reason = ch["finish_reason"]
                                delta = ch.get("delta") or {}
                                c_txt = delta.get("content") or ""
                                r_txt = delta.get("reasoning_content") or ""
                                tcs = delta.get("tool_calls") or []
                                if c_txt:
                                    assistant_text.append(c_txt)
                                if c_txt or r_txt:
                                    # Qwen4 可能「正文 → 思考 → 正文」交替输出：
                                    # 一旦检测到内容模式从 reasoning 翻到 content 或反向，
                                    # 发一条 promote_thinking 让前端切开块；只有确认上一段是
                                    # 思考时才带 scope=reasoning，其它情况不动正文。
                                    if c_txt and not r_txt and cur_mode == "reasoning":
                                        cur_mode = "content"
                                        main_loop.call_soon_threadsafe(
                                            q.put_nowait,
                                            {"type": "promote_thinking", "id": req_id, "scope": "content"},
                                        )
                                    elif r_txt and not c_txt and cur_mode == "content":
                                        cur_mode = "reasoning"
                                    main_loop.call_soon_threadsafe(
                                        q.put_nowait,
                                        {"type": "delta", "id": req_id, "content": c_txt, "reasoning": r_txt},
                                    )
                                elif tcs:
                                    main_loop.call_soon_threadsafe(
                                        q.put_nowait,
                                        {"type": "gen_tick", "id": req_id},
                                    )
                                for tc in tcs:
                                    idx = int(tc.get("index", 0))
                                    is_new_tc = idx not in tool_calls_acc
                                    entry = tool_calls_acc.setdefault(
                                        idx,
                                        {"id": tc.get("id") or f"call_{_round}_{idx}", "type": "function", "function": {"name": "", "arguments": ""}},
                                    )
                                    if tc.get("id"):
                                        entry["id"] = tc["id"]
                                    fn = tc.get("function") or {}
                                    if fn.get("name"):
                                        entry["function"]["name"] += fn["name"]
                                    if fn.get("arguments"):
                                        entry["function"]["arguments"] += fn["arguments"]
                                    now_m = time.monotonic()
                                    if is_new_tc or fn.get("name") or (now_m - last_tc_emit.get(idx, 0.0) >= 0.08):
                                        last_tc_emit[idx] = now_m
                                        main_loop.call_soon_threadsafe(
                                            q.put_nowait,
                                            {
                                                "type": "tool_delta",
                                                "id": req_id,
                                                "tool_call_id": entry["id"],
                                                "name": entry["function"]["name"],
                                                "args": entry["function"]["arguments"],
                                            },
                                        )

                    if round_timings:
                        acc_timings["prompt_n"] += int(round_timings.get("prompt_n", 0) or 0)
                        acc_timings["prompt_ms"] += float(round_timings.get("prompt_ms", 0) or 0)
                        acc_timings["predicted_n"] += int(round_timings.get("predicted_n", 0) or 0)
                        acc_timings["predicted_ms"] += float(round_timings.get("predicted_ms", 0) or 0)
                        acc_timings["cache_n"] += int(round_timings.get("cache_n", 0) or 0)
                        last_ctx_tokens = (
                            int(round_timings.get("prompt_n", 0) or 0)
                            + int(round_timings.get("cache_n", 0) or 0)
                            + int(round_timings.get("predicted_n", 0) or 0)
                        )
                    if finish_reason == "tool_calls" and tool_calls_acc and self.ctrl.active_chats.get(req_id, False):
                        ordered_calls = [tool_calls_acc[k] for k in sorted(tool_calls_acc)]
                        for tc_f in ordered_calls:
                            main_loop.call_soon_threadsafe(
                                q.put_nowait,
                                {
                                    "type": "tool_delta",
                                    "id": req_id,
                                    "tool_call_id": tc_f["id"],
                                    "name": tc_f["function"]["name"],
                                    "args": tc_f["function"]["arguments"],
                                },
                            )
                        messages.append({"role": "assistant", "content": "".join(assistant_text) or None, "tool_calls": ordered_calls})
                        for tc in ordered_calls:
                            fn_name = tc["function"]["name"]
                            raw_args = tc["function"]["arguments"] or ""
                            t0_ms = int(time.time() * 1000)
                            # 参数 JSON 解析失败（典型：max_tokens 截断导致参数不完整）时，
                            # 绝不能用空参数去执行工具，否则要么乱改文件，要么前端卡在
                            # streaming_args 直到超时。直接发一个失败的 tool_end 收尾。
                            if not raw_args or not raw_args.strip():
                                main_loop.call_soon_threadsafe(
                                    q.put_nowait,
                                    {"type": "tool_start", "id": req_id, "tool_call_id": tc["id"],
                                     "name": fn_name, "args": raw_args, "started_at": t0_ms},
                                )
                                main_loop.call_soon_threadsafe(
                                    q.put_nowait,
                                    {"type": "tool_end", "id": req_id, "tool_call_id": tc["id"],
                                     "result": f"工具 {fn_name} 参数为空（模型输出被截断），未执行",
                                     "error": True, "ended_at": int(time.time() * 1000)},
                                )
                                continue
                            try:
                                parsed_args = json.loads(raw_args)
                            except Exception as exc:
                                main_loop.call_soon_threadsafe(
                                    q.put_nowait,
                                    {"type": "tool_start", "id": req_id, "tool_call_id": tc["id"],
                                     "name": fn_name, "args": raw_args, "started_at": t0_ms},
                                )
                                main_loop.call_soon_threadsafe(
                                    q.put_nowait,
                                    {"type": "tool_end", "id": req_id, "tool_call_id": tc["id"],
                                     "result": f"工具 {fn_name} 参数不是合法 JSON（模型输出被截断）：{exc}。原始参数：{raw_args[:200]}",
                                     "error": True, "ended_at": int(time.time() * 1000)},
                                )
                                continue
                            main_loop.call_soon_threadsafe(
                                q.put_nowait,
                                {"type": "status", "id": req_id, "text": f"正在调用 {fn_name}…"},
                            )
                            main_loop.call_soon_threadsafe(
                                q.put_nowait,
                                {"type": "tool_start", "id": req_id, "tool_call_id": tc["id"], "name": fn_name, "args": raw_args, "started_at": t0_ms},
                            )
                            is_err = False
                            try:
                                if fn_name in AGENT_TOOL_NAMES:
                                    if not workspace:
                                        is_err = True
                                        tool_text = "未选择工作区目录，无法执行本地操作"
                                    elif perm_mode == "readonly" and fn_name in ("write_file", "edit_file", "run_command"):
                                        is_err = True
                                        tool_text = "当前处于只读权限模式，禁止写入文件或执行命令"
                                    else:
                                        allow_outside = perm_mode == "full"
                                        needs_confirm = False
                                        if perm_mode == "confirm":
                                            if fn_name in ("write_file", "edit_file", "run_command"):
                                                needs_confirm = True
                                            elif fn_name in ("list_dir", "read_file"):
                                                try:
                                                    resolve_ws_path(workspace, str(parsed_args.get("path") or "."), False, extra_workspaces)
                                                except PermissionError:
                                                    needs_confirm = True
                                        allowed = True
                                        if needs_confirm:
                                            confirm_id = secrets.token_hex(8)
                                            ev = threading.Event()
                                            box = {"allow": False}
                                            self.pending_confirms[confirm_id] = (ev, box)
                                            main_loop.call_soon_threadsafe(
                                                q.put_nowait,
                                                {"type": "status", "id": req_id, "text": "等待用户确认操作权限…"},
                                            )
                                            main_loop.call_soon_threadsafe(
                                                q.put_nowait,
                                                {
                                                    "type": "tool_confirm_req",
                                                    "id": req_id,
                                                    "confirm_id": confirm_id,
                                                    "tool": fn_name,
                                                    "args": parsed_args,
                                                },
                                            )
                                            waited = 0.0
                                            while not ev.is_set() and waited < 300.0 and self.ctrl.active_chats.get(req_id, False):
                                                ev.wait(0.4)
                                                waited += 0.4
                                            self.pending_confirms.pop(confirm_id, None)
                                            allowed = bool(box.get("allow")) and self.ctrl.active_chats.get(req_id, False)
                                        if not allowed:
                                            is_err = True
                                            tool_text = "用户拒绝了该操作（或请求已取消/超时）"
                                        else:
                                            main_loop.call_soon_threadsafe(
                                                q.put_nowait,
                                                {"type": "status", "id": req_id, "text": f"正在调用 {fn_name}…"},
                                            )
                                            # 长时间工具（大目录遍历、慢命令）执行期间
                                            # 必须持续冒泡，否则服务端 600s 静默后会判超时。
                                            tool_text, is_err = self._run_tool_with_heartbeat(
                                                fn_name, parsed_args, workspace, allow_outside,
                                                extra_workspaces, main_loop, q, req_id,
                                            )
                                else:
                                    # MCP 工具（web_search / web_fetch）：HTTP 200 也可能是
                                    # 带 error 的失败体，必须按内容判成败，不能一律当成功。
                                    tool_res = http_json("POST", f"{LOCAL_LLAMA}/tools", {"tool": fn_name, "params": parsed_args}, timeout=30.0)
                                    if not isinstance(tool_res, dict):
                                        raise RuntimeError(f"工具返回了非对象结果: {type(tool_res).__name__}")
                                    plain = tool_res.get("plain_text_response")
                                    if plain:
                                        tool_text = plain
                                    elif tool_res.get("error"):
                                        is_err = True
                                        tool_text = f"工具调用失败: {tool_res.get('error')}"
                                    else:
                                        body = tool_res.get("result", tool_res)
                                        tool_text = json.dumps(body, ensure_ascii=False) if not isinstance(body, str) else body
                                    # 有些后端把失败塞在文本里（"Web request failed: ..."）
                                    if (not is_err) and isinstance(tool_text, str) and (
                                        tool_text.startswith("Web request failed")
                                        or tool_text.startswith("Tool error")
                                        or tool_text.startswith("工具调用失败")
                                    ):
                                        is_err = True
                            except Exception as t_exc:
                                is_err = True
                                tool_text = f"Tool error: {t_exc}"
                            main_loop.call_soon_threadsafe(
                                q.put_nowait,
                                {"type": "tool_end", "id": req_id, "tool_call_id": tc["id"], "result": tool_text, "error": is_err, "ended_at": int(time.time() * 1000)},
                            )
                            # 工具结果进上下文前先限长：单条最多 4K 字符（约 1.4K tokens），
                            # 避免一次 list_dir / run_command 就把 32K 窗口吃掉大半。
                            # 完整结果仍通过 tool_end 发给 WebUI 展示，只是不整段回灌给模型。
                            TOOL_RESULT_MAX = 4000
                            ctx_tool_text = tool_text
                            if len(ctx_tool_text) > TOOL_RESULT_MAX:
                                ctx_tool_text = (
                                    ctx_tool_text[:TOOL_RESULT_MAX]
                                    + f"\n... [工具输出过长已截断：原始 {len(tool_text)} 字符，仅前 {TOOL_RESULT_MAX} 字符进入上下文]"
                                )
                            messages.append({"role": "tool", "tool_call_id": tc["id"], "content": ctx_tool_text})
                        if _round == 48:
                            messages.append({"role": "user", "content": "已达到连续工具调用上限，请停止调用工具，直接根据已有检索结果给出最终回答。"})
                        continue
                    if finish_reason == "length" and len_cont < 2 and self.ctrl.active_chats.get(req_id, False):
                        len_cont += 1
                        messages.append({"role": "assistant", "content": "".join(assistant_text)})
                        messages.append({"role": "user", "content": "请接着上面的内容继续输出，不要重复已输出的部分。"})
                        continue
                    break
                meta = {}
                if acc_timings["predicted_n"] > 0 or acc_timings["prompt_n"] > 0:
                    p_ms = acc_timings["predicted_ms"]
                    i_ms = acc_timings["prompt_ms"]
                    meta = {
                        "tps": round((acc_timings["predicted_n"] * 1000.0 / p_ms), 2) if p_ms > 0 else 0,
                        "predicted_n": acc_timings["predicted_n"],
                        "predicted_ms": round(p_ms, 1),
                        "prompt_n": acc_timings["prompt_n"],
                        "prompt_ms": round(i_ms, 1),
                        "prompt_tps": round((acc_timings["prompt_n"] * 1000.0 / i_ms), 2) if i_ms > 0 else 0,
                        "cache_n": acc_timings["cache_n"],
                        # 上下文占用 = 本轮实际输入 prompt_n。cache_n 是累计缓存命中，
                        # 多轮工具循环会累加到几十万，不属于上下文占用。
                        "ctx_used": acc_timings["prompt_n"],
                    }
                main_loop.call_soon_threadsafe(q.put_nowait, {"type": "done", "id": req_id, "meta": meta})
            except Exception as exc:
                main_loop.call_soon_threadsafe(q.put_nowait, {"type": "error", "id": req_id, "error": str(exc)})
            finally:
                main_loop.call_soon_threadsafe(q.put_nowait, None)

        job = {"id": req_id, "events": [], "done": False, "created_at": time.time(), "meta": {}}
        self.jobs[req_id] = job
        # 保留已完成任务 90 分钟：服务端断线重连窗口最长 40 分钟，
        # 保留期必须覆盖它，否则重连后 job_replay 只会拿到"记录已过期"。
        now_t = time.time()
        for k in [jk for jk, jv in self.jobs.items() if jv.get("done") and now_t - jv.get("created_at", 0) > 5400]:
            self.jobs.pop(k, None)

        fut = asyncio.to_thread(worker)
        task = asyncio.create_task(fut)
        try:
            while True:
                item = await q.get()
                if item is None:
                    break
                job["events"].append(item)
                if isinstance(item, dict) and item.get("type") == "done":
                    job["meta"] = item.get("meta") or {}
                try:
                    await self.send_json(item)
                except Exception:
                    # 断线期间发不出去是正常的：事件已存进 job["events"]，
                    # 重连后由 job_replay 按 offset 补齐。
                    pass
        finally:
            job["done"] = True
            self.ctrl.active_chats.pop(req_id, None)
            await task

    async def run_forever(self) -> None:
        # 断线重连主循环：任何异常都必须被吞掉并重试，绝不能让进程退出。
        # 之前进程会整体消失，是因为 pinger 是独立 task：DNS 抖动时它会抛
        # getaddrinfo failed，异常无人 await -> 变成"未处理 task 异常"，
        # 严重时直接把进程带走（日志里最后停在 Connected. 然后进程没了）。
        backoff = 1.0
        while True:
            ping_task = None
            try:
                print(f"[lc-bridge] Connecting to {BRIDGE_URL} ...", flush=True)
                await self.connect()
                print("[lc-bridge] Connected.", flush=True)
                backoff = 1.0

                async def pinger():
                    # 心跳失败只记录，绝不抛出去：它只是一个保活信号，
                    # 失败说明连接大概率已断，让主循环的 read_frame 去感知即可。
                    while True:
                        try:
                            await asyncio.sleep(20)
                            await self.send_frame(0x9, b"hb")
                        except asyncio.CancelledError:
                            raise
                        except Exception as exc:
                            print(f"[lc-bridge] ping failed: {exc}", flush=True)
                            return

                ping_task = asyncio.create_task(pinger())
                while True:
                    opcode, data = await self.read_frame()
                    if opcode == 0x8:
                        break
                    if opcode == 0x9:
                        await self.send_frame(0xA, data)
                        continue
                    if opcode == 0xA:
                        continue
                    if opcode in (0x1, 0x2):
                        try:
                            msg = json.loads(data.decode("utf-8"))
                        except Exception:
                            continue
                        if msg.get("type") == "chat_req":
                            asyncio.create_task(self.run_chat_async(msg))
                        else:
                            asyncio.create_task(self.handle_message(msg))
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                print(f"[lc-bridge] Disconnected: {exc}", flush=True)
            finally:
                if ping_task is not None:
                    ping_task.cancel()
                    try:
                        await ping_task
                    except (asyncio.CancelledError, Exception):
                        pass
                if self.writer:
                    try:
                        self.writer.close()
                    except Exception:
                        pass
                self.writer = None
                self.reader = None
            # 指数退避：DNS 抖动时不要 15 秒以上，否则用户以为服务挂了
            await asyncio.sleep(backoff)
            backoff = min(30.0, backoff * 1.6)


def _supervise() -> None:
    """最外层守护：run_forever 理论上不会返回，但网络栈的极端情况下可能
    抛未捕获异常。这里兜住并重启，保证桥接进程不会凭空消失——之前进程
    消失导致"任务跑到一半卡住、前端显示一半进度"就是这个原因。
    """
    while True:
        try:
            client = WsClient(BRIDGE_URL, read_secret())
            asyncio.run(client.run_forever())
            print("[lc-bridge] run_forever 返回了，3 秒后重启…", flush=True)
        except KeyboardInterrupt:
            print("[lc-bridge] 收到 Ctrl+C，退出。", flush=True)
            return
        except Exception as exc:
            print(f"[lc-bridge] 致命异常，5 秒后重启: {exc}", flush=True)
        try:
            time.sleep(3.0)
        except KeyboardInterrupt:
            return


if __name__ == "__main__":
    _supervise()

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Gemini Pilot Hub - 顶部吸附额度与多账号切换浮窗 (PyQt6)

核心能力：
1. 250ms 追踪 Gemini.exe 桌面端主窗口 DWM 可见边框（适配高 DPI），单层玻璃卡片精准吸附水平中心顶部；
2. 展开态展示当前账号的 5 小时与每周真实剩余额度（带状态色胶囊进度条与重置时间），已移除 Hub 门阀区；
3. 收起态极简仅显 5h / 7天 百分比与 3 枚精简按钮，彻底无遮挡；
4. 内置 Cockpit 风格多账号管理（支持添加账号、改名、移除、多号额度并行刷新与一键切换 Gemini.exe 桌面端账号）；
5. 桌面端切号采用同盘（%APPDATA%）原子目录互换（Gemini <-> Gemini-Pilot-Vault/<id>），毫秒级切换并完整保留各账号登录态。
"""

import argparse
import ctypes
import ctypes.wintypes as wintypes
import datetime
import enum
import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import win32con
import win32gui
import win32process
from PyQt6.QtCore import QPoint, QRect, Qt, QThread, QTimer, pyqtSignal
from PyQt6.QtGui import QAction, QColor, QCursor, QLinearGradient, QPainter, QPainterPath, QPen
from PyQt6.QtWidgets import (
    QApplication,
    QDialog,
    QFrame,
    QHBoxLayout,
    QInputDialog,
    QLabel,
    QMenu,
    QMessageBox,
    QProgressBar,
    QPushButton,
    QScrollArea,
    QSizePolicy,
    QVBoxLayout,
    QWidget,
)

SCHEME_HTTPS = "https"
GEMINI_USAGE_HOST = "gemini.google.com"
GEMINI_USAGE_PATH = "/usage"

WINDOW_TRACK_INTERVAL_MS = 250
USAGE_POLL_INTERVAL_MS = 180000
LOGIN_WATCH_INTERVAL_MS = 2000

DWMWA_EXTENDED_FRAME_BOUNDS = 9
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_TERMINATE = 0x0001
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


class DockMode(enum.Enum):
    """浮窗停靠与置顶模式枚举"""

    ATTACH_GEMINI = "attach_gemini"  # 跟随 Gemini 桌面端显示并吸附其水平中心顶部
    ALWAYS_ON_TOP = "always_on_top"  # 始终置顶显示


class UsageStatus(enum.Enum):
    """Gemini 真实额度同步状态枚举"""

    IDLE = "idle"
    OK = "ok"
    NEEDS_CALIBRATION = "needs_calibration"
    NEED_LOGIN = "need_login"
    ERROR = "error"


def build_gemini_usage_url() -> str:
    return f"{SCHEME_HTTPS}://{GEMINI_USAGE_HOST}{GEMINI_USAGE_PATH}"


def get_gemini_roaming_dir() -> Path:
    """返回 Gemini 桌面端（Electron）实际使用的 User Data 目录：%APPDATA%\\Gemini"""
    appdata = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    return Path(appdata) / "Gemini"


def get_desktop_vault_dir() -> Path:
    """返回同盘（%APPDATA%）多账号保险库目录，确保桌面端切号为毫秒级原子 rename"""
    appdata = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    return Path(appdata) / "Gemini-Pilot-Vault"


def find_gemini_executable() -> Optional[Path]:
    """查找本机 Gemini 桌面端启动入口"""
    local_app = Path(os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local"))
    root_dir = local_app / "Google" / "Gemini"
    direct_exe = root_dir / "Gemini.exe"
    if direct_exe.exists():
        return direct_exe
    if root_dir.exists():
        app_dirs = sorted([d for d in root_dir.iterdir() if d.is_dir() and d.name.startswith("app-")], reverse=True)
        for d in app_dirs:
            cand = d / "Gemini.exe"
            if cand.exists():
                return cand
    return None


def find_edge_executable() -> Optional[str]:
    """查找本机 Microsoft Edge 路径"""
    for p in (
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Microsoft\Edge\Application\msedge.exe"),
    ):
        if p and os.path.exists(p):
            return p
    return None


def get_process_exe_name(pid: int) -> str:
    if pid <= 0:
        return ""
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return ""
    try:
        buf_len = wintypes.DWORD(512)
        buf = ctypes.create_unicode_buffer(512)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(buf_len)):
            return os.path.basename(buf.value).lower()
        return ""
    finally:
        kernel32.CloseHandle(handle)


def is_pid_running(pid: int) -> bool:
    if pid <= 0:
        return False
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return False
    try:
        code = wintypes.DWORD()
        if kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return code.value == 259  # STILL_ACTIVE
        return False
    finally:
        kernel32.CloseHandle(handle)


def terminate_old_hud_instance(pid_file: Path) -> None:
    """单实例保护：启动新浮窗时自动结束旧的 python/pythonw 浮窗进程"""
    if not pid_file.exists():
        return
    try:
        old_pid = int(pid_file.read_text(encoding="utf-8").strip())
    except Exception:
        return
    if old_pid == os.getpid() or not is_pid_running(old_pid):
        return
    if get_process_exe_name(old_pid) in ("python.exe", "pythonw.exe"):
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_TERMINATE, False, old_pid)
        if handle:
            try:
                kernel32.TerminateProcess(handle, 0)
                time.sleep(0.25)
            finally:
                kernel32.CloseHandle(handle)


def is_profile_edge_running(profile_dir: Path) -> bool:
    """按指定 Profile 目录精准检查是否仍有独立 Edge 进程正在占用该目录"""
    try:
        marker = str(profile_dir.resolve()).lower()
        ps = (
            "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" "
            "| Select-Object -ExpandProperty CommandLine"
        )
        res = subprocess.run(
            ["powershell.exe", "-NoProfile", "-Command", ps],
            capture_output=True,
            text=True,
            timeout=5,
            creationflags=CREATE_NO_WINDOW,
        )
        return any(marker in line.lower() for line in (res.stdout or "").splitlines())
    except Exception:
        return False


def is_gemini_desktop_running() -> bool:
    try:
        res = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq Gemini.exe", "/NH"],
            capture_output=True,
            text=True,
            timeout=5,
            creationflags=CREATE_NO_WINDOW,
        )
        return "gemini.exe" in (res.stdout or "").lower()
    except Exception:
        return False


def get_window_physical_rect(hwnd: int) -> Optional[Tuple[int, int, int, int]]:
    rect = wintypes.RECT()
    try:
        hr = ctypes.windll.dwmapi.DwmGetWindowAttribute(
            wintypes.HWND(hwnd),
            wintypes.DWORD(DWMWA_EXTENDED_FRAME_BOUNDS),
            ctypes.byref(rect),
            ctypes.sizeof(rect),
        )
        if hr == 0 and rect.right > rect.left and rect.bottom > rect.top:
            return (rect.left, rect.top, rect.right, rect.bottom)
    except Exception:
        pass
    try:
        l, t, r, b = win32gui.GetWindowRect(hwnd)
        if r > l and b > t:
            return (l, t, r, b)
    except Exception:
        pass
    return None


def get_window_dpi_scale(hwnd: int) -> float:
    try:
        dpi = ctypes.windll.user32.GetDpiForWindow(wintypes.HWND(hwnd))
        if dpi and dpi >= 96:
            return float(dpi) / 96.0
    except Exception:
        pass
    return 1.0


def find_gemini_window() -> Optional[Dict[str, Any]]:
    candidates: List[Dict[str, Any]] = []
    fg_hwnd = win32gui.GetForegroundWindow()

    def enum_cb(hwnd: int, _extra: Any) -> bool:
        if not win32gui.IsWindowVisible(hwnd) or win32gui.GetWindow(hwnd, win32con.GW_OWNER) != 0:
            return True
        try:
            _, pid = win32process.GetWindowThreadProcessId(hwnd)
        except Exception:
            return True
        if get_process_exe_name(pid) != "gemini.exe":
            return True
        minimized = bool(win32gui.IsIconic(hwnd))
        rect = get_window_physical_rect(hwnd)
        if not minimized and rect:
            w, h = rect[2] - rect[0], rect[3] - rect[1]
            if w < 260 or h < 180:
                return True
        else:
            w, h = 0, 0
        candidates.append(
            {
                "hwnd": hwnd,
                "minimized": minimized,
                "rect": rect,
                "area": w * h,
                "dpi_scale": get_window_dpi_scale(hwnd),
                "is_foreground": hwnd == fg_hwnd,
            }
        )
        return True

    try:
        win32gui.EnumWindows(enum_cb, None)
    except Exception:
        return None
    if not candidates:
        return None
    candidates.sort(key=lambda item: (item["is_foreground"], not item["minimized"], item["area"]), reverse=True)
    return candidates[0]


# ---- Gemini 用量页解析器（自动剥离侧边栏历史对话与邮箱） ----

def extract_usage_main_lines(raw_text: str) -> List[str]:
    email_re = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
    all_lines = [email_re.sub("[email]", re.sub(r"\s+", " ", ln).strip()) for ln in (raw_text or "").splitlines() if ln.strip()]

    start_idx = -1
    for idx, ln in enumerate(all_lines):
        if re.fullmatch(r"(用量限额|用量限制|Usage limits?)", ln, re.I):
            start_idx = idx
            break
    if start_idx < 0:
        for idx, ln in enumerate(all_lines):
            if re.fullmatch(r"(当前用量|Current usage|5\s*小时.*)", ln, re.I):
                start_idx = idx
                break
    if start_idx < 0:
        return all_lines[-25:]

    main_lines: List[str] = []
    stop_re = re.compile(r"^(使用\s*AI\s*Ultra|Get\s+AI\s+Ultra|用量设置|Usage\s+settings|升级|Upgrade)$", re.I)
    for ln in all_lines[start_idx : start_idx + 35]:
        if stop_re.search(ln):
            break
        main_lines.append(ln)
    return main_lines


def parse_usage_block(block_lines: List[str], default_label: str) -> Optional[Dict[str, Any]]:
    joined = " | ".join(block_lines)
    used_pct: Optional[int] = None
    remaining_pct: Optional[int] = None

    m_used = re.search(r"(?:已使用|已用)\s*(\d{1,3})\s*%|(\d{1,3})\s*%\s*(?:used|spent)", joined, re.I)
    m_rem = re.search(r"(?:剩余|可用)\s*(\d{1,3})\s*%|(\d{1,3})\s*%\s*(?:remaining|left|available)", joined, re.I)
    if m_used:
        used_pct = max(0, min(100, int(m_used.group(1) or m_used.group(2))))
        remaining_pct = 100 - used_pct
    elif m_rem:
        remaining_pct = max(0, min(100, int(m_rem.group(1) or m_rem.group(2))))
        used_pct = 100 - remaining_pct
    else:
        m_any = re.search(r"(\d{1,3})\s*%", joined)
        if m_any:
            used_pct = max(0, min(100, int(m_any.group(1))))
            remaining_pct = 100 - used_pct
    if remaining_pct is None:
        return None

    reset_time = ""
    for ln in block_lines:
        m_rst = re.search(r"(?:重置时间|重置于|刷新时间|Resets?\s*(?:at|on|in)?)\s*[:：]?\s*(.+)$", ln, re.I)
        if m_rst:
            reset_time = m_rst.group(1).strip()
            break

    sub_parts = [f"已用 {used_pct}%"]
    if reset_time:
        sub_parts.append(f"重置 {reset_time}")
    return {
        "label": default_label,
        "remainingPct": remaining_pct,
        "usedPct": used_pct,
        "valueText": f"{remaining_pct}%",
        "resetTime": reset_time,
        "subText": " · ".join(sub_parts),
    }


def parse_gemini_usage_data(raw_text: str, final_url: str, css_widths: Optional[List[int]] = None) -> Dict[str, Any]:
    lower_url = (final_url or "").lower()
    if "accounts.google.com" in lower_url or "signin" in lower_url:
        return {"status": UsageStatus.NEED_LOGIN.value, "message": "尚未登录 Google 账号，请点「登录查额」", "plan": "", "items": [], "sanitizedLines": []}

    main_lines = extract_usage_main_lines(raw_text)
    full_main = "\n".join(main_lines)
    if not re.search(r"(用量限额|当前用量|每周限额|已使用|Usage\s+limits?|Current\s+usage|Weekly\s+limit|%)", full_main, re.I):
        if re.search(r"(Sign in|登录|登入)", raw_text or "", re.I):
            return {"status": UsageStatus.NEED_LOGIN.value, "message": "未检测到登录态，请先登录此账号", "plan": "", "items": [], "sanitizedLines": main_lines[:15]}

    plan_label = ""
    for ln in main_lines[:6]:
        if re.fullmatch(r"(PRO|ULTRA|AI Pro|AI Ultra|FREE)", ln, re.I):
            plan_label = ln.upper()
            break

    cur_idx = -1
    wk_idx = -1
    cur_re = re.compile(r"^(当前用量|Current\s+usage|5\s*小时.*|5[\s-]*hour.*)$", re.I)
    wk_re = re.compile(r"^(每周限额|每周用量|Weekly\s+limit|Weekly\s+usage|7\s*天.*)$", re.I)
    for idx, ln in enumerate(main_lines):
        if cur_idx < 0 and cur_re.search(ln):
            cur_idx = idx
        elif wk_idx < 0 and wk_re.search(ln):
            wk_idx = idx

    items: List[Dict[str, Any]] = []
    if cur_idx >= 0:
        parsed_cur = parse_usage_block(main_lines[cur_idx : (wk_idx if wk_idx > cur_idx else len(main_lines))], "当前用量 (5h)")
        if parsed_cur:
            items.append(parsed_cur)
    if wk_idx >= 0:
        parsed_wk = parse_usage_block(main_lines[wk_idx : (cur_idx if cur_idx > wk_idx else len(main_lines))], "每周限额 (7天)")
        if parsed_wk:
            items.append(parsed_wk)

    if not items and css_widths:
        for idx, used in enumerate(css_widths[:2]):
            rem = max(0, min(100, 100 - int(used)))
            items.append({
                "label": "当前用量 (5h)" if idx == 0 else "每周限额 (7天)",
                "remainingPct": rem,
                "usedPct": int(used),
                "valueText": f"{rem}%",
                "resetTime": "",
                "subText": f"已用 {int(used)}%",
            })

    if items:
        return {"status": UsageStatus.OK.value, "message": "已同步真实用量", "plan": plan_label, "items": items, "sanitizedLines": main_lines}
    return {"status": UsageStatus.NEEDS_CALIBRATION.value, "message": "已登录但暂未识别到额度比例", "plan": plan_label, "items": [], "sanitizedLines": main_lines}


def fetch_usage_for_profile(profile_dir: Path) -> Dict[str, Any]:
    """使用 Playwright 复用指定账号的独立 Edge Profile 静默抓取 gemini.google.com/usage"""
    now_str = datetime.datetime.now().strftime("%H:%M:%S")
    if not (profile_dir / "Default").exists():
        return {"status": UsageStatus.NEED_LOGIN.value, "message": "此账号尚未登录查额浏览器，请点「登录查额」", "plan": "", "items": [], "updatedAt": now_str}
    if is_profile_edge_running(profile_dir):
        return {"status": UsageStatus.ERROR.value, "message": "该账号的登录 Edge 尚未关闭，关闭后自动同步", "plan": "", "items": [], "updatedAt": now_str}

    try:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as p:
            ctx = p.chromium.launch_persistent_context(
                user_data_dir=str(profile_dir),
                channel="msedge",
                headless=True,
                viewport={"width": 1280, "height": 900},
                locale="zh-CN",
                args=["--disable-blink-features=AutomationControlled", "--no-first-run", "--no-default-browser-check"],
            )
            try:
                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                page.goto(build_gemini_usage_url(), wait_until="domcontentloaded", timeout=30000)
                try:
                    page.wait_for_function(
                        "() => /当前用量|每周限额|已使用|Usage limits|Current usage|Sign in/i.test((document.body && document.body.innerText) || '')",
                        timeout=14000,
                    )
                except Exception:
                    pass
                page.wait_for_timeout(1400)
                final_url = page.url
                raw_text = page.evaluate("() => (document.body && document.body.innerText) ? document.body.innerText : ''")
                css_widths = page.evaluate(
                    """() => {
                        const out = [];
                        for (const el of document.querySelectorAll('[style*="--x-width"]')) {
                            const m = (el.getAttribute('style') || '').match(/--x-width\\s*:\\s*(\\d+(?:\\.\\d+)?)%/);
                            if (m) out.push(Math.round(Number(m[1])));
                        }
                        return out;
                    }"""
                )
            finally:
                ctx.close()

        parsed = parse_gemini_usage_data(raw_text, final_url, css_widths or [])
        parsed["updatedAt"] = datetime.datetime.now().strftime("%H:%M:%S")
        return parsed
    except Exception as exc:
        err_line = str(exc).splitlines()[0][:100]
        friendly = "该账号的登录 Edge 尚未关闭，关闭后点刷新" if ("ProcessSingleton" in str(exc) or "already in use" in str(exc).lower()) else f"抓取失败: {err_line}"
        return {"status": UsageStatus.ERROR.value, "message": friendly, "plan": "", "items": [], "updatedAt": datetime.datetime.now().strftime("%H:%M:%S")}


# ---- 多账号存储与桌面端保险库映射 ----

class AccountStore:
    """
    管理多账号列表、独立查额 Profile 与桌面端保险库映射。
    - 首个账号 default 平滑继承已有 core/usage-profile 与 core/usage-cache.json，无需重登；
    - 桌面端真实归属记录在 %APPDATA%\\Gemini-Pilot-Vault\\_active_id.txt，确保切换绝不错位。
    """

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.accounts_file = data_dir / "hud-accounts.json"
        self.legacy_cache_file = data_dir / "usage-cache.json"
        self.vault_dir = get_desktop_vault_dir()
        self.vault_active_file = self.vault_dir / "_active_id.txt"
        self.active_hud_id: str = "default"
        self.accounts: List[Dict[str, Any]] = []
        self._load_or_migrate()

    def _load_or_migrate(self) -> None:
        if self.accounts_file.exists():
            try:
                raw = json.loads(self.accounts_file.read_text(encoding="utf-8"))
                if isinstance(raw, dict) and isinstance(raw.get("accounts"), list) and raw["accounts"]:
                    self.accounts = raw["accounts"]
                    self.active_hud_id = str(raw.get("activeId") or self.accounts[0]["id"])
                    if not self.get_account(self.active_hud_id):
                        self.active_hud_id = self.accounts[0]["id"]
                    return
            except Exception:
                pass

        legacy_usage: Dict[str, Any] = {}
        legacy_plan = ""
        if self.legacy_cache_file.exists():
            try:
                cached = json.loads(self.legacy_cache_file.read_text(encoding="utf-8"))
                if isinstance(cached, dict):
                    legacy_usage = cached
                    legacy_plan = str(cached.get("plan") or "")
            except Exception:
                pass

        self.accounts = [
            {
                "id": "default",
                "name": "主账号",
                "plan": legacy_plan,
                "edgeProfileRel": "usage-profile",
                "usage": legacy_usage,
                "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
            }
        ]
        self.active_hud_id = "default"
        self.save()

    def save(self) -> None:
        tmp = self.accounts_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps({"activeId": self.active_hud_id, "accounts": self.accounts}, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.accounts_file)

    def get_account(self, acc_id: str) -> Optional[Dict[str, Any]]:
        for acc in self.accounts:
            if acc.get("id") == acc_id:
                return acc
        return None

    def get_active_hud_account(self) -> Dict[str, Any]:
        acc = self.get_account(self.active_hud_id)
        if acc:
            return acc
        self.active_hud_id = self.accounts[0]["id"]
        return self.accounts[0]

    def get_active_desktop_id(self) -> str:
        if self.vault_active_file.exists():
            try:
                val = self.vault_active_file.read_text(encoding="utf-8").strip()
                if val:
                    return val
            except Exception:
                pass
        return "default"

    def set_active_desktop_id(self, acc_id: str) -> None:
        self.vault_dir.mkdir(parents=True, exist_ok=True)
        self.vault_active_file.write_text(acc_id, encoding="utf-8")

    def get_edge_profile_dir(self, acc: Dict[str, Any]) -> Path:
        rel = str(acc.get("edgeProfileRel") or f"usage-profiles/{acc['id']}")
        return (self.data_dir / rel).resolve()

    def get_desktop_slot_dir(self, acc_id: str) -> Path:
        return self.vault_dir / acc_id

    def add_account(self, name: str) -> Dict[str, Any]:
        clean_name = name.strip() or f"账号 {len(self.accounts) + 1}"
        acc_id = f"acc_{int(time.time())}_{uuid.uuid4().hex[:4]}"
        acc = {
            "id": acc_id,
            "name": clean_name,
            "plan": "",
            "edgeProfileRel": f"usage-profiles/{acc_id}",
            "usage": {},
            "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
        }
        self.accounts.append(acc)
        self.save()
        return acc

    def rename_account(self, acc_id: str, new_name: str) -> bool:
        acc = self.get_account(acc_id)
        if not acc or not new_name.strip():
            return False
        acc["name"] = new_name.strip()
        self.save()
        return True

    def set_active_hud_id(self, acc_id: str) -> bool:
        if not self.get_account(acc_id):
            return False
        self.active_hud_id = acc_id
        self.save()
        return True

    def update_usage(self, acc_id: str, usage_data: Dict[str, Any]) -> None:
        acc = self.get_account(acc_id)
        if not acc:
            return
        acc["usage"] = usage_data
        if usage_data.get("plan"):
            acc["plan"] = str(usage_data["plan"])
        self.save()
        if acc_id == self.active_hud_id:
            try:
                self.legacy_cache_file.write_text(json.dumps(usage_data, ensure_ascii=False, indent=2), encoding="utf-8")
            except Exception:
                pass

    def remove_account(self, acc_id: str) -> Tuple[bool, str]:
        if len(self.accounts) <= 1:
            return False, "至少需要保留 1 个账号"
        if acc_id == self.get_active_desktop_id():
            return False, "该账号当前正在 Gemini 桌面端使用，请先切换桌面端到其他账号后再移除"
        acc = self.get_account(acc_id)
        if not acc:
            return False, "账号不存在"

        edge_dir = self.get_edge_profile_dir(acc)
        if edge_dir.exists() and is_profile_edge_running(edge_dir):
            return False, "该账号的登录 Edge 窗口仍在运行，请先关闭后再移除"

        self.accounts = [a for a in self.accounts if a.get("id") != acc_id]
        if self.active_hud_id == acc_id:
            self.active_hud_id = self.get_active_desktop_id()
            if not self.get_account(self.active_hud_id):
                self.active_hud_id = self.accounts[0]["id"]
        self.save()

        for target_dir in (edge_dir, self.get_desktop_slot_dir(acc_id)):
            try:
                if target_dir.exists():
                    shutil.rmtree(target_dir, ignore_errors=True)
            except Exception:
                pass
        return True, f"已移除账号「{acc.get('name')}」"


# ---- 后台线程：单号抓取 / 全部刷新 / 桌面端原子切号 ----

class UsageFetchWorker(QThread):
    fetched = pyqtSignal(str, dict)

    def __init__(self, acc_id: str, profile_dir: Path) -> None:
        super().__init__()
        self.acc_id = acc_id
        self.profile_dir = profile_dir

    def run(self) -> None:
        self.fetched.emit(self.acc_id, fetch_usage_for_profile(self.profile_dir))


class BatchUsageFetchWorker(QThread):
    account_fetched = pyqtSignal(str, dict)
    all_done = pyqtSignal(int)

    def __init__(self, jobs: List[Tuple[str, Path]]) -> None:
        super().__init__()
        self.jobs = jobs

    def run(self) -> None:
        for idx, (acc_id, prof_dir) in enumerate(self.jobs, 1):
            self.account_fetched.emit(acc_id, fetch_usage_for_profile(prof_dir))
        self.all_done.emit(len(self.jobs))


class DesktopSwitchWorker(QThread):
    """安全切换 Gemini.exe 桌面端账号（优雅关闭 -> 同盘原子目录互换 -> 自动重启）"""

    progress = pyqtSignal(str)
    finished_switch = pyqtSignal(bool, str, str)

    def __init__(self, store: AccountStore, target_id: str) -> None:
        super().__init__()
        self.store = store
        self.target_id = target_id

    def _safe_rename_with_retry(self, src: Path, dst: Path, retries: int = 10) -> None:
        last_err: Optional[Exception] = None
        for _ in range(retries):
            try:
                os.rename(src, dst)
                return
            except PermissionError as exc:
                last_err = exc
                time.sleep(0.5)
        if last_err:
            raise last_err

    def run(self) -> None:
        roaming_dir = get_gemini_roaming_dir()
        vault_dir = self.store.vault_dir
        vault_dir.mkdir(parents=True, exist_ok=True)

        current_id = self.store.get_active_desktop_id()
        target_acc = self.store.get_account(self.target_id)
        target_name = target_acc.get("name", self.target_id) if target_acc else self.target_id
        if current_id == self.target_id:
            self.finished_switch.emit(True, f"桌面端当前已是「{target_name}」", self.target_id)
            return

        try:
            if is_gemini_desktop_running():
                self.progress.emit("正在关闭 Gemini 桌面端...")
                subprocess.run(["taskkill", "/IM", "Gemini.exe"], capture_output=True, creationflags=CREATE_NO_WINDOW)
                for _ in range(8):
                    if not is_gemini_desktop_running():
                        break
                    time.sleep(0.5)
                if is_gemini_desktop_running():
                    subprocess.run(["taskkill", "/F", "/IM", "Gemini.exe", "/T"], capture_output=True, creationflags=CREATE_NO_WINDOW)
                    for _ in range(10):
                        if not is_gemini_desktop_running():
                            break
                        time.sleep(0.5)

            if is_gemini_desktop_running():
                self.finished_switch.emit(False, "未能关闭 Gemini.exe，请手动退出后再切换", self.target_id)
                return

            time.sleep(0.6)
            self.progress.emit("正在保存当前账号桌面会话...")
            cur_slot = vault_dir / current_id
            if roaming_dir.exists():
                if cur_slot.exists():
                    # 防覆盖：旧槽位先转时间戳备份，杜绝误删会话
                    self._safe_rename_with_retry(cur_slot, vault_dir / f"{current_id}.bak_{int(time.time())}")
                self._safe_rename_with_retry(roaming_dir, cur_slot)

            self.progress.emit(f"正在切入「{target_name}」会话...")
            target_slot = vault_dir / self.target_id
            is_first_login = False
            if target_slot.exists():
                self._safe_rename_with_retry(target_slot, roaming_dir)
            else:
                roaming_dir.mkdir(parents=True, exist_ok=True)
                is_first_login = True

            self.store.set_active_desktop_id(self.target_id)

            self.progress.emit("正在重新启动 Gemini 桌面端...")
            gemini_exe = find_gemini_executable()
            if gemini_exe:
                subprocess.Popen(
                    [str(gemini_exe)],
                    cwd=str(gemini_exe.parent),
                    creationflags=getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
                )

            tip = (
                f"已切换桌面端到「{target_name}」（首次请在重新打开的桌面端登录一次）"
                if is_first_login
                else f"已切换桌面端到「{target_name}」并重启"
            )
            self.finished_switch.emit(True, tip, self.target_id)
        except Exception as exc:
            self.finished_switch.emit(False, f"切换失败（原目录未损坏）：{exc}", self.target_id)


# ---- UI 组件 ----

class SparkIconWidget(QWidget):
    def __init__(self, parent: Optional[QWidget] = None) -> None:
        super().__init__(parent)
        self.setFixedSize(18, 18)

    def paintEvent(self, _event: Any) -> None:
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        bg = QPainterPath()
        bg.addRoundedRect(1.0, 1.0, 16.0, 16.0, 5.0, 5.0)
        painter.fillPath(bg, QColor(255, 255, 255, 238))
        painter.setPen(QPen(QColor(208, 224, 244, 220), 1.0))
        painter.drawPath(bg)

        grad = QLinearGradient(3.5, 3.5, 14.5, 14.5)
        grad.setColorAt(0.0, QColor("#2563eb"))
        grad.setColorAt(0.45, QColor("#06b6d4"))
        grad.setColorAt(0.8, QColor("#f59e0b"))
        grad.setColorAt(1.0, QColor("#ef4444"))

        cx, cy = 9.0, 9.0
        star = QPainterPath()
        star.moveTo(cx, 3.6)
        star.quadTo(cx + 0.9, cy - 0.9, 14.4, cy)
        star.quadTo(cx + 0.9, cy + 0.9, cx, 14.4)
        star.quadTo(cx - 0.9, cy + 0.9, 3.6, cy)
        star.quadTo(cx - 0.9, cy - 0.9, cx, 3.6)
        painter.fillPath(star, grad)


def pct_color_hex(pct: Optional[int]) -> str:
    if pct is None:
        return "#64748b"
    if pct >= 40:
        return "#15803d"
    if pct >= 15:
        return "#d97706"
    return "#dc2626"


def extract_account_pcts(acc: Dict[str, Any]) -> Tuple[Optional[int], Optional[int], str, str]:
    items = (acc.get("usage") or {}).get("items") or []
    p5 = items[0].get("remainingPct") if len(items) >= 1 else None
    r5 = str(items[0].get("resetTime") or "") if len(items) >= 1 else ""
    pw = items[1].get("remainingPct") if len(items) >= 2 else None
    rw = str(items[1].get("resetTime") or "") if len(items) >= 2 else ""
    return p5, pw, r5, rw


class AccountManagerDialog(QDialog):
    """Cockpit 风格轻量多账号管理窗口：添加 / 切换桌面 / 仅切浮窗 / 全部刷新 / 改名 / 移除"""

    def __init__(self, hud: "GeminiHudWidget") -> None:
        super().__init__(hud)
        self.hud = hud
        self.store = hud.store
        self._batch_worker: Optional[BatchUsageFetchWorker] = None
        self._switch_worker: Optional[DesktopSwitchWorker] = None

        self.setWindowTitle("Gemini 多账号管理")
        self.setWindowFlags(Qt.WindowType.Dialog | Qt.WindowType.WindowStaysOnTopHint)
        self.resize(456, 420)
        self._build_ui()
        self.reload_list()

    def _build_ui(self) -> None:
        self.setStyleSheet(
            """
            QDialog {
                background: qlineargradient(x1:0, y1:0, x2:1, y2:1, stop:0 #fcfaf5, stop:0.6 #f0f8ff, stop:1 #e0f0ff);
                font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif;
            }
            #dlgTitle { color: #0f172a; font-size: 14px; font-weight: 700; }
            #dlgSub { color: #64748b; font-size: 11px; }
            #accCard { background-color: rgba(255, 255, 255, 228); border: 1px solid rgba(186, 208, 232, 210); border-radius: 10px; }
            #accCardActive { background-color: rgba(240, 248, 255, 245); border: 1.5px solid #3b82f6; border-radius: 10px; }
            #accName { color: #0f172a; font-size: 13px; font-weight: 700; }
            #tagPlan { background: rgba(37, 99, 235, 25); color: #1d4ed8; border-radius: 6px; padding: 1px 6px; font-size: 10px; font-weight: 700; }
            #tagDesktop { background: rgba(22, 163, 74, 28); color: #15803d; border-radius: 6px; padding: 1px 6px; font-size: 10px; font-weight: 700; }
            #tagHud { background: rgba(245, 158, 11, 32); color: #b45309; border-radius: 6px; padding: 1px 6px; font-size: 10px; font-weight: 700; }
            #accQuota { color: #334155; font-size: 11.5px; }
            QPushButton { background-color: #ffffff; color: #1e293b; border: 1px solid #cbd5e1; border-radius: 7px; padding: 4px 9px; font-size: 11px; font-weight: 600; }
            QPushButton:hover { background-color: #eff6ff; border-color: #60a5fa; color: #1d4ed8; }
            QPushButton:disabled { color: #94a3b8; background-color: #f8fafc; border-color: #e2e8f0; }
            QPushButton#primaryBtn { background-color: #2563eb; color: #ffffff; border-color: #1d4ed8; }
            QPushButton#primaryBtn:hover { background-color: #1d4ed8; }
            QPushButton#dangerBtn { color: #dc2626; border-color: #fecaca; background-color: #fef2f2; }
            QPushButton#dangerBtn:hover { background-color: #fee2e2; border-color: #f87171; }
            QScrollArea { border: none; background: transparent; }
            """
        )

        root = QVBoxLayout(self)
        root.setContentsMargins(14, 12, 14, 12)
        root.setSpacing(8)

        top = QHBoxLayout()
        title_box = QVBoxLayout()
        title_box.setSpacing(1)
        t = QLabel("Gemini 多账号管理")
        t.setObjectName("dlgTitle")
        sub = QLabel("独立保存每个账号的查额登录态与桌面端会话，支持一键切号")
        sub.setObjectName("dlgSub")
        title_box.addWidget(t)
        title_box.addWidget(sub)
        top.addLayout(title_box, 1)

        self.btn_add = QPushButton("+ 添加账号")
        self.btn_add.setObjectName("primaryBtn")
        self.btn_add.clicked.connect(self.on_add_account)

        self.btn_refresh_all = QPushButton("全部刷新")
        self.btn_refresh_all.clicked.connect(self.on_refresh_all)

        top.addWidget(self.btn_add)
        top.addWidget(self.btn_refresh_all)
        root.addLayout(top)

        self.lbl_status = QLabel("提示：首次切入新账号后，在重新打开的 Gemini 桌面端登录一次即可永久保存")
        self.lbl_status.setObjectName("dlgSub")
        self.lbl_status.setWordWrap(True)
        root.addWidget(self.lbl_status)

        self.scroll = QScrollArea()
        self.scroll.setWidgetResizable(True)
        self.list_container = QWidget()
        self.list_container.setStyleSheet("background: transparent;")
        self.list_layout = QVBoxLayout(self.list_container)
        self.list_layout.setContentsMargins(0, 2, 2, 2)
        self.list_layout.setSpacing(8)
        self.scroll.setWidget(self.list_container)
        root.addWidget(self.scroll, 1)

    def reload_list(self) -> None:
        while self.list_layout.count():
            w = self.list_layout.takeAt(0).widget()
            if w is not None:
                w.deleteLater()

        desktop_id = self.store.get_active_desktop_id()
        hud_id = self.store.active_hud_id
        for acc in self.store.accounts:
            self.list_layout.addWidget(self._build_account_card(acc, desktop_id, hud_id))
        self.list_layout.addStretch(1)

    def _build_account_card(self, acc: Dict[str, Any], desktop_id: str, hud_id: str) -> QFrame:
        acc_id = acc["id"]
        is_desktop = acc_id == desktop_id
        is_hud = acc_id == hud_id
        p5, pw, r5, rw = extract_account_pcts(acc)

        card = QFrame()
        card.setObjectName("accCardActive" if is_desktop else "accCard")
        lay = QVBoxLayout(card)
        lay.setContentsMargins(11, 9, 11, 9)
        lay.setSpacing(6)

        row1 = QHBoxLayout()
        row1.setSpacing(6)
        lbl_name = QLabel(str(acc.get("name") or acc_id))
        lbl_name.setObjectName("accName")
        row1.addWidget(lbl_name)
        if acc.get("plan"):
            tag_p = QLabel(str(acc["plan"]))
            tag_p.setObjectName("tagPlan")
            row1.addWidget(tag_p)
        if is_desktop:
            tag_d = QLabel("当前桌面")
            tag_d.setObjectName("tagDesktop")
            row1.addWidget(tag_d)
        if is_hud:
            tag_h = QLabel("浮窗展示")
            tag_h.setObjectName("tagHud")
            row1.addWidget(tag_h)
        row1.addStretch(1)
        updated = str((acc.get("usage") or {}).get("updatedAt") or "")
        if updated:
            lbl_ts = QLabel(f"更新 {updated}")
            lbl_ts.setObjectName("dlgSub")
            row1.addWidget(lbl_ts)
        lay.addLayout(row1)

        if p5 is not None or pw is not None:
            t5 = f"{p5}%" if p5 is not None else "--"
            tw = f"{pw}%" if pw is not None else "--"
            r5_s = f" (重置 {r5})" if r5 else ""
            rw_s = f" (重置 {rw})" if rw else ""
            q_html = (
                f"5h 剩余 <b style='color:{pct_color_hex(p5)};'>{t5}</b><span style='color:#64748b;'>{r5_s}</span>"
                f" &nbsp;|&nbsp; "
                f"7天 剩余 <b style='color:{pct_color_hex(pw)};'>{tw}</b><span style='color:#64748b;'>{rw_s}</span>"
            )
        else:
            msg = str((acc.get("usage") or {}).get("message") or "未登录查额（点下方「登录查额」完成首次登录）")
            q_html = f"<span style='color:#64748b;'>{msg}</span>"

        lbl_q = QLabel(q_html)
        lbl_q.setTextFormat(Qt.TextFormat.RichText)
        lbl_q.setObjectName("accQuota")
        lbl_q.setWordWrap(True)
        lay.addWidget(lbl_q)

        row3 = QHBoxLayout()
        row3.setSpacing(6)

        btn_switch_desk = QPushButton("已在桌面" if is_desktop else "切换桌面")
        if not is_desktop:
            btn_switch_desk.setObjectName("primaryBtn")
        btn_switch_desk.setEnabled(not is_desktop)
        btn_switch_desk.clicked.connect(lambda _=False, aid=acc_id: self.on_switch_desktop(aid))

        btn_view_hud = QPushButton("浮窗看此号")
        btn_view_hud.setEnabled(not is_hud)
        btn_view_hud.clicked.connect(lambda _=False, aid=acc_id: self.on_switch_hud_only(aid))

        btn_login = QPushButton("登录查额")
        btn_login.clicked.connect(lambda _=False, aid=acc_id: self.on_login_account(aid))

        btn_rename = QPushButton("改名")
        btn_rename.clicked.connect(lambda _=False, aid=acc_id: self.on_rename_account(aid))

        btn_remove = QPushButton("移除")
        btn_remove.setObjectName("dangerBtn")
        if is_desktop or len(self.store.accounts) <= 1:
            btn_remove.setEnabled(False)
            btn_remove.setToolTip("当前桌面端正在使用该账号，请先切到其他账号后再移除")
        btn_remove.clicked.connect(lambda _=False, aid=acc_id: self.on_remove_account(aid))

        for b in (btn_switch_desk, btn_view_hud, btn_login, btn_rename, btn_remove):
            row3.addWidget(b)
        row3.addStretch(1)
        lay.addLayout(row3)
        return card

    def on_add_account(self) -> None:
        name, ok = QInputDialog.getText(self, "添加 Gemini 账号", "请输入账号备注名（如：副号 Pro / 公司号）：")
        if not ok or not name.strip():
            return
        acc = self.store.add_account(name.strip())
        self.lbl_status.setText(f"已添加「{acc['name']}」。可点「登录查额」看额度，或点「切换桌面」登录到桌面端。")
        self.reload_list()
        self.hud.sync_ui_from_store()

    def on_rename_account(self, acc_id: str) -> None:
        acc = self.store.get_account(acc_id)
        if not acc:
            return
        name, ok = QInputDialog.getText(self, "重命名账号", "请输入新的账号备注名：", text=str(acc.get("name") or ""))
        if not ok or not name.strip():
            return
        self.store.rename_account(acc_id, name.strip())
        self.reload_list()
        self.hud.sync_ui_from_store()

    def on_switch_hud_only(self, acc_id: str) -> None:
        self.hud.switch_hud_account(acc_id, trigger_refresh=True)
        self.reload_list()

    def on_login_account(self, acc_id: str) -> None:
        self.hud.open_pure_edge_login(acc_id)
        acc = self.store.get_account(acc_id)
        self.lbl_status.setText(f"已打开「{acc.get('name', acc_id)}」专属 Edge，登录并关闭窗口后将自动同步额度。")

    def on_remove_account(self, acc_id: str) -> None:
        acc = self.store.get_account(acc_id)
        if not acc:
            return
        ans = QMessageBox.question(
            self,
            "确认移除账号",
            f"确定移除账号「{acc.get('name')}」吗？\n这会删除该账号保存在本机的独立查额登录态与桌面端会话备份（不影响云端数据）。",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
        )
        if ans != QMessageBox.StandardButton.Yes:
            return
        _ok, msg = self.store.remove_account(acc_id)
        self.lbl_status.setText(msg)
        self.reload_list()
        self.hud.sync_ui_from_store()

    def on_switch_desktop(self, acc_id: str) -> None:
        if self._switch_worker and self._switch_worker.isRunning():
            return
        acc = self.store.get_account(acc_id)
        if not acc:
            return
        ans = QMessageBox.question(
            self,
            "确认切换 Gemini 桌面端账号",
            f"即将关闭当前 Gemini 桌面端，保存现有会话，并切换到「{acc.get('name')}」后重新启动桌面端。\n\n请确认当前没有正在生成中的重要回复。是否继续？",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
        )
        if ans != QMessageBox.StandardButton.Yes:
            return
        self.setEnabled(False)
        self._switch_worker = DesktopSwitchWorker(self.store, acc_id)
        self._switch_worker.progress.connect(lambda m: self.lbl_status.setText(m))
        self._switch_worker.finished_switch.connect(self._on_desktop_switched)
        self._switch_worker.start()

    def _on_desktop_switched(self, ok: bool, msg: str, target_id: str) -> None:
        self.setEnabled(True)
        self.lbl_status.setText(msg)
        if ok:
            self.hud.switch_hud_account(target_id, trigger_refresh=True)
        self.reload_list()

    def on_refresh_all(self) -> None:
        if self._batch_worker and self._batch_worker.isRunning():
            return
        jobs = [(acc["id"], self.store.get_edge_profile_dir(acc)) for acc in self.store.accounts]
        self.btn_refresh_all.setEnabled(False)
        self.lbl_status.setText(f"正在依次刷新全部 {len(jobs)} 个账号的真实额度...")
        self._batch_worker = BatchUsageFetchWorker(jobs)
        self._batch_worker.account_fetched.connect(self._on_batch_item)
        self._batch_worker.all_done.connect(self._on_batch_done)
        self._batch_worker.start()

    def _on_batch_item(self, acc_id: str, data: Dict[str, Any]) -> None:
        self.store.update_usage(acc_id, data)
        if acc_id == self.store.active_hud_id:
            self.hud.sync_ui_from_store()
        self.reload_list()

    def _on_batch_done(self, count: int) -> None:
        self.btn_refresh_all.setEnabled(True)
        self.lbl_status.setText(f"全部 {count} 个账号刷新完成（{datetime.datetime.now().strftime('%H:%M:%S')}）")


class GeminiHudWidget(QWidget):
    """吸附在 Gemini 桌面端水平中心顶部的纯净额度与多账号浮窗"""

    def __init__(self, data_dir: Path) -> None:
        super().__init__()
        self.data_dir = data_dir
        self.settings_file = data_dir / "hud-settings.json"
        self.pid_file = data_dir / "hud-widget.pid"
        self.store = AccountStore(data_dir)

        self.dock_mode: DockMode = DockMode.ATTACH_GEMINI
        self.collapsed: bool = False
        self.offset_x: int = 0
        self.offset_y: int = 8
        self._dragging: bool = False
        self._drag_start_global: QPoint = QPoint()
        self._drag_start_offset: Tuple[int, int] = (0, 8)

        self._usage_worker: Optional[UsageFetchWorker] = None
        self._login_watch_acc_id: Optional[str] = None
        self._quick_switch_worker: Optional[DesktopSwitchWorker] = None
        self._mgr_dialog: Optional[AccountManagerDialog] = None

        self._load_settings()
        self._init_window_flags()
        self._build_ui()
        self.sync_ui_from_store(from_cache=True)
        self._init_timers()

        self._update_window_attachment()
        self.refresh_usage_status()

    def _init_window_flags(self) -> None:
        self.setWindowFlags(Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint | Qt.WindowType.Tool)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setAttribute(Qt.WidgetAttribute.WA_NoSystemBackground, True)
        self.setWindowTitle("Gemini Pilot Hub HUD")

    def _disable_win11_dwm_frame(self) -> None:
        try:
            hwnd = int(self.winId())
            if not hwnd:
                return
            dwmapi = ctypes.windll.dwmapi
            pref = wintypes.DWORD(1)
            dwmapi.DwmSetWindowAttribute(wintypes.HWND(hwnd), wintypes.DWORD(33), ctypes.byref(pref), ctypes.sizeof(pref))
            no_border = wintypes.DWORD(0xFFFFFFFE)
            dwmapi.DwmSetWindowAttribute(wintypes.HWND(hwnd), wintypes.DWORD(34), ctypes.byref(no_border), ctypes.sizeof(no_border))
        except Exception:
            pass

    def showEvent(self, event: Any) -> None:
        super().showEvent(event)
        self._disable_win11_dwm_frame()

    def _load_settings(self) -> None:
        if not self.settings_file.exists():
            return
        try:
            data = json.loads(self.settings_file.read_text(encoding="utf-8"))
            self.offset_x = int(data.get("offsetX", 0))
            self.offset_y = int(data.get("offsetY", 8))
            self.collapsed = bool(data.get("collapsed", False))
            self.dock_mode = DockMode.ALWAYS_ON_TOP if str(data.get("dockMode")) == DockMode.ALWAYS_ON_TOP.value else DockMode.ATTACH_GEMINI
        except Exception:
            pass

    def _save_settings(self) -> None:
        try:
            self.settings_file.write_text(
                json.dumps({"offsetX": self.offset_x, "offsetY": self.offset_y, "collapsed": self.collapsed, "dockMode": self.dock_mode.value}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        except Exception:
            pass

    def _make_icon_btn(self, text: str, tooltip: str, handler: Any) -> QPushButton:
        btn = QPushButton(text)
        btn.setFixedSize(24, 24)
        btn.setCursor(QCursor(Qt.CursorShape.PointingHandCursor))
        btn.setToolTip(tooltip)
        btn.setObjectName("iconBtn")
        btn.clicked.connect(handler)
        return btn

    def _make_usage_bar(self) -> QProgressBar:
        bar = QProgressBar()
        bar.setRange(0, 100)
        bar.setValue(0)
        bar.setTextVisible(False)
        bar.setFixedHeight(6)
        bar.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Fixed)
        bar.setObjectName("barMuted")
        return bar

    def _update_usage_bar(self, bar: QProgressBar, pct: Optional[int]) -> None:
        if pct is None:
            bar.setValue(0)
            self._repolish(bar, "barMuted")
            return
        clamped = max(0, min(100, int(pct)))
        bar.setValue(clamped)
        self._repolish(bar, "barOk" if clamped >= 40 else ("barWarn" if clamped >= 15 else "barDanger"))

    def _build_ui(self) -> None:
        outer = QVBoxLayout(self)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.setSpacing(0)

        self.card = QFrame()
        self.card.setObjectName("hudCard")

        self.card_layout = QVBoxLayout(self.card)
        self.card_layout.setContentsMargins(12, 8, 12, 10)
        self.card_layout.setSpacing(6)

        header = QHBoxLayout()
        header.setContentsMargins(0, 0, 0, 0)
        header.setSpacing(6)

        self.spark_icon = SparkIconWidget()
        header.addWidget(self.spark_icon)

        self.title_label = QLabel("主账号")
        self.title_label.setObjectName("titleLabel")
        header.addWidget(self.title_label)

        self.compact_summary_label = QLabel("")
        self.compact_summary_label.setObjectName("compactSummary")
        self.compact_summary_label.setTextFormat(Qt.TextFormat.RichText)
        self.compact_summary_label.setVisible(False)
        header.addWidget(self.compact_summary_label)

        header.addStretch(1)

        self.btn_collapse = self._make_icon_btn("⤡", "折叠/展开（双击空白处复位顶部正中）", self.toggle_collapse)
        self.btn_refresh = self._make_icon_btn("↻", "立即刷新当前账号真实额度", lambda: self.refresh_usage_status(force=True))
        self.btn_pin = self._make_icon_btn("📌", "切换：吸附 Gemini / 始终置顶", self.toggle_dock_mode)
        self.btn_close = self._make_icon_btn("×", "关闭浮窗（不影响后台 Hub）", self.close)
        for b in (self.btn_collapse, self.btn_refresh, self.btn_pin, self.btn_close):
            header.addWidget(b)
        self.card_layout.addLayout(header)

        # 展开主体：仅保留纯净额度与多账号操作，彻底移除 Hub 门阀区块
        self.body_widget = QWidget()
        body = QVBoxLayout(self.body_widget)
        body.setContentsMargins(0, 2, 0, 0)
        body.setSpacing(5)

        div1 = QFrame()
        div1.setFrameShape(QFrame.Shape.HLine)
        div1.setObjectName("divider")
        body.addWidget(div1)

        row_5h = QHBoxLayout()
        row_5h.setContentsMargins(0, 0, 0, 0)
        row_5h.setSpacing(8)
        self.lbl_5h_name = QLabel("当前用量 (5h)")
        self.lbl_5h_name.setObjectName("rowLabel")
        self.lbl_5h_name.setMinimumWidth(86)
        self.bar_5h = self._make_usage_bar()
        self.lbl_5h_val = QLabel("读取中")
        self.lbl_5h_val.setObjectName("rowValueMuted")
        self.lbl_5h_val.setMinimumWidth(38)
        self.lbl_5h_val.setAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
        row_5h.addWidget(self.lbl_5h_name)
        row_5h.addWidget(self.bar_5h, 1)
        row_5h.addWidget(self.lbl_5h_val)
        body.addLayout(row_5h)

        self.lbl_5h_sub = QLabel("")
        self.lbl_5h_sub.setObjectName("subHintLabel")
        self.lbl_5h_sub.setVisible(False)
        body.addWidget(self.lbl_5h_sub)

        row_wk = QHBoxLayout()
        row_wk.setContentsMargins(0, 2, 0, 0)
        row_wk.setSpacing(8)
        self.lbl_wk_name = QLabel("每周限额 (7天)")
        self.lbl_wk_name.setObjectName("rowLabel")
        self.lbl_wk_name.setMinimumWidth(86)
        self.bar_wk = self._make_usage_bar()
        self.lbl_wk_val = QLabel("读取中")
        self.lbl_wk_val.setObjectName("rowValueMuted")
        self.lbl_wk_val.setMinimumWidth(38)
        self.lbl_wk_val.setAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
        row_wk.addWidget(self.lbl_wk_name)
        row_wk.addWidget(self.bar_wk, 1)
        row_wk.addWidget(self.lbl_wk_val)
        body.addLayout(row_wk)

        self.lbl_wk_sub = QLabel("")
        self.lbl_wk_sub.setObjectName("subHintLabel")
        self.lbl_wk_sub.setVisible(False)
        body.addWidget(self.lbl_wk_sub)

        self.lbl_usage_hint = QLabel("正在同步 gemini.google.com/usage ...")
        self.lbl_usage_hint.setObjectName("hintLabel")
        self.lbl_usage_hint.setWordWrap(True)
        body.addWidget(self.lbl_usage_hint)

        actions = QHBoxLayout()
        actions.setContentsMargins(0, 3, 0, 0)
        actions.setSpacing(6)

        self.btn_accounts = QPushButton("账号管理")
        self.btn_accounts.setObjectName("actionBtnPrimary")
        self.btn_accounts.setCursor(QCursor(Qt.CursorShape.PointingHandCursor))
        self.btn_accounts.clicked.connect(self.open_account_manager)

        self.btn_quick_switch = QPushButton("切换账号 ▾")
        self.btn_quick_switch.setObjectName("actionBtn")
        self.btn_quick_switch.setCursor(QCursor(Qt.CursorShape.PointingHandCursor))
        self.btn_quick_switch.clicked.connect(self.show_quick_switch_menu)

        self.btn_login = QPushButton("登录/查页")
        self.btn_login.setObjectName("actionBtn")
        self.btn_login.setCursor(QCursor(Qt.CursorShape.PointingHandCursor))
        self.btn_login.clicked.connect(lambda: self.open_pure_edge_login(self.store.active_hud_id))

        for b in (self.btn_accounts, self.btn_quick_switch, self.btn_login):
            actions.addWidget(b)
        body.addLayout(actions)

        self.card_layout.addWidget(self.body_widget)
        outer.addWidget(self.card)

        self._apply_stylesheet()
        self._sync_pin_visual()
        self._apply_collapse_state()

    def _apply_stylesheet(self) -> None:
        self.setStyleSheet(
            """
            #hudCard {
                background: qlineargradient(x1:0, y1:0, x2:1, y2:1, stop:0 rgba(252,249,244,242), stop:0.55 rgba(240,248,255,242), stop:1 rgba(219,238,255,242));
                border: 1px solid rgba(182, 206, 232, 215);
                border-radius: 14px;
            }
            #titleLabel { color: #0f172a; font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif; font-size: 11px; font-weight: 700; }
            #compactSummary { color: #1e293b; font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif; font-size: 11px; font-weight: 700; padding-left: 2px; }
            #rowLabel { color: #334155; font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif; font-size: 12px; font-weight: 600; }
            #rowValueOk { color: #15803d; font-family: "Segoe UI", "Microsoft YaHei UI", sans-serif; font-size: 14px; font-weight: 700; }
            #rowValueWarn { color: #d97706; font-family: "Segoe UI", "Microsoft YaHei UI", sans-serif; font-size: 14px; font-weight: 700; }
            #rowValueDanger { color: #dc2626; font-family: "Segoe UI", "Microsoft YaHei UI", sans-serif; font-size: 14px; font-weight: 700; }
            #rowValueMuted { color: #64748b; font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif; font-size: 12px; font-weight: 600; }
            #subHintLabel { color: #475569; font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif; font-size: 10.5px; padding-left: 1px; }
            #hintLabel { color: #64748b; font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif; font-size: 11px; }
            #divider { background-color: rgba(148, 163, 184, 70); max-height: 1px; border: none; }
            #iconBtn { background-color: rgba(255, 255, 255, 210); color: #334155; border: 1px solid rgba(190, 208, 228, 190); border-radius: 12px; font-size: 12px; font-weight: 600; padding: 0px; }
            #iconBtn:hover { background-color: rgba(232, 242, 255, 245); border-color: #60a5fa; color: #1d4ed8; }
            #iconBtnActive { background-color: rgba(37, 99, 235, 32); color: #1d4ed8; border: 1px solid rgba(59, 130, 246, 180); border-radius: 12px; font-size: 12px; font-weight: 700; padding: 0px; }
            #actionBtn { background-color: rgba(255, 255, 255, 220); color: #1e293b; border: 1px solid rgba(186, 206, 228, 210); border-radius: 8px; font-family: "Microsoft YaHei UI", sans-serif; font-size: 11px; font-weight: 600; padding: 4px 8px; }
            #actionBtn:hover { background-color: rgba(235, 244, 255, 250); border-color: #60a5fa; }
            #actionBtnPrimary { background-color: #2563eb; color: #ffffff; border: 1px solid #1d4ed8; border-radius: 8px; font-family: "Microsoft YaHei UI", sans-serif; font-size: 11px; font-weight: 600; padding: 4px 9px; }
            #actionBtnPrimary:hover { background-color: #1d4ed8; }
            QProgressBar#barOk, QProgressBar#barWarn, QProgressBar#barDanger, QProgressBar#barMuted { background-color: rgba(148, 163, 184, 52); border: none; border-radius: 3px; }
            QProgressBar#barOk::chunk { background-color: #22c55e; border-radius: 3px; }
            QProgressBar#barWarn::chunk { background-color: #f59e0b; border-radius: 3px; }
            QProgressBar#barDanger::chunk { background-color: #ef4444; border-radius: 3px; }
            QProgressBar#barMuted::chunk { background-color: #94a3b8; border-radius: 3px; }
            """
        )

    def _repolish(self, widget: QWidget, obj_name: str) -> None:
        widget.setObjectName(obj_name)
        widget.style().unpolish(widget)
        widget.style().polish(widget)

    def _init_timers(self) -> None:
        self.track_timer = QTimer(self)
        self.track_timer.timeout.connect(self._update_window_attachment)
        self.track_timer.start(WINDOW_TRACK_INTERVAL_MS)

        self.usage_timer = QTimer(self)
        self.usage_timer.timeout.connect(self.refresh_usage_status)
        self.usage_timer.start(USAGE_POLL_INTERVAL_MS)

        self.login_watch_timer = QTimer(self)
        self.login_watch_timer.timeout.connect(self._check_login_edge_closed)
        self.login_watch_timer.start(LOGIN_WATCH_INTERVAL_MS)

    def _apply_collapse_state(self) -> None:
        self.spark_icon.setVisible(not self.collapsed)
        self.title_label.setVisible(not self.collapsed)
        self.btn_pin.setVisible(not self.collapsed)
        self.body_widget.setVisible(not self.collapsed)
        self.compact_summary_label.setVisible(self.collapsed)
        self.btn_collapse.setText("⤢" if self.collapsed else "⤡")
        if self.collapsed:
            self.card_layout.setContentsMargins(10, 5, 10, 5)
            self.setFixedWidth(248)
        else:
            self.card_layout.setContentsMargins(12, 8, 12, 10)
            self.setFixedWidth(304)
        self.adjustSize()
        self._update_compact_summary()
        self._update_window_attachment()

    def _sync_pin_visual(self) -> None:
        if self.dock_mode == DockMode.ALWAYS_ON_TOP:
            self._repolish(self.btn_pin, "iconBtnActive")
            self.btn_pin.setToolTip("当前：始终置顶（点击切回仅随 Gemini 显示）")
        else:
            self._repolish(self.btn_pin, "iconBtn")
            self.btn_pin.setToolTip("当前：吸附 Gemini 顶部（点击切换为始终置顶）")

    def _color_hex_for_label(self, label: QLabel) -> str:
        return {"rowValueOk": "#15803d", "rowValueWarn": "#d97706", "rowValueDanger": "#dc2626"}.get(label.objectName(), "#64748b")

    def _update_compact_summary(self) -> None:
        p5 = self.lbl_5h_val.text()
        pw = self.lbl_wk_val.text()
        c5 = self._color_hex_for_label(self.lbl_5h_val)
        cw = self._color_hex_for_label(self.lbl_wk_val)
        self.compact_summary_label.setText(
            f"<span style='color:#475569;font-weight:600;'>5h</span> "
            f"<span style='color:{c5};font-weight:700;'>{p5}</span>"
            f"<span style='color:#94a3b8;'> · </span>"
            f"<span style='color:#475569;font-weight:600;'>7天</span> "
            f"<span style='color:{cw};font-weight:700;'>{pw}</span>"
        )

    def _value_style_for_pct(self, pct: Optional[int]) -> str:
        if pct is None:
            return "rowValueMuted"
        return "rowValueOk" if pct >= 40 else ("rowValueWarn" if pct >= 15 else "rowValueDanger")

    def _update_window_attachment(self) -> None:
        if self._dragging:
            return
        win = find_gemini_window()
        screen = QApplication.primaryScreen()
        avail = screen.availableGeometry() if screen else QRect(0, 0, 1920, 1040)

        if win and not win["minimized"] and win["rect"]:
            left, top, right, _ = win["rect"]
            scale = win["dpi_scale"] or 1.0
            anchor_top = max(float(avail.top()), top / scale)
            center_x = (left / scale + right / scale) / 2.0
            tx = max(avail.left(), min(avail.right() - self.width(), int(round(center_x - self.width() / 2.0 + self.offset_x))))
            ty = max(avail.top(), min(avail.bottom() - self.height(), int(round(anchor_top + self.offset_y))))
            if not self.isVisible():
                self.show()
            if self.pos().x() != tx or self.pos().y() != ty:
                self.move(tx, ty)
            return

        if self.dock_mode == DockMode.ATTACH_GEMINI and win and win["minimized"]:
            if self.isVisible():
                self.hide()
            return

        fx = max(avail.left(), min(avail.right() - self.width(), int(round(avail.left() + (avail.width() - self.width()) / 2.0 + self.offset_x))))
        fy = max(avail.top(), min(avail.bottom() - self.height(), int(round(avail.top() + self.offset_y))))
        if not self.isVisible():
            self.show()
        if self.pos().x() != fx or self.pos().y() != fy:
            self.move(fx, fy)

    def mousePressEvent(self, event: Any) -> None:
        if event.button() == Qt.MouseButton.LeftButton:
            self._dragging = True
            self._drag_start_global = event.globalPosition().toPoint()
            self._drag_start_offset = (self.offset_x, self.offset_y)
            event.accept()

    def mouseMoveEvent(self, event: Any) -> None:
        if self._dragging and (event.buttons() & Qt.MouseButton.LeftButton):
            delta = event.globalPosition().toPoint() - self._drag_start_global
            self.offset_x = self._drag_start_offset[0] + delta.x()
            self.offset_y = self._drag_start_offset[1] + delta.y()
            self.move(self.pos() + delta)
            self._drag_start_global = event.globalPosition().toPoint()
            self._drag_start_offset = (self.offset_x, self.offset_y)
            event.accept()

    def mouseReleaseEvent(self, event: Any) -> None:
        if self._dragging and event.button() == Qt.MouseButton.LeftButton:
            self._dragging = False
            self._save_settings()
            event.accept()

    def mouseDoubleClickEvent(self, event: Any) -> None:
        if event.button() == Qt.MouseButton.LeftButton:
            self.offset_x = 0
            self.offset_y = 8
            self._save_settings()
            self._update_window_attachment()
            event.accept()

    def toggle_collapse(self) -> None:
        self.collapsed = not self.collapsed
        self._save_settings()
        self._apply_collapse_state()

    def toggle_dock_mode(self) -> None:
        self.dock_mode = DockMode.ALWAYS_ON_TOP if self.dock_mode == DockMode.ATTACH_GEMINI else DockMode.ATTACH_GEMINI
        self._save_settings()
        self._sync_pin_visual()
        self._update_window_attachment()

    def open_account_manager(self) -> None:
        if self._mgr_dialog is None:
            self._mgr_dialog = AccountManagerDialog(self)
        self._mgr_dialog.reload_list()
        self._mgr_dialog.show()
        self._mgr_dialog.raise_()
        self._mgr_dialog.activateWindow()

    def show_quick_switch_menu(self) -> None:
        menu = QMenu(self)
        menu.setStyleSheet(
            """
            QMenu { background-color: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 4px; font-family: "Microsoft YaHei UI", sans-serif; font-size: 11.5px; }
            QMenu::item { padding: 6px 14px; border-radius: 5px; color: #1e293b; }
            QMenu::item:selected { background-color: #eff6ff; color: #1d4ed8; }
            QMenu::separator { height: 1px; background: #e2e8f0; margin: 4px 6px; }
            """
        )
        desktop_id = self.store.get_active_desktop_id()
        for acc in self.store.accounts:
            aid = acc["id"]
            p5, pw, _, _ = extract_account_pcts(acc)
            q_str = f"5h:{p5}% / 7天:{pw}%" if (p5 is not None or pw is not None) else "未登录"
            mark = "✓ " if aid == desktop_id else "   "
            act = QAction(f"{mark}{acc.get('name', aid)}  ({q_str})", menu)
            act.triggered.connect(lambda _=False, target=aid: self._on_quick_pick_account(target))
            menu.addAction(act)

        menu.addSeparator()
        act_add = QAction("+ 添加新账号...", menu)
        act_add.triggered.connect(self._quick_add_account)
        menu.addAction(act_add)

        act_mgr = QAction("打开完整账号管理...", menu)
        act_mgr.triggered.connect(self.open_account_manager)
        menu.addAction(act_mgr)

        menu.exec(self.btn_quick_switch.mapToGlobal(QPoint(0, self.btn_quick_switch.height() + 4)))

    def _quick_add_account(self) -> None:
        name, ok = QInputDialog.getText(self, "添加 Gemini 账号", "请输入账号备注名（如：副号 Pro / 公司号）：")
        if not ok or not name.strip():
            return
        acc = self.store.add_account(name.strip())
        self.switch_hud_account(acc["id"], trigger_refresh=False)
        self.lbl_usage_hint.setText(f"已新建「{acc['name']}」，点「登录查额」看额度或点「账号管理」切桌面")
        if self._mgr_dialog and self._mgr_dialog.isVisible():
            self._mgr_dialog.reload_list()

    def _on_quick_pick_account(self, target_id: str) -> None:
        acc = self.store.get_account(target_id)
        if not acc:
            return
        if target_id == self.store.get_active_desktop_id():
            self.switch_hud_account(target_id, trigger_refresh=True)
            return

        box = QMessageBox(self)
        box.setWindowTitle("切换账号")
        box.setWindowFlags(box.windowFlags() | Qt.WindowType.WindowStaysOnTopHint)
        box.setText(f"选择切换到「{acc.get('name')}」的方式：")
        box.setInformativeText("「切换桌面端」会关闭并重启 Gemini.exe 切入该账号会话；「仅切浮窗」只查看该账号额度。")
        btn_desk = box.addButton("切换桌面端", QMessageBox.ButtonRole.AcceptRole)
        btn_hud = box.addButton("仅切浮窗", QMessageBox.ButtonRole.ActionRole)
        box.addButton("取消", QMessageBox.ButtonRole.RejectRole)
        box.exec()

        if box.clickedButton() == btn_hud:
            self.switch_hud_account(target_id, trigger_refresh=True)
        elif box.clickedButton() == btn_desk:
            self._start_quick_desktop_switch(target_id)

    def _start_quick_desktop_switch(self, target_id: str) -> None:
        if self._quick_switch_worker and self._quick_switch_worker.isRunning():
            return
        self.lbl_usage_hint.setText("正在切换 Gemini 桌面端账号...")
        self._quick_switch_worker = DesktopSwitchWorker(self.store, target_id)
        self._quick_switch_worker.progress.connect(lambda m: self.lbl_usage_hint.setText(m))
        self._quick_switch_worker.finished_switch.connect(self._on_quick_desktop_switched)
        self._quick_switch_worker.start()

    def _on_quick_desktop_switched(self, ok: bool, msg: str, target_id: str) -> None:
        if ok:
            self.switch_hud_account(target_id, trigger_refresh=True)
        self.lbl_usage_hint.setText(msg)
        if self._mgr_dialog and self._mgr_dialog.isVisible():
            self._mgr_dialog.reload_list()

    def switch_hud_account(self, acc_id: str, trigger_refresh: bool = True) -> None:
        if not self.store.set_active_hud_id(acc_id):
            return
        self.sync_ui_from_store(from_cache=True)
        if trigger_refresh:
            self.refresh_usage_status(force=True)

    def open_pure_edge_login(self, acc_id: Optional[str] = None) -> None:
        target_id = acc_id or self.store.active_hud_id
        acc = self.store.get_account(target_id)
        if not acc:
            return
        edge_bin = find_edge_executable()
        if not edge_bin:
            self.lbl_usage_hint.setText("未找到 msedge.exe，请安装 Microsoft Edge")
            return
        if self._usage_worker and self._usage_worker.isRunning() and self._usage_worker.acc_id == target_id:
            self.lbl_usage_hint.setText("后台刷新正在收尾，请 2 秒后再试")
            return
        prof_dir = self.store.get_edge_profile_dir(acc)
        prof_dir.mkdir(parents=True, exist_ok=True)
        try:
            subprocess.Popen(
                [
                    edge_bin,
                    f"--user-data-dir={str(prof_dir)}",
                    "--profile-directory=Default",
                    "--no-first-run",
                    "--no-default-browser-check",
                    build_gemini_usage_url(),
                ]
            )
            self._login_watch_acc_id = target_id
            self.lbl_usage_hint.setText(f"已打开「{acc.get('name')}」登录窗口，关闭后自动同步")
        except Exception as exc:
            self.lbl_usage_hint.setText(f"拉起 Edge 失败: {exc}")

    def _check_login_edge_closed(self) -> None:
        if not self._login_watch_acc_id:
            return
        acc = self.store.get_account(self._login_watch_acc_id)
        if not acc:
            self._login_watch_acc_id = None
            return
        if not is_profile_edge_running(self.store.get_edge_profile_dir(acc)):
            watched_id = self._login_watch_acc_id
            self._login_watch_acc_id = None
            self.lbl_usage_hint.setText("登录窗口已关闭，正在同步真实用量...")
            QTimer.singleShot(1000, lambda: self.refresh_usage_status(force=True, acc_id=watched_id))

    def refresh_usage_status(self, force: bool = False, acc_id: Optional[str] = None) -> None:
        target_id = acc_id or self.store.active_hud_id
        if self._login_watch_acc_id == target_id or (self._usage_worker and self._usage_worker.isRunning()):
            return
        acc = self.store.get_account(target_id)
        if not acc:
            return
        if force and target_id == self.store.active_hud_id:
            self.lbl_usage_hint.setText("正在同步 gemini.google.com/usage ...")
            self.btn_refresh.setEnabled(False)
        self._usage_worker = UsageFetchWorker(target_id, self.store.get_edge_profile_dir(acc))
        self._usage_worker.fetched.connect(self._on_usage_fetched)
        self._usage_worker.start()

    def _on_usage_fetched(self, acc_id: str, data: Dict[str, Any]) -> None:
        self.btn_refresh.setEnabled(True)
        self.store.update_usage(acc_id, data)
        if acc_id == self.store.active_hud_id:
            self.sync_ui_from_store(from_cache=False)
        if self._mgr_dialog and self._mgr_dialog.isVisible():
            self._mgr_dialog.reload_list()

    def sync_ui_from_store(self, from_cache: bool = True) -> None:
        acc = self.store.get_active_hud_account()
        data = acc.get("usage") or {}
        status = str(data.get("status") or UsageStatus.IDLE.value)
        updated_at = str(data.get("updatedAt") or "")
        plan = str(acc.get("plan") or data.get("plan") or "")
        items = data.get("items") or []

        is_desktop = acc["id"] == self.store.get_active_desktop_id()
        title_parts = [str(acc.get("name") or "主账号")]
        if plan:
            title_parts.append(plan)
        if not is_desktop:
            title_parts.append("预览")
        self.title_label.setText(" · ".join(title_parts))

        if status == UsageStatus.OK.value and items:
            it0 = items[0]
            rem0 = it0.get("remainingPct")
            self.lbl_5h_name.setText(str(it0.get("label") or "当前用量 (5h)"))
            self.lbl_5h_val.setText(str(it0.get("valueText") or "--"))
            self._repolish(self.lbl_5h_val, self._value_style_for_pct(rem0))
            self._update_usage_bar(self.bar_5h, rem0)
            sub0 = str(it0.get("subText") or "")
            self.lbl_5h_sub.setText(sub0)
            self.lbl_5h_sub.setVisible(bool(sub0))

            if len(items) >= 2:
                it1 = items[1]
                rem1 = it1.get("remainingPct")
                self.lbl_wk_name.setText(str(it1.get("label") or "每周限额 (7天)"))
                self.lbl_wk_val.setText(str(it1.get("valueText") or "--"))
                self._repolish(self.lbl_wk_val, self._value_style_for_pct(rem1))
                self._update_usage_bar(self.bar_wk, rem1)
                sub1 = str(it1.get("subText") or "")
                self.lbl_wk_sub.setText(sub1)
                self.lbl_wk_sub.setVisible(bool(sub1))
            else:
                self.lbl_wk_val.setText("--")
                self._repolish(self.lbl_wk_val, "rowValueMuted")
                self._update_usage_bar(self.bar_wk, None)
                self.lbl_wk_sub.setVisible(False)

            prefix = "缓存" if from_cache else "已同步"
            self.lbl_usage_hint.setText(f"{prefix} {updated_at}（显示剩余可用额度）")
            self.btn_login.setText("查看页面")
        elif status in (UsageStatus.NEED_LOGIN.value, UsageStatus.IDLE.value):
            self.lbl_5h_val.setText("未登录")
            self.lbl_wk_val.setText("未登录")
            self._repolish(self.lbl_5h_val, "rowValueMuted")
            self._repolish(self.lbl_wk_val, "rowValueMuted")
            self._update_usage_bar(self.bar_5h, None)
            self._update_usage_bar(self.bar_wk, None)
            self.lbl_5h_sub.setVisible(False)
            self.lbl_wk_sub.setVisible(False)
            self.lbl_usage_hint.setText(str(data.get("message") or "请点「登录查额」完成此账号登录"))
            self.btn_login.setText("登录查额")
        elif status == UsageStatus.NEEDS_CALIBRATION.value:
            self.lbl_5h_val.setText("待校准")
            self.lbl_wk_val.setText("待校准")
            self._repolish(self.lbl_5h_val, "rowValueWarn")
            self._repolish(self.lbl_wk_val, "rowValueWarn")
            self._update_usage_bar(self.bar_5h, None)
            self._update_usage_bar(self.bar_wk, None)
            self.lbl_5h_sub.setVisible(False)
            self.lbl_wk_sub.setVisible(False)
            self.lbl_usage_hint.setText(str(data.get("message") or "已登录，暂未识别到额度比例"))
            self.btn_login.setText("查看页面")
        else:
            self.lbl_usage_hint.setText(str(data.get("message") or "同步失败，请稍后重试"))

        self._update_compact_summary()
        self.adjustSize()

    def closeEvent(self, event: Any) -> None:
        for t in (self.track_timer, self.usage_timer, self.login_watch_timer):
            try:
                t.stop()
            except Exception:
                pass
        try:
            if self._mgr_dialog is not None:
                self._mgr_dialog.close()
        except Exception:
            pass
        try:
            if self.pid_file.exists() and self.pid_file.read_text(encoding="utf-8").strip() == str(os.getpid()):
                self.pid_file.unlink(missing_ok=True)
        except Exception:
            pass
        super().closeEvent(event)
        app = QApplication.instance()
        if app is not None:
            app.quit()
        QTimer.singleShot(300, lambda: os._exit(0))


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Gemini Pilot Hub 顶部吸附额度与多账号浮窗")
    script_dir = Path(__file__).resolve().parent
    core_candidate = script_dir.parent / "core"
    default_dir = core_candidate if core_candidate.is_dir() else script_dir
    parser.add_argument("--data-dir", default=str(default_dir), help="应用数据目录（默认 core/）")
    parser.add_argument("--mcp-port", type=int, default=28790, help="保留参数兼容 daemon.mjs")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    data_dir = Path(args.data_dir).resolve()
    data_dir.mkdir(parents=True, exist_ok=True)

    pid_file = data_dir / "hud-widget.pid"
    terminate_old_hud_instance(pid_file)
    try:
        pid_file.write_text(str(os.getpid()), encoding="utf-8")
    except Exception:
        pass

    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(True)
    widget = GeminiHudWidget(data_dir=data_dir)
    widget.show()
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())

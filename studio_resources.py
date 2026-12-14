"""Available physical memory for local model and video admission decisions."""
import sys
from pathlib import Path


def free_mb():
    try:
        if sys.platform == "win32":
            import ctypes
            # MEMORYSTATUSEX starts with two DWORDs followed by seven DWORD64s.
            class Status(ctypes.Structure):
                _fields_ = [("length", ctypes.c_uint32), ("load", ctypes.c_uint32),
                            ("total", ctypes.c_uint64), ("available", ctypes.c_uint64),
                            ("other", ctypes.c_uint64 * 5)]
            state = Status()
            state.length = ctypes.sizeof(state)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(state)):
                return state.available // (1024 * 1024)
        elif sys.platform.startswith("linux"):
            for line in Path("/proc/meminfo").read_text().splitlines():
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) // 1024
    except (OSError, ValueError, AttributeError, IndexError):
        pass
    return None


def render_slots():
    mb = free_mb()
    if mb is None:
        return 2
    return max(1, min(4, (mb - 768) // 640))

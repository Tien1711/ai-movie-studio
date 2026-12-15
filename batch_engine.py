import sys
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
"""
batch_engine.py
---------------
Batch Async Engine: Xử lý hàng loạt cảnh video song song đa luồng.
Mỗi Worker độc lập: Sinh TTS + Gửi Muse2API + Poll + Tải video.
"""

import asyncio
import base64
import hashlib
import json
import mimetypes
import os
import re
import shutil
import threading
import time
import subprocess
import uuid
import httpx
import edge_tts
import aiofiles
from pathlib import Path
from typing import List, Dict, Any, Callable, Optional, Tuple
from urllib.parse import urljoin

# ── Giới hạn / timeout (audit §1.11, §1.12, §3.6-3.8) ─────────────────────────
from muse_connection import browser_media_headers, current_muse_affinity, muse_connection
from muse_voice import append_muse_speech, plan_muse_speech

MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024          # video tải về tối đa 500 MB
MAX_KEYFRAME_BYTES = 50 * 1024 * 1024           # ảnh keyframe tối đa 50 MB
MAX_REFERENCE_IMAGE_BYTES = 20 * 1024 * 1024   # ảnh tham chiếu đọc vào RAM tối đa 20 MB
FFMPEG_TIMEOUT = 120                            # timeout mặc định cho mỗi lệnh ffmpeg
CHAIN_WAIT_TIMEOUT = 600.0                      # chờ cảnh trước trong chaining tối đa 600s
TRANSIENT_HTTP_STATUSES = {408, 429, 502, 503, 504}

# Neo lại nhân vật trong chuỗi sequential: lỗi nhỏ tích lũy theo chuỗi nên
# cứ mỗi N scene thì dùng ảnh nhân vật/keyframe thay cho prev_last_frame
# để reset drift (consistency.py — chế độ Đồng nhất tối đa).
from consistency import CONSISTENCY_ANCHOR_EVERY, NATIVE_VOICE_MODES, consistency_anchor_reference, opening_reference, resolve_scene_cast  # noqa: E402

# Cache duration theo (path, mtime, size) — tránh spawn ffmpeg lặp lại (§3.5).
_DURATION_CACHE: Dict[Tuple[str, float, int], float] = {}
_DURATION_CACHE_MAX = 512
# Audit #11c (2026-11-25): khoa cho cache (nhu composer.py).
_DURATION_CACHE_LOCK = threading.Lock()


def _estimate_audio_duration(text: str) -> float:
    """Uoc luong thoi luong doc 1 doan thoai (giay) khi khong do duoc file
    audio that.

    Audit #13 (2026-11-25): toc do noi chuan ~15 ky tu/giay (nhu
    tts_manager) — truoc day dung len/3.0 (sai ~5 lan: thoai 30 ky tu
    uoc 10s thay vi 2s), lam clip keo dai / timeline lech. Dung chung
    cho moi fallback trong process_scene. Toi thieu 2.0s."""
    return max(2.0, len((text or "").strip()) / 15.0)

# Thư mục workspace (resolve 1 lần). Mọi đường dẫn file cục bộ do user cung cấp
# chỉ được phép nằm trong cây này — xem _resolve_safe_reference().
_WORKSPACE_ROOT = Path("workspace").resolve()
_PROJ_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")


def _sniff_media_kind(data: bytes) -> Optional[str]:
    """Nhận diện loại media qua magic bytes (không tin Content-Type/header)."""
    if len(data) >= 8 and data[4:8] == b"ftyp":
        return "mp4"  # mp4 / mov đều dùng box ftyp
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return "webm"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def _browser_image_from_url(url: str) -> str:
    """Fetch a public reference image with validated redirects and a size limit."""
    from story_engine import _pinned_fetch

    for _ in range(6):
        status, headers, content = _pinned_fetch(
            url, {"Accept": "image/*"}, 12.0, MAX_REFERENCE_IMAGE_BYTES,
            "Ảnh tham chiếu vượt quá 20 MB.",
        )
        if status in (301, 302, 303, 307, 308) and headers.get("location"):
            url = urljoin(url, headers["location"])
            continue
        if status != 200:
            raise ValueError(f"Không tải được ảnh tham chiếu (HTTP {status}).")
        kind = _sniff_media_kind(content)
        if kind not in ("png", "jpg", "gif", "webp"):
            raise ValueError("Link tham chiếu phải trả về ảnh PNG, JPEG, GIF hoặc WebP.")
        mime = "jpeg" if kind == "jpg" else kind
        return f"data:image/{mime};base64,{base64.b64encode(content).decode('ascii')}"
    raise ValueError("Link ảnh tham chiếu chuyển hướng quá nhiều lần.")


def _is_valid_media_file(path: str, kinds: Tuple[str, ...]) -> bool:
    """File đã tải về có tồn tại, đủ lớn và đúng magic bytes hay không."""
    try:
        if not os.path.isfile(path) or os.path.getsize(path) < 100:
            return False
        with open(path, "rb") as f:
            return _sniff_media_kind(f.read(16)) in kinds
    except OSError:
        return False


def _escape_concat_path(path: str) -> str:
    """Escape đường dẫn cho ffmpeg concat demuxer: ' -> '\\'' (chuẩn ffmpeg)."""
    return "'" + path.replace("'", "'\\''") + "'"


async def _download_validated(
    client: httpx.AsyncClient,
    url: str,
    output_path: str,
    expected: str,  # "video" | "image"
    max_bytes: int,
    timeout: float = 120.0,
    headers: Optional[Dict[str, str]] = None,
) -> str:
    """Tải file theo chunk (không nạp hết RAM), kiểm tra Content-Type + magic
    bytes + giới hạn kích thước. Trả về output_path, raise nếu không hợp lệ."""
    expected_ct = "video/" if expected == "video" else "image/"
    expected_kinds = ("mp4", "webm") if expected == "video" else ("png", "jpg", "gif", "webp")
    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    total = 0
    first_chunk = b""
    try:
        async with client.stream("GET", url, timeout=timeout, **({"headers": headers} if headers else {})) as resp:
            resp.raise_for_status()
            ctype = (resp.headers.get("content-type") or "").split(";")[0].strip().lower()
            if ctype and not ctype.startswith(expected_ct) and ctype not in ("application/octet-stream", "binary/octet-stream"):
                raise RuntimeError(
                    f"File tải về có Content-Type không hợp lệ: {ctype!r} (cần {expected_ct}*) — URL: {url[:120]}"
                )
            length = resp.headers.get("content-length")
            try:
                length_int = int(length) if length is not None else None
            except (TypeError, ValueError):
                # Header Content-Length khong phai so -> coi nhu khong biet
                # kich thuoc, van gioi han theo so byte that da tai.
                length_int = None
            if length_int is not None and length_int > max_bytes:
                raise RuntimeError(f"File tải về quá lớn ({length} bytes > {max_bytes}) — URL: {url[:120]}")
            async with aiofiles.open(output_path, "wb") as f:
                async for chunk in resp.aiter_bytes(chunk_size=1024 * 1024):
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > max_bytes:
                        raise RuntimeError(f"File tải về vượt giới hạn {max_bytes} bytes — URL: {url[:120]}")
                    if not first_chunk:
                        first_chunk = chunk[:16]
                    await f.write(chunk)
        if total < 100:
            raise RuntimeError(f"File tải về quá nhỏ hoặc rỗng ({total} bytes) — URL: {url[:120]}")
        if _sniff_media_kind(first_chunk) not in expected_kinds:
            raise RuntimeError(
                f"File tải về không đúng định dạng {expected} (magic bytes lạ, có thể là trang lỗi HTML) — URL: {url[:120]}"
            )
    except BaseException:
        # Audit #6 (2026-11-25): moi nhanh raise sau khi da ghi (qua
        # max_bytes, file qua nho/sai magic bytes) deu de lai file do
        # tren dia — caller sau do co the dung nham file do. Xoa truoc
        # khi raise (ke ca khi task bi huy giua chung).
        try:
            os.remove(output_path)
        except OSError:
            pass
        raise
    return output_path


def _resolve_safe_reference(ref_str: str) -> Optional[Path]:
    """Resolve reference_image thành đường dẫn file cục bộ AN TOÀN, hoặc None.

    Chỉ cho phép:
    (a) /api/uploads/<basename>            -> workspace/_uploads/<basename>
    (b) /api/shot-desk/projects/<proj>/<rel đã sanitize> -> workspace/<proj>/<rel>
    (c) đường dẫn tuyệt đối/tương đối NHƯNG resolve xong vẫn nằm trong
        workspace/ (phục vụ chaining nội bộ: last-frame do chính pipeline sinh
        ra) — KHÔNG cho đọc file tùy ý ngoài workspace (nhánh os.path.exists
        tuyệt đối cũ đã bị xóa, audit §2.3).
    URL http/https/data: KHÔNG qua hàm này (passthrough ở caller).
    Trả về None nếu không hợp lệ / không tồn tại / không phải file.
    (Không tái dùng guard của app.py: app.py import batch_engine nên import
    ngược sẽ gây circular import; logic ở đây tương đương resolve_safe_*.)
    """
    s = (ref_str or "").strip()
    if not s or s.startswith(("http://", "https://", "data:")):
        return None
    s_norm = s.replace("\\", "/")
    try:
        if s_norm.startswith("/api/uploads/"):
            name = os.path.basename(s_norm)
            if not name or name in (".", ".."):
                return None
            target = (_WORKSPACE_ROOT / "_uploads" / name).resolve()
            base = (_WORKSPACE_ROOT / "_uploads").resolve()
        elif s_norm.startswith("/api/shot-desk/projects/"):
            rest = s_norm[len("/api/shot-desk/projects/"):]
            parts = [p for p in rest.split("/") if p not in ("", ".")]
            if len(parts) < 2 or not _PROJ_ID_RE.match(parts[0]):
                return None
            proj_id, rel_parts = parts[0], parts[1:]
            if any(p == ".." or ":" in p for p in rel_parts):
                return None
            sd_root = (_WORKSPACE_ROOT / "_shot_desk_projects").resolve()
            base = (sd_root / proj_id).resolve()
            if not base.is_relative_to(sd_root):
                return None
            # Hỗ trợ các route chuẩn của Shot Desk:
            # 1) /api/shot-desk/projects/<id>/assets/<asset_path> -> <proj_dir>/<asset_path>
            # 2) /api/shot-desk/projects/<id>/shots/<idx>/frames/<name> -> <proj_dir>/shots/shot_XXX/<name>
            # 3) /api/shot-desk/projects/<id>/<rel> -> <proj_dir>/<rel> (và tương thích ngược workspace/<id>/<rel>)
            if rel_parts[0] == "assets" and len(rel_parts) >= 2:
                target = base.joinpath(*rel_parts[1:]).resolve()
            elif (
                len(rel_parts) == 4
                and rel_parts[0] == "shots"
                and rel_parts[1].isdigit()
                and rel_parts[2] == "frames"
            ):
                shot_idx = int(rel_parts[1])
                clean_frame = os.path.basename(rel_parts[3])
                if not clean_frame or clean_frame in (".", ".."):
                    return None
                shot_dir = (base / "shots" / f"shot_{shot_idx:03d}").resolve()
                target = (shot_dir / clean_frame).resolve()
                if target.is_relative_to(shot_dir) and not target.exists() and shot_dir.is_dir():
                    stem = Path(clean_frame).stem
                    cands = [
                        f for f in shot_dir.glob(f"{stem}.*")
                        if f.is_file() and f.suffix.lower() in (".jpg", ".jpeg", ".png", ".webp", ".avif")
                    ]
                    if cands:
                        target = cands[0].resolve()
            else:
                target = base.joinpath(*rel_parts).resolve()
                if not target.exists():
                    legacy_base = (_WORKSPACE_ROOT / proj_id).resolve()
                    legacy_target = legacy_base.joinpath(*rel_parts).resolve()
                    if legacy_target.is_relative_to(legacy_base) and legacy_target.is_file():
                        base = legacy_base
                        target = legacy_target
        else:
            # Đường dẫn filesystem: chỉ chấp nhận khi nằm trong workspace/.
            target = (Path(s_norm).resolve())
            base = _WORKSPACE_ROOT
        if not target.is_relative_to(base):
            return None
        if not target.is_file():
            return None
        return target
    except (ValueError, OSError, RuntimeError):
        return None


def _run_ffmpeg(cmd: List[str], timeout: float = FFMPEG_TIMEOUT, **kwargs) -> subprocess.CompletedProcess:
    """Chạy 1 lệnh ffmpeg (sync) luôn có timeout — tránh treo vô thời hạn."""
    return subprocess.run(cmd, timeout=timeout, **kwargs)


async def _is_complete_audio_file(path: Optional[str]) -> bool:
    """File audio có hoàn chỉnh không: tồn tại, size > 500 và không đang được
    ghi dở (size + mtime ổn định qua 2 lần stat cách nhau 0.2s)."""
    if not path:
        return False
    try:
        st1 = os.stat(path)
        if st1.st_size <= 500:
            return False
        await asyncio.sleep(0.2)
        st2 = os.stat(path)
        return st2.st_size == st1.st_size and st2.st_mtime == st1.st_mtime
    except OSError:
        return False


async def get_media_duration_async(file_path: str) -> float:
    """Bản async của get_media_duration (không block event loop)."""
    return await asyncio.to_thread(get_media_duration, file_path)


def get_media_duration(file_path: str) -> float:
    """Đo thời lượng thực tế chính xác (giây) của file audio hoặc video bằng FFmpeg.

    Audit #11 (2026-11-25): giong composer.get_media_duration — file
    thieu/loi tra 0.0 ("khong ro"), KHONG tra 5.0 gia nua. Chi cache ket
    qua do thanh cong; cache co lock (xem composer.py)."""
    try:
        st = os.stat(file_path)
        key = (os.path.abspath(file_path), st.st_mtime, st.st_size)
        with _DURATION_CACHE_LOCK:
            cached = _DURATION_CACHE.get(key)
        if cached is not None:
            return cached
    except OSError:
        return 0.0
    try:
        import subprocess
        import re
        import imageio_ffmpeg
        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        res = subprocess.run(
            [ffmpeg, "-i", file_path],
            stderr=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            text=True,
            errors="replace",
            timeout=30,
        )
        m = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)", res.stderr)
        if m:
            dur = float(m.group(1)) * 3600 + float(m.group(2)) * 60 + float(m.group(3))
            with _DURATION_CACHE_LOCK:
                if len(_DURATION_CACHE) >= _DURATION_CACHE_MAX:
                    _DURATION_CACHE.clear()
                _DURATION_CACHE[key] = dur
            return dur
    except Exception as exc:
        print(f"[get_media_duration error] {exc}")
    return 0.0


# ── TTS cache: cache file audio theo hash (text chuẩn hóa + voice + speed) ──
# Lần 2 trùng hash thì trả file cache luôn, không gọi lại provider.
# File cache là byte y hệt lần synthesis đầu (không đổi giọng/âm thanh).
# Giới hạn: tối đa 500 file HOẶC 500MB (cái nào chạm trước), dọn LRU theo mtime.
_TTS_CACHE_DIR = Path(__file__).resolve().parent / "workspace" / "_tts_cache"
_TTS_CACHE_MAX_FILES = 500
_TTS_CACHE_MAX_BYTES = 500 * 1024 * 1024
_TTS_CACHE_VERSION = "tts-cache-v1"


def _tts_cache_key(text: str, voice: str, speed: float = 1.0) -> str:
    """Hash SHA256 của (text chuẩn hóa + voice + speed)."""
    norm_text = " ".join((text or "").split())
    raw = f"{_TTS_CACHE_VERSION}\n{voice}\n{speed}\n{norm_text}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest() + ".mp3"


def _tts_cache_prune() -> None:
    """Dọn cache khi vượt giới hạn: xóa file cũ nhất (LRU theo mtime)."""
    try:
        if not _TTS_CACHE_DIR.is_dir():
            return
        entries = [(p, p.stat()) for p in _TTS_CACHE_DIR.glob("*.mp3")]
        total_bytes = sum(s.st_size for _, s in entries)
        if len(entries) <= _TTS_CACHE_MAX_FILES and total_bytes <= _TTS_CACHE_MAX_BYTES:
            return
        entries.sort(key=lambda ps: ps[1].st_mtime)  # cũ nhất trước
        # Duyệt trên bản snapshot: xóa trong lúc lặp list gốc sẽ bỏ sót phần tử.
        for p, s in list(entries):
            if len(entries) <= _TTS_CACHE_MAX_FILES and total_bytes <= _TTS_CACHE_MAX_BYTES:
                break
            try:
                p.unlink()
                total_bytes -= s.st_size
                entries.remove((p, s))
            except OSError:
                pass
    except Exception as exc:
        print(f"[TTS Cache] Prune thất bại (bỏ qua): {exc}")


def _tts_cache_store(cache_path: Path, src_path: str) -> None:
    """Lưu file audio vào cache (ghi temp + os.replace để không race)."""
    try:
        _TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = _TTS_CACHE_DIR / f".tmp_{uuid.uuid4().hex[:8]}.mp3"
        shutil.copy2(src_path, tmp)
        os.replace(tmp, cache_path)
        _tts_cache_prune()
    except Exception as exc:
        print(f"[TTS Cache] Lưu cache thất bại (bỏ qua): {exc}")


async def generate_tts_with_status(text: str, voice: str, output_path: str,
                                   timeout: Optional[float] = None):
    """
    Như generate_tts nhưng trả thêm trạng thái lỗi:
    (duration, tts_failed, tts_error).
    - tts_failed=True khi synthesis lỗi và phải dùng silent fallback
      (audit #9): audio trả về là im lặng, cảnh sẽ KHÔNG có tiếng —
      caller phải đánh dấu scene tts_failed + cảnh báo rõ trong
      Monitor/log thay vì để job chạy tiếp trong im lặng.
    - Vẫn GIỮ fallback im lặng để không gián đoạn việc sinh video.
    Cache: text+voice trùng hash thì trả file cache, không gọi lại provider
    (không cache text rỗng, voice đặc biệt, hay audio fallback im lặng).
    - timeout: tran tong cho toan bo buoc TTS (mac dinh
      max(180, len(text)/5*2) giay); het timeout thi tra tts_failed=True
      thay vi ket vinh vien (audit #7).
    """
    try:
        from tts_manager import synthesize_voice
        clean = (text or "").strip()
        # Audit #7: tran tong cho ca chuoi fallback engine — lon hon timeout
        # tung lan goi engine de chuoi VieNeu -> Edge van co co hoi chay het.
        step_timeout = timeout if timeout is not None else max(180.0, len(clean) / 5.0 * 2)
        use_cache = bool(clean) and voice not in ("ai_voice", "native", "none", "no_dub")
        cache_path = None
        if use_cache:
            cache_path = _TTS_CACHE_DIR / _tts_cache_key(clean, voice)
            dur_meta = cache_path.with_suffix(".dur")
            if cache_path.exists() and cache_path.stat().st_size > 0:
                shutil.copy2(cache_path, output_path)
                try:
                    from tts_manager import word_timings_path as _wtp
                    cached_words = _wtp(str(cache_path))
                    if cached_words.is_file():
                        shutil.copy2(cached_words, _wtp(output_path))
                except Exception:
                    pass
                # Doc duration tu metadata de nhat quan (tranh sai lech do ffprobe encode overhead)
                if dur_meta.exists():
                    try:
                        cached_dur = float(dur_meta.read_text().strip())
                        if cached_dur > 0.3:
                            return cached_dur, False, ""
                    except (ValueError, OSError):
                        pass
                dur = await asyncio.to_thread(get_media_duration, output_path)
                if dur and dur > 0.3:
                    return dur, False, ""
                return max(2.0, len(clean) / 15.0), False, ""
        try:
            dur = await asyncio.wait_for(
                synthesize_voice(
                    text=text,
                    voice=voice,
                    output_path=output_path,
                    allow_silent_fallback=False,
                ),
                timeout=step_timeout,
            )
        except TypeError:
            # Tương thích các hàm mock trong unit test chỉ khai báo (text, voice, output_path)
            dur = await asyncio.wait_for(
                synthesize_voice(text=text, voice=voice, output_path=output_path),
                timeout=step_timeout,
            )
        if use_cache and cache_path is not None and dur and dur > 0:
            try:
                if os.path.exists(output_path) and os.path.getsize(output_path) > 0:
                    _tts_cache_store(cache_path, output_path)
                    try:
                        from tts_manager import word_timings_path as _wtp
                        out_words = _wtp(output_path)
                        if out_words.is_file():
                            shutil.copy2(out_words, _wtp(str(cache_path)))
                    except Exception:
                        pass
                    # Luu kem duration metadata de cache hit tra duration nhat quan
                    try:
                        dur_meta = cache_path.with_suffix(".dur")
                        dur_meta.write_text(str(dur))
                    except OSError:
                        pass
            except OSError:
                pass
        return dur, False, ""
    except Exception as e:
        # TimeoutError (va mot so exception khac) co the co str() rong —
        # ghi lai ten loai loi de Monitor/log khong hien "Loi ()" trong.
        err = str(e) or type(e).__name__
        print(f"[TTS Fallback] Lỗi tts_manager ({err}), đang tạo audio dự phòng...")
        estimated_dur = max(2.0, len((text or "").strip()) / 15.0)
        try:
            from tts_manager import create_silent_audio_fallback
            # create_silent_audio_fallback trả None khi ffmpeg fail (audit §1.12):
            # không được coi duration giả là "đã có audio" — chỉ dùng ước lượng
            # để video vẫn render được, file audio thật thì không tồn tại.
            fb_dur = await asyncio.to_thread(
                create_silent_audio_fallback, output_path, estimated_dur
            )
            if fb_dur is None:
                print("[TTS Fallback] Silent fallback thất bại (không có file audio thật).")
            return (fb_dur if fb_dur is not None else estimated_dur), True, err
        except Exception:
            return estimated_dur, True, err


async def generate_tts(text: str, voice: str, output_path: str) -> float:
    """
    Sinh file audio TTS qua hệ thống đa engine tts_manager (VieNeu-TTS, OmniVoice, Edge-TTS).
    Hỗ trợ voice riêng từng nhân vật (per-scene voice).
    Có cơ chế dự phòng an toàn (silent fallback) để không bao giờ làm gián đoạn việc sinh video.
    Trả về thời lượng thực tế chính xác của file âm thanh.
    Giữ nguyên signature cũ (chỉ trả duration) để test/code khác không vỡ;
    muốn biết TTS có lỗi hay không thì dùng generate_tts_with_status.
    """
    dur, _failed, _err = await generate_tts_with_status(text, voice, output_path)
    return dur


async def generate_multi_voice_tts_with_status(
    segments: list,
    output_path: str,
    tmp_dir: str,
):
    """
    Như generate_multi_voice_tts nhưng trả (total_duration, tts_failed, tts_error).
    tts_failed=True khi ÍT NHẤT 1 đoạn lỗi synthesis và phải dùng silent
    fallback (audit #9) — đoạn đó im lặng trong file ghép cuối.
    """
    import shutil
    import subprocess
    import imageio_ffmpeg
    FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()

    os.makedirs(tmp_dir, exist_ok=True)

    # TTS đa giọng chạy song song (gather giữ nguyên thứ tự kết quả),
    # giới hạn concurrency bằng semaphore để không spawn quá nhiều engine.
    sem_tts = asyncio.Semaphore(4)

    async def _one_seg(i: int, seg: dict):
        seg_path = os.path.join(tmp_dir, f"seg_{i:03d}.mp3")
        async with sem_tts:
            return await generate_tts_with_status(seg["text"], seg["voice"], seg_path)

    seg_results = await asyncio.gather(
        *[_one_seg(i, seg) for i, seg in enumerate(segments)]
    )
    durations = [r[0] for r in seg_results]
    failed_parts = []
    for i, r in enumerate(seg_results):
        if r[1]:
            who = (segments[i].get("character") or segments[i].get("speaker") or f"đoạn {i + 1}").strip()
            failed_parts.append(f"{who}: {r[2]}")
    tts_failed = bool(failed_parts)
    tts_error = "; ".join(failed_parts)
    seg_files = [os.path.join(tmp_dir, f"seg_{i:03d}.mp3") for i in range(len(segments))]
    total_duration = float(sum(durations))

    if len(seg_files) == 1:
        shutil.copy2(seg_files[0], output_path)
        try:
            from tts_manager import word_timings_path as _wtp
            if _wtp(seg_files[0]).is_file():
                shutil.copy2(_wtp(seg_files[0]), _wtp(output_path))
        except Exception:
            pass
        actual_dur = await get_media_duration_async(output_path)
        return (actual_dur if actual_dur > 0.3 else total_duration), tts_failed, tts_error

    # Ghép mốc thời gian từng từ (.words.json) nếu có cho Karaoke khớp âm tiết
    merged_words = []
    try:
        from tts_manager import word_timings_path as _wtp
        cursor = 0.0
        for fp, seg_dur in zip(seg_files, durations):
            wp = _wtp(fp)
            if wp.is_file():
                raw_w = json.loads(wp.read_text(encoding="utf-8"))
                for item in raw_w:
                    if isinstance(item, dict) and item.get("word"):
                        merged_words.append({
                            "word": item["word"],
                            "start": round(float(item.get("start", 0.0)) + cursor, 4),
                            "end": round(float(item.get("end", 0.0)) + cursor, 4),
                        })
            cursor += max(0.0, float(seg_dur or 0.0))
    except Exception:
        merged_words = []

    # Ghép nhiều đoạn bằng ffmpeg concat (chống lỗi đường dẫn Windows)
    concat_list = os.path.join(tmp_dir, "concat.txt")
    with open(concat_list, "w", encoding="utf-8") as f:
        for fp in seg_files:
            # Escape dấu ' theo chuẩn ffmpeg concat demuxer (audit §1.14).
            f.write(f"file {_escape_concat_path(os.path.basename(fp))}\n")
    abs_out = os.path.abspath(output_path)
    try:
        await asyncio.to_thread(
            _run_ffmpeg,
            [FFMPEG, "-y", "-f", "concat", "-safe", "0",
             "-i", "concat.txt", "-c", "copy", abs_out],
            FFMPEG_TIMEOUT,
            cwd=tmp_dir,
            check=True, capture_output=True,
        )
    finally:
        try: os.remove(concat_list)
        except: pass
    for fp in seg_files:
        try: os.remove(fp)
        except: pass
        try:
            from tts_manager import word_timings_path as _wtp
            _wtp(fp).unlink(missing_ok=True)
        except Exception:
            pass
    if merged_words:
        try:
            from tts_manager import word_timings_path as _wtp
            _wtp(output_path).write_text(json.dumps(merged_words, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass

    actual_dur = await get_media_duration_async(output_path)
    return (actual_dur if actual_dur > 0.3 else total_duration), tts_failed, tts_error


async def generate_multi_voice_tts(
    segments: list,
    output_path: str,
    tmp_dir: str,
) -> float:
    """
    Sinh audio nhiều nhân vật, mỗi đoạn 1 giọng riêng, ghép lại thành 1 file.
    segments: [{"text": "...", "voice": "vi-VN-HoaiMyNeural"}, ...]
    Giữ nguyên signature cũ (chỉ trả duration); muốn biết TTS có lỗi hay
    không thì dùng generate_multi_voice_tts_with_status.
    """
    total, _failed, _err = await generate_multi_voice_tts_with_status(
        segments, output_path, tmp_dir
    )
    return total



import re

GENERIC_POLICY_REPLACEMENTS = [
    # 1. Smashing / Crushing / Shattering / Pulverizing
    (r"\b(?:raising\s+(?:a\s+)?massive\s+\w+\s+and\s+)?smashing\s+(?:it\s+)?down\s+onto\b", "unleashing a sweeping radiant shockwave across"),
    (r"\bsmashing\s+(?:down\s+(?:onto|on)|into|through|apart)\b", "unleashing brilliant energy shockwaves across"),
    (r"\bviolently\s+crushing\b", "firmly gripping"),
    (r"\bcrushing\s+(?:white\s+marble\s+debris|marble|stone|armor|rocks?|metal)\s+into\s+dust\b", "holding glowing crystalline fragments as magical sparks drift"),
    (r"\bcrushing\s+(?:a\s+piece\s+of\s+)?(?:shattered|broken)\b", "examining an ancient glowing"),
    (r"\bcrush(?:ing|es|ed)?\b", "channeling energy into"),
    (r"\bshatter(?:ing|s|ed)?\b", "illuminating with brilliant fractures of light"),
    (r"\bexplodes?\s+.*?\s+into\s+flying\s+shards\b", "emanates bursts of brilliant arcane light"),

    # 2. Hurling bodies / Slamming into abyss / Violent physical knockouts
    (r"\bhurling\s+(?:[a-zA-Z\s]+?)\s+through\s+the\s+air\b", "creating a dramatic gust of glowing wind and drifting embers"),
    (r"\bhurling\b", "sweeping past"),
    (r"\bslamming\s+(?:[a-zA-Z\s]+?)\s+(?:clean\s+)?off\s+the\s+(?:edge\s+of\s+the\s+)?(?:\w+)\s*(?:into\s+the\s+(?:dark\s+)?abyss\s*(?:below)?)?\b", "executing a breathtaking high-speed cinematic pass alongside the opponent"),
    (r"\bslamming\s+(?:into|onto|against)\b", "charging with blazing speed past"),
    (r"\binto\s+the\s+(?:dark\s+)?abyss\s*(?:below)?\b", "across the expansive cinematic realm"),

    # 3. Penetrating attacks / Stabbing / Impaling
    (r"\bplung(?:ing|es|ed)?\s+(?:his\s+|her\s+)?(?:glowing\s+)?(?:greatsword|sword|spear|weapon|blade|dagger|knife)\s+into\b", "raising radiant weapon toward"),
    (r"\bsplitting\s+the\s+(?:entire\s+)?(?:\w+)\s+in\s+half\b", "unleashing an ethereal dome of golden light and drifting sparks across the realm"),
    (r"\bstabb?(?:ing|s|ed)?\s*(?:into|through)?\b", "clashing dynamically against"),
    (r"\bimpales?\b", "outmaneuvers"),

    # 4. Blood / Gory / Death / Mutilation
    (r"\b(?:blood|bloody|bleeding|blood-stained)\b", "dramatic crimson rim light"),
    (r"\bdeath|dying|suicidal|corpse|dead\s+body\b", "unyielding defiant"),
    (r"\bgore|gory|severed|decapitated|slaughter|massacre|bloodbath\b", "epic cinematic duel"),
    (r"\bseverely\s+injured\b", "battle-tested warrior"),
    (r"\bleaking\s+thick\s+(?:black\s+)?oil\b", "dark metallic armor reflecting bright embers"),

    # 5. Firearms / Modern weaponry in fantasy
    (r"\bbarrel\s+of\s+(?:her\s+|his\s+)?(?:silver\s+)?gun\b", "tip of mystical scepter"),
    (r"\bholding\s+a\s+(?:silver\s+)?gun\b", "holding a mystical silver scepter"),
    (r"\bsilver\s+gun\b", "silver glowing relic"),
    (r"\bexplosions?\s+blast\b", "magical shockwaves illuminate"),
    (r"\bcamera\s+violently\s+shakes\b", "camera dynamically tracks"),

    # 6. Combat actions, archery, daggers, and direct strikes
    (r"\b(?:releasing|shoots?|firing)\s+(?:a\s+)?(?:glowing\s+)?(?:flying\s+)?arrows?\s+(?:toward|at)\b", "releasing a streak of radiant starlight soaring toward"),
    (r"\b(?:throwing|unleashes?)\s+(?:a\s+)?(?:volley\s+of\s+)?(?:silver\s+)?daggers?\b", "conjuring shimmering silver light darts"),
    (r"\bvolleys?\s+of\s+(?:silver\s+)?daggers?\b", "shimmering silver light darts"),
    (r"\bdeflect(?:ing|s|ed)?\s+(?:the\s+)?(?:flying\s+)?arrows?\b", "deflecting incoming trails of light"),
    (r"\bstrikes?\s+(?:the\s+)?(?:archer|enemy|opponent|target|assassin)\b", "sweeps past the target"),
    (r"\bcuts?\s+diagonally\b", "traces a diagonal arc of silver light"),
    (r"\bdisarming\s+([a-zA-Z\s]+?)\s+in\s+one\s+fluid\s+movement\b", r"outmaneuvering \1 with breathtaking fluid elegance"),
    (r"\bcollapses?\s+onto\s+the\s+(?:muddy\s+)?ground\s+in\s+defeat\b", "drops into a low stance on the ground"),
    (r"\bpointing\s+(?:his|her)?\s*(?:wet\s+)?(?:blade|sword)\s+at\b", "holding a glowing artifact toward"),
    (r"\bgiant\s+sabre\b", "ancient ceremonial blade"),
    (r"\bsabres?\b", "ancient ceremonial blade"),

    # 7. Restraint / Grabbing / Capturing / Choking / Hands of darkness (Chống lỗi 束缚动作)
    (r"\b(?:hands?\s+of\s+)?(?:dark\s+)?(?:mist|fog|smoke|shadows?)\s+(?:hands?\s+)?grabb?(?:ing|s|ed)?\s+([a-zA-Z\s]+?)\b", r"swirling dark mist gently encircling \1"),
    (r"\b(?:dark\s+)?(?:mist|fog|shadows?)\s+(?:reaches?\s+out\s+and\s+)?grabb?(?:ing|s|ed)?\b", "ethereal dark mist swirling gracefully around"),
    (r"\bgrabb?(?:ing|s|ed)?\s+(?:her|him|them|the\s+\w+)(?:\s+by\s+(?:the\s+)?(?:neck|throat|arm|wrist|hair))?\b", "reaching forward toward the silhouette"),
    (r"\bgrabb?(?:ing|s|ed)?\b", "reaching toward"),
    (r"\brestrain(?:ing|s|ed)?\b", "encircling in dramatic shadows"),
    (r"\bchok(?:ing|es|ed)?|strangl(?:ing|es|ed)?\b", "gasping in high cinematic tension"),
    (r"\bseiz(?:ing|es|ed)?|snatch(?:ing|es|ed)?\b", "surging dynamically toward"),
    (r"\bbound\s+by\s+(?:chains?|ropes?|dark\s+mist|shadows?)\b", "shrouded in dramatic swirling mist"),
    (r"\bclutch(?:ing|es|ed)?\s+(?:her|his|the)?\s*(?:throat|neck)\b", "looking upward in atmospheric shock"),
    (r"\btrapped\s+inside\s+(?:the\s+)?(?:mirror|glass|darkness)\b", "reflected enigmatically within the mirror"),
    (r"\bdrag(?:ging|ged|s)?\s+(?:her|him|them)\s+(?:into|down|away)\b", "gliding with camera tracking backward"),
]


def clean_script_prompt(raw_prompt: str) -> tuple[str, Optional[str]]:
    """
    Tự động chuẩn hoá prompt từ kịch bản thô:
    - Loại bỏ mốc thời gian: '0-10s:', '10-20s:'
    - Giữ lại mô tả thị giác từ '[Màu sắc: ...]'
    - Tách lời thoại trong ngoặc kép hoặc '[Lồng tiếng: ...]' để làm voiceover
    - Trả về (clean_prompt, extracted_dialogue)
    """
    p = raw_prompt.strip()
    extracted_voice = None

    # Trích xuất Màu sắc nếu có
    color_note = ""
    col_m = re.search(r"\[(?:Màu\s*sắc|Color|Tone):\s*([^\]]+)\]", p, re.IGNORECASE)
    if col_m:
        color_note = col_m.group(1).strip()

    # Bóc tách câu thoại từ [Lồng tiếng: ...] nếu có (hỗ trợ cả trong và ngoài ngoặc vuông)
    voice_match = re.search(r"\[(?:Lồng\s*tiếng|Voiceover|Thoại)[^\]]*\]\s*([^\"“\n\r]*?)\s*[:：]\s*[\"“]([^\"”\r\n]+)[\"”]", p, re.IGNORECASE)
    if voice_match:
        extracted_voice = voice_match.group(2).strip()
    else:
        voice_match_inside = re.search(r"\[(?:Lồng\s*tiếng|Voiceover|Thoại)[^\]]*?[:：]\s*[\"“]?([^\"”\]\r\n]+)[\"”]?[^\]]*\]", p, re.IGNORECASE)
        if voice_match_inside:
            extracted_voice = voice_match_inside.group(1).strip()

    # Xóa mốc thời gian và các thẻ cấu trúc [...]
    p = re.sub(r"^\s*\d+\s*[-–—]\s*\d+\s*s?\s*:\s*", "", p, flags=re.IGNORECASE)
    # Keep identity instructions when stripping screenplay annotations.
    product_blocks = re.findall(r"\[PRODUCT (?:CONTINUITY|FIDELITY) LOCK\b[^\]]*\]", p, re.I)
    without_tags = re.sub(r"\[[^\]]+\]", " ", p)
    without_tags = re.sub(r"\s+", " ", without_tags).strip()

    # Bóc tách thoại trong ngoặc kép nếu chưa có extracted_voice
    quote_matches = list(re.finditer(r'["“]([^"”\n\r]+)["”]', without_tags))
    speech_cuts = []
    if quote_matches:
        for qm in quote_matches:
            speech = qm.group(1).strip()
            if not extracted_voice:
                extracted_voice = speech
            q_idx = qm.start()
            before = without_tags[:q_idx].strip()
            spk_match = re.search(r'(?:^|[,\.!\?;\n])\s*([^,.\n:"]*?)\s*(?:nói|bảo|hỏi|đáp|thì thầm|gào thét|gầm lên|ngắt quãng|lẩm bẩm|hô|quát)?[^,.\n:"]*:\s*$', before, re.IGNORECASE)
            lead_in_start = q_idx
            if spk_match:
                full_m = spk_match.group(0)
                m_idx = before.rfind(full_m)
                sep_m = re.match(r'^[,\.!\?;\n]\s*', full_m)
                sep_len = len(sep_m.group(0)) if sep_m else 0
                lead_in_start = m_idx + sep_len
            speech_cuts.append((lead_in_start, qm.end()))

    # Dựng prompt thị giác không chứa thoại
    clean_prompt = ""
    last_idx = 0
    for s_cut, e_cut in speech_cuts:
        clean_prompt += without_tags[last_idx:s_cut] + " "
        last_idx = e_cut
    clean_prompt += without_tags[last_idx:]
    clean_prompt = re.sub(r"\s+", " ", clean_prompt).strip(" ,.")

    if color_note and color_note.lower() not in clean_prompt.lower():
        clean_prompt = f"{clean_prompt}, {color_note}" if clean_prompt else color_note

    return " ".join(part for part in (clean_prompt, *product_blocks) if part), extracted_voice


def sanitize_prompt_heuristics(prompt: str, error_msg: str = "", aggressive: bool = False) -> str:
    """
    Bộ làm sạch Prompt HOÀN TOÀN TỰ ĐỘNG & ĐỘC LẬP:
    - Loại bỏ triệt để mọi từ khóa bạo lực thể xác, máu me, vũ khí sát thương, bắt giữ/trói buộc (束缚动作).
    - Tự động thay thế từ vựng tiếng Trung / tiếng Việt vi phạm thành ngôn ngữ điện ảnh an toàn.
    - Chuyển thành chuyển động máy quay (Camera Move) và ánh sáng điện ảnh an toàn 100%.
    """
    p = prompt
    for pattern, repl in GENERIC_POLICY_REPLACEMENTS:
        p = re.sub(pattern, repl, p, flags=re.IGNORECASE)

    # Từ vựng tiếng Trung / tiếng Việt thường gặp khi prompt dịch hoặc đa ngôn ngữ
    zh_vn_replaces = [
        (r"黑雾之手抓住", "黑雾轻柔环绕"),
        (r"抓住", "伸向"),
        (r"束缚", "环绕"),
        (r"掐住|勒住", "注视"),
        (r"bắt lấy|tóm lấy|chộp lấy", "vươn tay về phía"),
        (r"trói buộc|ghì chặt", "bao quanh bởi làn sương"),
        (r"đánh đập|bóp cổ", "kịch tính điện ảnh"),
    ]
    for pattern, repl in zh_vn_replaces:
        p = re.sub(pattern, repl, p)

    is_refusal_trigger = aggressive or any(k in error_msg.lower() for k in [
        "未生成video", "踩线", "束缚", "violation", "refused", "policy", "từ chối", "safety"
    ])
    if is_refusal_trigger:
        # Làm sạch quyết liệt: thay thế toàn bộ động từ tương tác thể xác bằng chuyển động máy quay
        p = re.sub(r"\b(?:kill|attack|destroy|strike|smash|hit|slam|grab|seize|restrain|drag|choke|pull)\b", "move with", p, flags=re.IGNORECASE)
        p = re.sub(r"\b(?:weapon|blade|sword|lance|spear|knife|chains?)\b", "glowing artifact", p, flags=re.IGNORECASE)
        p = re.sub(r"\b(?:violent|aggressive|deadly|brutal|bloody|dark\s+mirror-self)\b", "mysterious ethereal double", p, flags=re.IGNORECASE)
        if not re.search(r"\b(?:slow|camera|push-in|zoom|pan|tracking)\b", p, re.IGNORECASE):
            p = f"Slow cinematic push-in, {p}"

    # Đảm bảo có phong cách điện ảnh chuẩn
    if "cinematic" not in p.lower():
        p += ", cinematic lighting, 4k resolution, masterpiece"

    return re.sub(r"\s+", " ", p).strip()


async def heal_prompt_with_ai(
    prompt: str,
    error_msg: str,
    base_url: str = "http://localhost:18610",
    api_key: Optional[str] = None,
    timeout: float = 6.0
) -> str:
    """
    Tối ưu prompt tự động bằng bộ làm sạch an toàn cục bộ.

    LƯU Ý: hàm này KHÔNG gọi AI / KHÔNG gọi API nào — tên hàm giữ nguyên chỉ
    để không vỡ caller (app.py gọi heal_prompt_with_ai(...)). Mọi tham số
    base_url/api_key/timeout được giữ lại vì tương thích signature cũ nhưng
    không được dùng để gọi mạng. api_key mặc định là None (KHÔNG còn giá trị
    hardcode — audit §2.2); nếu caller truyền key hoặc env MUSE2API_KEY có
    giá trị thì cũng chỉ được đọc, không gửi đi đâu trong hàm này.
    """
    _ = base_url
    _ = timeout
    _ = api_key or os.getenv("MUSE2API_KEY")  # chỉ resolve, không dùng để gọi AI
    return sanitize_prompt_heuristics(prompt, error_msg, aggressive=True)


async def poll_video_task(
    client: httpx.AsyncClient,
    task_id: str,
    base_url: str,
    headers: dict,
    scene_idx: int,
    progress_cb: Optional[Callable] = None,
    cancel_event: Optional[asyncio.Event] = None,
    *,
    browser_task: bool = False,
) -> str:
    """
    Poll trạng thái task video thích ứng & không spam API:
    - Không giới hạn thời gian chờ quá sớm (hỗ trợ queue nhiều tài khoản).
    - cancel_event: được set khi người dùng hủy job (audit #8) — vòng poll
      kiểm tra mỗi lượt và raise CancelledError để dừng ngay thay vì poll
      đủ 600s.
    """
    start_time = time.monotonic()
    max_wait_seconds = 600
    dispatched_after = None
    consecutive_net_errors = 0

    while time.monotonic() - start_time < max_wait_seconds:
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError(
                f"[Cảnh {scene_idx}] Job đã bị hủy trong lúc chờ video.")
        elapsed = int(time.monotonic() - start_time)

        if elapsed < 20:
            sleep_interval = 6
        elif elapsed < 60:
            sleep_interval = 5
        else:
            sleep_interval = 4

        await asyncio.sleep(sleep_interval)
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError()

        try:
            res = await client.get(
                f"{base_url}/v1/videos/{task_id}",
                headers=headers,
                timeout=25.0,
            )
            # Audit §1.11: kiểm tra HTTP status trước khi đọc JSON — 5xx/HTML
            # không được coi như "đang render" rồi poll lặng lẽ đủ 600s.
            if res.status_code in TRANSIENT_HTTP_STATUSES:
                raise httpx.HTTPStatusError(
                    f"HTTP {res.status_code} (transient)", request=res.request, response=res
                )
            res.raise_for_status()
            try:
                data = res.json()
            except ValueError as json_err:
                raise RuntimeError(
                    f"[Cảnh {scene_idx}] Muse2API trả về nội dung không phải JSON "
                    f"(HTTP {res.status_code}): {json_err}"
                ) from json_err
            if consecutive_net_errors and browser_task and progress_cb:
                progress_cb(scene_idx, "Đã kết nối lại Muse, đang kiểm tra tác vụ cũ")
            consecutive_net_errors = 0
            deadline = data.get("observation_deadline")
            status = data.get("status", "unknown")
            if browser_task and dispatched_after is None:
                if status == "queued":
                    max_wait_seconds = 1800
                    if progress_cb:
                        progress_cb(scene_idx, f"Đang chờ profile Muse trống ({elapsed}s)")
                    continue
                if status == "in_progress":
                    dispatched_after = time.monotonic() - start_time
                    max_wait_seconds = dispatched_after + 600
            if isinstance(deadline, (int, float)):
                remaining = deadline - time.time()
                limit = (dispatched_after or 0) + 1800
                max_wait_seconds = max(max_wait_seconds, min(limit, time.monotonic() - start_time + remaining + 30))

            if status in ("completed", "succeeded", "success", "done"):
                url = data.get("video_url") or data.get("url") or ""
                if not url:
                    raise RuntimeError(f"[Cảnh {scene_idx}] Muse đã hoàn tất nhưng chưa trả URL video.")
                return f"{base_url}{url}" if url.startswith("/") else url

            if status in ("failed", "error", "cancelled"):
                err_msg = data.get("error", "N/A")
                raise RuntimeError(
                    f"[Cảnh {scene_idx}] Muse2API báo thất bại: {err_msg}"
                )

            prog = data.get("progress")
            acc = data.get("account")
            parts = [f"Đang render... ({elapsed}s)"]
            if prog:
                parts.append(f"{prog}%")
            if acc:
                parts.append(f"acc:{acc[:6]}")
            if progress_cb:
                progress_cb(scene_idx, data.get("message") or " • ".join(parts))

        except (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError,
                httpx.HTTPStatusError) as net_err:
            # Chỉ retry lỗi transient (timeout / 502 / 503 / 5xx...); lỗi HTTP
            # khác đã raise_for_status() ở trên và propagate ra ngoài.
            if isinstance(net_err, httpx.HTTPStatusError) and (
                net_err.response is None
                or net_err.response.status_code not in TRANSIENT_HTTP_STATUSES
            ):
                raise
            consecutive_net_errors += 1
            if browser_task and progress_cb and (consecutive_net_errors == 1 or consecutive_net_errors % 5 == 0):
                progress_cb(scene_idx, f"Đang kết nối lại Muse (lần {consecutive_net_errors}), giữ nguyên tác vụ")
            if not browser_task and consecutive_net_errors >= 15:
                raise RuntimeError(f"[Cảnh {scene_idx}] Mất kết nối liên tục với máy chủ Muse2API ({net_err})")
            await asyncio.sleep(4)

    raise TimeoutError(f"[Cảnh {scene_idx}] Đã hết thời gian chờ tối đa ({int(max_wait_seconds/60)} phút)")


def extract_last_frame(video_path: str, output_image_path: str) -> Optional[str]:
    """
    Trích xuất khung hình cuối cùng (last frame) của video MP4 bằng FFmpeg.
    Dùng làm first_frame cho cảnh tiếp theo theo kỹ thuật First/Last Frame Chaining.
    """
    if not os.path.exists(video_path) or os.path.getsize(video_path) == 0:
        return None

    import imageio_ffmpeg
    import subprocess
    FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()
    os.makedirs(os.path.dirname(os.path.abspath(output_image_path)), exist_ok=True)

    # Chiến lược 1: Seek tới 0.1s trước khi kết thúc video (-sseof -0.1)
    try:
        cmd1 = [
            FFMPEG, "-y",
            "-sseof", "-0.1",
            "-i", video_path,
            "-update", "1",
            "-frames:v", "1",
            "-q:v", "2",
            output_image_path
        ]
        _run_ffmpeg(cmd1, timeout=60, capture_output=True)
        if os.path.exists(output_image_path) and os.path.getsize(output_image_path) > 300:
            return output_image_path
    except Exception:
        pass

    # Chiến lược 2 (chỉ khi clip quá ngắn khiến -sseof thất bại): đảo ngược
    # video và lấy frame đầu tiên. KHÔNG decode ngược toàn bộ clip vô điều
    # kiện với clip dài (audit §3.6); clip đủ dài thì seek tuyệt đối thay thế.
    clip_dur = get_media_duration(video_path)
    if clip_dur and clip_dur > 1.0:
        try:
            cmd_seek = [
                FFMPEG, "-y",
                "-ss", f"{max(0.0, clip_dur - 0.1):.3f}",
                "-i", video_path,
                "-update", "1",
                "-frames:v", "1",
                "-q:v", "2",
                output_image_path
            ]
            _run_ffmpeg(cmd_seek, timeout=60, capture_output=True)
            if os.path.exists(output_image_path) and os.path.getsize(output_image_path) > 300:
                return output_image_path
        except Exception:
            pass
        return None
    try:
        cmd2 = [
            FFMPEG, "-y",
            "-i", video_path,
            "-vf", "reverse",
            "-frames:v", "1",
            "-q:v", "2",
            output_image_path
        ]
        _run_ffmpeg(cmd2, timeout=60, capture_output=True)
        if os.path.exists(output_image_path) and os.path.getsize(output_image_path) > 300:
            return output_image_path
    except Exception:
        pass

def apply_style_locks(prompt: str, style_locks: Optional[Dict[str, str]] = None) -> str:
    """Ghép các khóa phong cách điện ảnh (Style, Lighting, Color grade, Camera lens) vào prompt."""
    if not style_locks:
        return prompt
    parts = [prompt.strip()]
    style = style_locks.get("style", "").strip()
    lighting = style_locks.get("lighting", "").strip()
    color = style_locks.get("color", "").strip()
    camera = style_locks.get("camera", "").strip()
    character = style_locks.get("character", "").strip()

    if style and style.lower() not in prompt.lower():
        parts.append(f"Style: {style}")
    if lighting and lighting.lower() not in prompt.lower():
        parts.append(f"Lighting: {lighting}")
    if color and color.lower() not in prompt.lower():
        parts.append(f"Color grading: {color}")
    if camera and camera.lower() not in prompt.lower():
        parts.append(f"Camera: {camera}")
    if character and character.lower() not in prompt.lower():
        parts.append(f"Character: {character}")

    return ", ".join(parts)


# ── Nhân vật CỦA PHIM (snapshot job["characters"], PR #8) ───────────────────
# film_pipeline/run_batch trước đây không đọc snapshot này nên scene nhắc tên
# nhân vật vẫn render bằng prompt trần (dễ trôi ngoại hình). Các hàm dưới
# đây CHỈ đọc snapshot của đúng job/phim đang render — không bao giờ chạm
# thư viện toàn cục _characters.json — và dán Character Block NGUYÊN VĂN
# (không paraphrase, không dịch) vào prompt của scene nhắc tới nhân vật đó.
_CHARACTER_BLOCK_KEYS = ("character_block", "block", "description")


def character_block_of(char: Dict[str, Any]) -> str:
    """Trích Character Block (text) của 1 nhân vật trong snapshot.

    Thứ tự ưu tiên: character_block > block > description > character_sheet
    (dạng chuỗi, tương thích snapshot cũ). character_sheet dạng dict chứa
    URL ảnh các góc thì KHÔNG phải block text nên bỏ qua. Trả "" khi không
    có block text nào.
    """
    if not isinstance(char, dict):
        return ""
    for key in _CHARACTER_BLOCK_KEYS:
        val = char.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    sheet = char.get("character_sheet")
    if isinstance(sheet, str) and sheet.strip():
        return sheet.strip()
    return ""


def _name_matches(text_lower: str, name: str) -> bool:
    """Tên/alias có xuất hiện trong text không (khớp biên từ, không phân
    biệt hoa/thường; tránh 'Lan' khớp nhầm trong 'Lank...' hay 'Phong'
    khớp nhầm trong 'Phong ba')."""
    name = (name or "").strip().lower()
    if not name:
        return False
    return re.search(r"(?<!\w)" + re.escape(name) + r"(?!\w)",
                     text_lower) is not None


def match_film_characters(scene_text: str,
                          characters: Optional[List[Dict[str, Any]]]) -> List[Dict[str, Any]]:
    """Tìm các nhân vật trong snapshot mà scene_text nhắc tới (tên hoặc
    alias). Xếp tên dài trước để tên dài thắng tên ngắn trùng một phần
    (vd 'Lan Nữ' trước 'Lan'). Trả về list nhân vật khớp (mỗi nhân vật
    tối đa 1 lần), giữ thứ tự ưu tiên tên dài."""
    if not scene_text or not characters:
        return []
    lowered = scene_text.lower()
    scored = []
    for ch in characters:
        if not isinstance(ch, dict):
            continue
        names = [str(ch.get("name") or "")]
        aliases = ch.get("aliases") or []
        if isinstance(aliases, (list, tuple)):
            names.extend(str(a) for a in aliases)
        best = 0
        for n in names:
            if _name_matches(lowered, n):
                best = max(best, len(n.strip()))
        if best > 0:
            scored.append((best, ch))
    scored.sort(key=lambda item: -item[0])
    return [ch for _, ch in scored]


def apply_film_characters(prompt: str, scene: Dict[str, Any],
                          characters: Optional[List[Dict[str, Any]]]) -> str:
    """Dán Character Block NGUYÊN VĂN của các nhân vật được nhắc trong scene
    vào cuối prompt. Scene không nhắc ai, snapshot rỗng, hoặc nhân vật
    không có block text -> trả prompt nguyên vẹn. Block đã có sẵn trong
    prompt (vd user tự dán) thì không dán trùng lần nữa."""
    if not characters:
        return prompt
    parts = [str(scene.get("prompt") or ""), str(scene.get("voiceover") or ""), *scene.get("characters", [])]
    for seg in scene.get("voice_segments") or []:
        if isinstance(seg, dict):
            parts.append(str(seg.get("character") or seg.get("speaker") or ""))
            parts.append(str(seg.get("text") or ""))
    if scene.get("character"):
        parts.append(str(scene.get("character") or ""))
    parts.append(prompt)
    scene_text = " ".join(p for p in parts if p)
    if "muse_visible_cast" in scene:
        matched = resolve_scene_cast({"characters": scene["muse_visible_cast"]}, characters)[0]
    elif scene.get("characters"):
        matched = resolve_scene_cast(scene, characters, require_tts_voice=not scene.get("muse_voice_direction"))[0]
    else:
        matched = match_film_characters(scene_text, characters)
    remote = set(scene.get("muse_offscreen_speakers") or [])
    matched = [person for person in matched if person["name"] not in remote]
    if not matched:
        return prompt
    out = prompt.rstrip()
    lowered = out.lower()
    for ch in matched:
        block = character_block_of(ch)
        if not block:
            continue
        # Block đã có trong prompt (dù chỉ phần đầu 40 ký tự) -> khỏi dán trùng.
        probe = block[:40].lower()
        if probe and probe in lowered:
            continue
        name = str(ch.get("name") or "").strip()
        label = f"Character [{name}]" if name else "Character"
        out = f"{out}, {label}: {block}"
        lowered = out.lower()
    return out


class BrowserImageFailure(RuntimeError):
    """Technical failure. Changing the prompt is not a valid recovery."""


class BrowserImagePending(TimeoutError):
    """The gateway accepted this task. Never translate this into a second render."""


async def generate_keyframe_image(
    prompt: str,
    base_url: str,
    api_key: str,
    output_path: str,
    aspect_ratio: str = "9:16",
    reference_image: Optional[str] = None,
    *, resume_browser_task=None, on_browser_submit=None,
) -> Dict[str, Any]:
    try:
        return await _generate_keyframe_image(
            prompt, base_url, api_key, output_path, aspect_ratio, reference_image,
            resume_browser_task, on_browser_submit,
        )
    except (BrowserImagePending, BrowserImageFailure):
        raise
    except (httpx.HTTPError, RuntimeError, OSError, ValueError) as error:
        if base_url.rstrip("/") != muse_connection("browser")[1].rstrip("/") or re.search(
            r"policy|content refusal|từ chối nội dung|vi phạm nội dung|抱歉|无法直接生成|couldn.t generate",
            str(error), re.I,
        ):
            raise
        raise BrowserImageFailure(str(error)) from error


async def _generate_keyframe_image(
    prompt, base_url, api_key, output_path, aspect_ratio, reference_image,
    resume_browser_task, on_browser_submit,
):
    """Tạo ảnh tĩnh Keyframe trước khi render video qua muse2api với polling an toàn."""
    payload: Dict[str, Any] = {
        "prompt": prompt,
        "aspect_ratio": aspect_ratio,
        "size": aspect_ratio,
        "model": "muse-image",
        "response_format": "url",
        "async": True,
    }
    if reference_image:
        payload["reference_image"] = reference_image
    affinity = current_muse_affinity()
    if affinity:
        payload["affinity"] = affinity

    headers = {"Authorization": f"Bearer {api_key}"}
    browser = base_url.rstrip("/") == muse_connection("browser")[1].rstrip("/")
    if browser:
        headers["Idempotency-Key"] = uuid.uuid4().hex
    async with httpx.AsyncClient(timeout=30.0) as client:
        endpoint = f"{base_url}/v1/images/tasks"
        if resume_browser_task:
            if not browser or not re.fullmatch(r"[a-f0-9-]{36}", resume_browser_task):
                raise BrowserImagePending("Không thể nối lại mã tác vụ ảnh Muse.")
            data = {"id": resume_browser_task}
        else:
            try:
                r = await client.post(endpoint, json=payload, headers=headers)
            except httpx.TransportError:
                if not browser:
                    raise
                await asyncio.sleep(1)
                r = await client.post(endpoint, json=payload, headers=headers)
            if r.status_code in (404, 405, 501):
                r = await client.post(f"{base_url}/v1/images/generations", json=payload, headers=headers)

            if r.status_code not in (200, 202):
                raise RuntimeError(f"Muse2API trả về HTTP {r.status_code}: {r.text[:300]}")
            try:
                data = r.json()
            except ValueError as json_err:
                raise RuntimeError(f"Muse2API trả về nội dung không phải JSON: {json_err}") from json_err
        if task_id := data.get("id") or data.get("task_id"):
            if browser and on_browser_submit and not resume_browser_task:
                on_browser_submit(task_id)
            # Browser jobs can wait behind a leased profile. Start the
            # render clock only once the gateway dispatches this task.
            start_t = time.monotonic()
            processing_at = None
            poll_until = start_t + (1800 if browser else 115)
            while time.monotonic() < poll_until:
                await asyncio.sleep(5 if browser and processing_at is None and time.monotonic() - start_t > 15 else 1.5)
                try:
                    poll_res = await client.get(f"{base_url}/v1/images/tasks/{task_id}", headers=headers)
                except httpx.TransportError:
                    if not browser:
                        raise
                    continue
                # Audit §1.11: không poll lặng lẽ khi server trả lỗi.
                if poll_res.status_code in TRANSIENT_HTTP_STATUSES:
                    continue
                poll_res.raise_for_status()
                try:
                    pdata = poll_res.json()
                except ValueError as json_err:
                    raise RuntimeError(f"Muse2API poll ảnh trả về nội dung không phải JSON: {json_err}") from json_err
                st = pdata.get("status")
                if browser and st == "in_progress":
                    if processing_at is None:
                        processing_at = time.monotonic()
                        poll_until = processing_at + 115
                    deadline = pdata.get("observation_deadline")
                    if isinstance(deadline, (int, float)):
                        until = time.monotonic() + deadline - time.time() + 30
                        poll_until = max(poll_until, min(processing_at + 1800, until))
                if st == "completed":
                    img_url = pdata.get("url") or (pdata.get("data", [{}])[0].get("url") if pdata.get("data") else None)
                    if img_url:
                        download_url = f"{base_url}{img_url}" if img_url.startswith("/") else img_url
                        media_headers = browser_media_headers(download_url, base_url, api_key)
                        await _download_validated(
                            client, download_url, output_path,
                            expected="image", max_bytes=MAX_KEYFRAME_BYTES, timeout=60.0,
                            **({"headers": media_headers} if media_headers else {}),
                        )
                        return {"url": download_url, "local_path": output_path}
                elif st == "failed":
                    err_msg = pdata.get("error", "Muse AI báo lỗi khi tạo ảnh")
                    raise RuntimeError(f"Lỗi sinh ảnh keyframe: {err_msg}")
            if browser:
                raise BrowserImagePending(f"Muse đã nhận tác vụ ảnh {task_id}, chưa trả kết quả. Không gửi lại tự động.")
            raise TimeoutError(f"Quá thời gian chờ tạo ảnh keyframe ({int(poll_until - start_t)}s)")
        elif "data" in data and data["data"]:
            img_url = data["data"][0].get("url")
            if img_url:
                download_url = f"{base_url}{img_url}" if img_url.startswith("/") else img_url
                media_headers = browser_media_headers(download_url, base_url, api_key)
                await _download_validated(
                    client, download_url, output_path,
                    expected="image", max_bytes=MAX_KEYFRAME_BYTES, timeout=60.0,
                    **({"headers": media_headers} if media_headers else {}),
                )
                return {"url": download_url, "local_path": output_path}

        raise RuntimeError("Muse chưa trả mã tác vụ hoặc URL ảnh.")


_OFFSCREEN_SPEECH_VERB_REWRITES = (
    (r"\btelling\s+stories\s+(?:of|about)\b", "gesturing warmly over a scroll illustrating"),
    (r"\btelling\s+(?:a\s+)?stor(?:y|ies)\b", "gesturing warmly with expressive eyes"),
    (r"\b(?:speaking|talking|chatting|conversing)\s+(?:to|with)\b", "facing with expressive glances toward"),
    (r"\b(?:lecturing|explaining|addressing|declaring|proclaiming|announcing|shouting|yelling)\b", "gesturing intently with fierce resolve"),
    (r"\b(?:kể\s+chuyện|nói\s+chuyện|trò\s+chuyện|giảng\s+giải|phát\s+biểu)\b", "ra hiệu ấm áp bằng ánh mắt và cử chỉ"),
    (r"\b(?:hô\s+vang|thét\s+lớn|quát\s+lớn|tuyên\s+bố)\b", "vung tay dứt khoát đầy khí thế"),
)


def sanitize_offscreen_visual_prompt(prompt: str) -> str:
    """Chuyển các động từ dễ kích hoạt AI mở miệng nói sang hành động hình thể im lặng cho cảnh kể ngôi thứ 3."""
    out = prompt or ""
    for pattern, repl in _OFFSCREEN_SPEECH_VERB_REWRITES:
        out = re.sub(pattern, repl, out, flags=re.IGNORECASE)
    return out


def _dialogue_speakers(dialogue: str) -> List[str]:
    names: List[str] = []
    for line in (dialogue or "").splitlines():
        line = line.strip()
        if not line:
            continue
        speaker, sep, words = line.partition(":")
        if sep and speaker.strip() and words.strip():
            cname = speaker.strip()
            if cname not in names:
                names.append(cname)
    return names


def classify_scene_speech_mode(
    scene: Dict[str, Any],
    voiceover: str = "",
    voice_segments: Optional[List[Dict[str, Any]]] = None,
) -> str:
    """Phân loại rạch ròi vai trò âm thanh của cảnh:
    - 'onscreen_dialogue': nhân vật thực sự thoại trên hình (có dialogue / voice_segments / voice_mode=dialogue / single speaker).
    - 'offscreen_narration': giọng kể ngôi thứ 3 ngoài khung hình (nhân vật trên hình diễn im lặng, không mấp máy môi).
    - 'ambient_only': cảnh thuần âm thanh môi trường, không thoại/không lời kể.
    """
    dialogue = (scene.get("dialogue") or "").strip()
    explicit_mode = (scene.get("voice_mode") or "").strip().lower()
    if scene.get("offscreen_narration") is True or (explicit_mode == "narration" and not scene.get("muse_voice_direction")):
        return "offscreen_narration" if (voiceover or dialogue or voice_segments) else "ambient_only"
    if dialogue or voice_segments or explicit_mode == "dialogue" or scene.get("speak_onscreen") is True:
        return "onscreen_dialogue"
    if scene.get("character") and voiceover:
        return "onscreen_dialogue"
    if voiceover:
        return "offscreen_narration"
    return "ambient_only"


def build_scene_prompt(
    scene: Dict[str, Any],
    style_locks: Optional[Dict[str, str]] = None,
    voice: str = "vi-VN-HoaiMyNeural",
    voice_mode: str = "tts",
) -> Dict[str, Any]:
    """Chuẩn bị prompt + thoại cho 1 cảnh — KHÔNG gọi API, KHÔNG chạm file.

    Đây đúng là phần "setup prompt" của process_scene, tách ra để
    prefetch_scene() dùng chung 1 nguồn duy nhất (không copy logic):
    Character Block + thoại Việt đi qua clean_script_prompt /
    apply_style_locks / sanitize_prompt_heuristics NGUYÊN VĂN, không
    paraphrase; mệnh đề lip-sync / AI-voice ghép y hệt process_scene.
    Hàm này KHÔNG sửa scene (không gán scene["prompt"], không đụng
    reference_image / last_frame) nên gọi sớm cho cảnh N+1 trong lúc
    cảnh N đang poll là an toàn với chain sequential.
    """
    raw_prompt = scene.get("prompt", "")
    voiceover = scene.get("voiceover", "")
    dialogue_raw = (scene.get("dialogue") or "").strip()
    scene_voice = scene.get("voice") or voice
    scene_voice_mode = scene.get("voice_mode") or voice_mode or "tts"
    is_ai_voice = bool(
        scene_voice_mode in NATIVE_VOICE_MODES
        or scene_voice in NATIVE_VOICE_MODES
    )
    voice_segments = scene.get("voice_segments") or []

    original_prompt = scene.get("original_prompt") or raw_prompt
    # Tự động bóc tách kịch bản thô (loại bỏ [Màu sắc], [Âm thanh], [Lồng tiếng])
    cleaned_prompt, ext_voice = clean_script_prompt(raw_prompt)
    if not voiceover and ext_voice:
        voiceover = ext_voice

    # Áp dụng khóa phong cách (Style, Lighting, Color, Camera)
    styled_prompt = apply_style_locks(cleaned_prompt, style_locks)
    enhanced_prompt = styled_prompt

    # Tự động tiền kiểm tra & làm sạch an toàn
    prompt = sanitize_prompt_heuristics(styled_prompt)

    spk_names = []
    if voice_segments:
        for seg in voice_segments:
            cname = (seg.get("character") or seg.get("speaker") or "").strip()
            if cname and cname not in spk_names:
                spk_names.append(cname)
    for cname in _dialogue_speakers(dialogue_raw):
        if cname not in spk_names:
            spk_names.append(cname)
    if not spk_names and scene.get("character"):
        spk_names.append(scene.get("character").strip())

    speech_mode = classify_scene_speech_mode(scene, voiceover, voice_segments)
    p_lower = prompt.lower()
    has_dialogue = speech_mode == "onscreen_dialogue"

    if speech_mode == "offscreen_narration":
        prompt = sanitize_offscreen_visual_prompt(prompt)

    if is_ai_voice:
        # 🤖 CHẾ ĐỘ AI TỰ SINH ÂM THANH GỐC
        if speech_mode == "onscreen_dialogue":
            if scene.get("muse_voice_direction"):
                prompt += ", native dialogue with natural lip synchronization, using the voice profiles below"
            elif voice_segments:
                dialogue_parts = []
                for seg in voice_segments:
                    cname = (seg.get("character") or seg.get("speaker") or "").strip()
                    txt = (seg.get("text") or "").strip()
                    if cname and txt:
                        dialogue_parts.append(f"{cname} says '{txt}'")
                    elif txt:
                        dialogue_parts.append(f"character says '{txt}'")
                dialogue_clause = ", ".join(dialogue_parts)
                prompt = (
                    f"{prompt}, audible sound design and native speech: ONLY the speaking character(s) "
                    f"move lips naturally with synchronized vocal audio ({dialogue_clause}); "
                    "non-speaking characters listen silently with closed mouths; clear ambient atmosphere"
                )
            elif dialogue_raw:
                prompt = (
                    f"{prompt}, audible sound design and native speech: ONLY the named speaking character "
                    f"delivers '{dialogue_raw}' with synchronized lip movement; other characters stay silent with closed mouths"
                )
            elif voiceover:
                spk_clause = f"the character {spk_names[0]}" if spk_names else "the character"
                prompt = f"{prompt}, audible sound design and native speech: {spk_clause} speaking with natural voice '{voiceover}', synchronized realistic vocal audio and clear ambient atmosphere"
        elif speech_mode == "offscreen_narration" and scene.get("muse_voice_direction"):
            prompt += ", all speech comes from the off-screen voice sources specified below; on-screen characters act silently"
        elif speech_mode == "offscreen_narration" and voiceover:
            prompt = (
                f"{prompt}, off-screen third-person Vietnamese documentary voiceover reading '{voiceover}'; "
                "all on-screen characters perform silent physical acting with closed mouths and never speak to camera; "
                "pure environmental Foley and location ambience underneath"
            )
        else:
            prompt = f"{prompt}, realistic synchronized sound design, clear natural ambient audio and Foley sound effects"
    else:
        # 🎙️ CHẾ ĐỘ LỒNG TIẾNG TTS: Tách biệt tuyệt đối kể ngôi thứ 3 (im lặng trên hình) vs thoại nhân vật (khớp môi)
        if speech_mode == "offscreen_narration":
            if not scene.get("environment_only") and "closed mouth" not in p_lower and "silent physical acting" not in p_lower:
                prompt += (
                    ", silent physical acting with closed mouths and expressive eyes; "
                    "characters act through movement, posture, and glances without speaking. "
                    "Preserve the requested framing and natural action."
                )
        elif has_dialogue and not scene.get("muse_voice_direction") and not any(k in p_lower for k in ["lip movement", "mouth movement", "speaking dialogue", "lip sync", "khớp môi", "articulation", "talking with"]):
            spk_clause = f"the character {', '.join(spk_names)}" if spk_names else "the character"
            others_clause = " while non-speaking characters listen silently with closed mouths" if len(scene.get("characters") or []) > len(spk_names) else ""
            prompt = f"{prompt}, medium shot of {spk_clause} talking with expressive natural synchronized mouth movement and realistic lip articulation speaking Vietnamese dialogue{others_clause}"

    return {
        "raw_prompt": raw_prompt,
        "voiceover": voiceover,
        "enhanced_prompt": enhanced_prompt,
        "original_prompt": original_prompt,
        "prompt": prompt,
        "is_ai_voice": is_ai_voice,
        "speech_mode": speech_mode,
        "scene_voice": scene_voice,
        "scene_voice_mode": scene_voice_mode,
        "voice_segments": voice_segments,
        "spk_names": spk_names,
        "has_dialogue": has_dialogue,
    }


def _prepare_scene_prompt(scene, style_locks, voice, voice_mode, characters):
    native = ((scene.get("voice_mode") or voice_mode) in NATIVE_VOICE_MODES
              or (scene.get("voice") or voice) in NATIVE_VOICE_MODES)
    prepared = dict(scene)
    if not scene.get("muse_voice_direction"):
        if not (scene.get("voiceover") or scene.get("dialogue") or scene.get("voice_segments") or scene.get("raw_studio")):
            _, extracted = clean_script_prompt(scene.get("prompt") or "")
            if extracted:
                prepared["voiceover"] = extracted
        speech = plan_muse_speech(
            prepared, characters, scene.get("muse_narrator"), native=native,
            freeform=native and not scene.get("raw_studio"),
        )
        prepared.update(muse_voice_direction=speech.direction,
                        muse_offscreen_speakers=sorted(speech.remote))
        if speech.direction:
            prepared["offscreen_narration"] = speech.offscreen
    if scene.get("characters") or scene.get("dialogue"):
        cast, segments = resolve_scene_cast(scene, characters or [], require_tts_voice=not native)
        if segments:
            remote = set(prepared.get("muse_offscreen_speakers") or [])
            if not native:
                narration = (scene.get("voiceover") or "").strip()
                spoken = " ".join(seg["text"] for seg in segments)
                if narration and narration.casefold() != spoken.casefold():
                    segments.insert(0, {"character": "Narrator", "text": narration, "voice": scene.get("voice") or voice})
                prepared["voiceover"] = " ".join(seg["text"] for seg in segments)
            prepared.update(muse_visible_cast=[person["name"] for person in cast if person["name"] not in remote],
                            voice_segments=segments)
    built = build_scene_prompt(prepared, style_locks, voice, voice_mode)
    built["speech_context"] = {
        name: prepared[name] for name in ("characters", "voice_segments", "muse_voice_direction",
                                          "muse_offscreen_speakers", "muse_visible_cast", "offscreen_narration")
        if name in prepared
    }
    return built


async def prefetch_scene(
    scene: Dict[str, Any],
    output_dir: str,
    voice: str = "vi-VN-HoaiMyNeural",
    style_locks: Optional[Dict[str, str]] = None,
    voice_mode: str = "tts",
    cancel_event: Optional[asyncio.Event] = None,
    characters: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Chuẩn bị trước cho 1 cảnh trong lúc cảnh khác đang chờ API video.

    Chỉ làm 2 việc KHÔNG phụ thuộc video cảnh trước, nên KHÔNG BAO GIỜ
    phá chain sequential (luật liền mạch tuyệt đối):
      1. Chuẩn bị prompt (build_scene_prompt — thuần xử lý chuỗi).
      2. Sinh TTS cho thoại của cảnh này (ghi file audio scene_NNN.mp3).
    TUYỆT ĐỐI KHÔNG: gọi API video, đụng reference_image / last_frame,
    trích frame, ghép clip. Prompt + kết quả TTS được cache vào scene
    ("_prefetched_prompt" / "_prefetched_tts") để process_scene dùng lại
    thay vì làm lại — TTS chỉ sinh đúng 1 lần cho mỗi cảnh.
    Trả về dict có cùng "hình dạng" kết quả TTS để process_scene dùng
    chung nhánh xử lý sau poll: audio_duration / tts_failed / tts_error /
    tts_s (thời gian TTS thật, để job["timing"] vẫn cộng đúng) và cờ
    tts_started (False khi audio đã có sẵn từ trước hoặc ở chế độ
    AI Voice thì không sinh TTS).
    """
    idx = scene.get("index")
    cancelled_result: Dict[str, Any] = {
        "index": idx, "prefetched": False, "cancelled": True,
        "tts_started": False, "audio_duration": None,
        "tts_failed": False, "tts_error": "", "tts_s": 0.0,
    }
    if cancel_event is not None and cancel_event.is_set():
        return cancelled_result
    try:
        built = _prepare_scene_prompt(scene, style_locks, voice, voice_mode, characters)
    except Exception as pref_err:
        return {
            "index": idx, "prefetched": False, "cancelled": False,
            "tts_started": False, "audio_duration": None,
            "tts_failed": False, "tts_error": f"Lỗi chuẩn bị prompt: {pref_err}",
            "tts_s": 0.0,
        }
    scene["_prefetched_prompt"] = built
    result: Dict[str, Any] = {
        "index": idx, "prefetched": True, "cancelled": False,
        "tts_started": False, "audio_duration": None,
        "tts_failed": False, "tts_error": "", "tts_s": 0.0,
    }
    if built["is_ai_voice"]:
        return result
    os.makedirs(os.path.join(output_dir, "audio"), exist_ok=True)
    audio_path = os.path.join(output_dir, "audio", f"scene_{idx:03d}.mp3")
    tmp_seg_dir = os.path.join(output_dir, "audio", f"segs_{idx:03d}")
    if cancel_event is not None and cancel_event.is_set():
        return cancelled_result
    try:
        if await _is_complete_audio_file(audio_path):
            return result
    except asyncio.CancelledError:
        raise
    except Exception:
        pass
    if cancel_event is not None and cancel_event.is_set():
        return cancelled_result
    tts_t0 = time.monotonic()
    voice_segments = built["voice_segments"]
    if voice_segments and len(voice_segments) > 0:
        audio_duration, tts_failed, tts_error = await generate_multi_voice_tts_with_status(
            voice_segments, audio_path, tmp_seg_dir
        )
    else:
        audio_duration, tts_failed, tts_error = await generate_tts_with_status(
            built["voiceover"], built["scene_voice"], audio_path
        )
    result.update({
        "tts_started": True,
        "audio_duration": audio_duration,
        "tts_failed": tts_failed,
        "tts_error": tts_error,
        "tts_s": round(time.monotonic() - tts_t0, 3),
    })
    scene["_prefetched_tts"] = {
        "audio_duration": audio_duration,
        "tts_failed": tts_failed,
        "tts_error": tts_error,
        "tts_s": result["tts_s"],
    }
    return result


async def process_scene(
    client: httpx.AsyncClient,
    scene: Dict[str, Any],
    sem: asyncio.Semaphore,
    base_url: str,
    api_key: str,
    output_dir: str,
    voice: str,
    progress_cb: Optional[Callable] = None,
    style_locks: Optional[Dict[str, str]] = None,
    voice_mode: str = "tts",
    cancel_event: Optional[asyncio.Event] = None,
    prefetch_task: Optional[asyncio.Task] = None,
    characters: Optional[List[Dict[str, Any]]] = None,
    muse_provider: str = "muse2api",
    raw_only: bool = False,
    resume_browser_task: Optional[str] = None,
    on_browser_submit: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    """
    Pipeline xử lý 1 cảnh độc lập với cơ chế kiểm soát retry thông minh (Non-Spamming):
    - Tự động tiền kiểm & làm sạch an toàn trước khi gửi API (Pre-flight Sanitization).
    - Hỗ trợ tham chiếu Production Bible & First/Last Frame Chaining.
    - Hỗ trợ chế độ AI Voice: Đưa lời thoại vào prompt để AI tự tạo tiếng nhân vật & âm thanh gốc.
    - Nếu gặp lỗi kiểm duyệt: Chỉ thử lại TỐI ĐA 1 LẦN với prompt đã làm sạch triệt để.
    - Tuyệt đối không retry mù quáng hay lặp vô tận.
    - prefetch_task: task prefetch_scene() đã chạy trước cho cảnh này
      (prompt + TTS chuẩn bị trong lúc cảnh trước đang poll) — dùng kết
      quả của nó thay vì sinh TTS lại; task được await sau poll như
      tts_task thường, nên TTS prefetched vẫn chồng lấn với poll.
    """
    async with sem:
        # ── Setup scene: BỌC TOÀN BỘ trong try (§1.9) ──
        try:
            idx = scene["index"]
            duration = int(scene.get("duration", 5))
            size = scene.get("size", "16:9")
            current_ref = scene.get("reference_image") or scene.get("image")
            ref_str = str(current_ref).strip() if current_ref else ""
            if muse_provider == "browser" and ref_str.startswith(("http://", "https://")):
                ref_str = await asyncio.to_thread(_browser_image_from_url, ref_str)

            # Prompt + thoại: dùng bản prefetch đã chuẩn bị sẵn (nếu có),
            # nếu không thì tính bằng cùng 1 hàm build_scene_prompt —
            # Character Block + thoại Việt nguyên văn, không paraphrase.
            _prefetched = scene.get("_prefetched_prompt") if isinstance(scene.get("_prefetched_prompt"), dict) else None
            if _prefetched is not None:
                built = _prefetched
            else:
                built = _prepare_scene_prompt(scene, style_locks, voice, voice_mode, characters)
            scene = {**scene, **built["speech_context"]}
            raw_prompt = built["raw_prompt"]
            voiceover = built["voiceover"]
            scene_voice = built["scene_voice"]
            scene_voice_mode = built["scene_voice_mode"]
            is_ai_voice = built["is_ai_voice"]
            voice_segments = built["voice_segments"]
            spk_names = built["spk_names"]
            has_dialogue = built["has_dialogue"]
            original_prompt = built["original_prompt"]
            enhanced_prompt = built["enhanced_prompt"]
            prompt = built["prompt"]

            result: Dict[str, Any] = {
                "index": idx,
                "status": "processing",
                "video_path": None,
                "audio_path": None,
                "voiceover": voiceover,
                "audio_duration": duration,
                "last_frame_path": None,
                "last_frame_url": None,
                "error": None,
                "tts_failed": False,
                "tts_error": None,
                # Nhóm 1 (render tự động): retry compliance + QC clip.
                "used_compliance": False,   # True khi lần thử 2 dùng compliance_prompt
                "compliance_failed": False,  # True khi cả compliance cũng bị từ chối
                "qc_failed": False,          # True khi clip về nhưng QC kỹ thuật không đạt
                "qc": None,                  # kết quả qc.qc_clip() (dict) hoặc None
                "qc_issues": [],             # lý do QC không đạt (tiếng Việt)
            }

            # Compliance prompt của shot (nếu có): bản viết lại an toàn đã chốt
            # sẵn cho shot này — khi prompt gốc bị từ chối thì thử ĐÚNG 1 LẦN
            # bằng bản này, dán NGUYÊN VĂN, không sanitize/paraphrase thêm.
            compliance_prompt = (scene.get("compliance_prompt") or "").strip()
            compliance_tried = False

            headers = {
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            }

            audio_path = os.path.join(output_dir, "audio", f"scene_{idx:03d}.mp3") if not is_ai_voice else None
            video_path = os.path.join(output_dir, "scenes", f"scene_{idx:03d}.mp4")
            tmp_seg_dir = os.path.join(output_dir, "audio", f"segs_{idx:03d}")

            # Dán Character Block NGUYÊN VĂN của nhân vật CỦA PHIM này mà
            # scene nhắc tới (snapshot job["characters"] — không dùng thư
            # viện toàn cục). Dán SAU sanitize (sanitize chạy trong
            # build_scene_prompt) để bộ làm sạch không sửa block
            # (verbatim là yêu cầu khóa nhân vật của Tiến).
            prompt = apply_film_characters(prompt, scene, characters)
            if scene.get("setting"):
                prompt += "\nSetting: " + scene["setting"]
            if scene.get("world_description") and scene["world_description"] not in prompt:
                prompt += "\n" + scene["world_description"]
            muse_voice_direction = scene.get("muse_voice_direction")
            if scene.get("dialogue") and not muse_voice_direction:
                prompt += "\nSpoken dialogue, match lip movement verbatim:\n" + scene["dialogue"]

            if prompt != raw_prompt:
                scene["prompt"] = prompt

            healed_prompt = scene.get("healed_prompt")
            result["original_prompt"] = original_prompt
            result["enhanced_prompt"] = enhanced_prompt
            result["healed_prompt"] = healed_prompt
            result["used_prompt"] = prompt

        except Exception as setup_err:
            idx_val = scene.get("index") if isinstance(scene, dict) else None
            err_msg = f"Lỗi setup scene {idx_val}: {setup_err}"
            print(f"[batch_engine] {err_msg}")
            if progress_cb:
                try:
                    progress_cb(idx_val, f"❌ {err_msg[:80]}")
                except TypeError:
                    pass
            return {
                "index": idx_val,
                "status": "error",
                "video_path": None,
                "audio_path": None,
                "voiceover": scene.get("voiceover", "") if isinstance(scene, dict) else "",
                "audio_duration": 5,
                "last_frame_path": None,
                "last_frame_url": None,
                "error": err_msg,
            }

        max_attempts = 2
        tts_task = None  # khởi tạo trước vòng retry để except handler luôn cancel được (§1.10)
        browser_submission = uuid.uuid4().hex if muse_provider == "browser" else None
        browser_task_id = resume_browser_task if browser_submission else None
        for attempt in range(1, max_attempts + 1):
            try:
                # Audit #8: kiểm tra cờ hủy trước mỗi attempt — không bắt đầu
                # render cảnh mới khi job đã bị hủy.
                if cancel_event is not None and cancel_event.is_set():
                    raise asyncio.CancelledError(
                        f"[Cảnh {idx}] Job đã bị hủy trước khi render cảnh.")
                # Timing từng giai đoạn của scene (đo tốc độ render):
                # render_s = wall time của attempt (submit + poll + tải + đồng bộ),
                # poll_s = thời gian chờ API video, tts_s = thời gian sinh TTS
                # (TTS chạy song song với poll nên poll_s/tts_s chồng lấn nhau,
                # không cộng trực tiếp vào render_s).
                attempt_t0 = time.monotonic()
                tts_started = None
                tts_s = 0.0
                poll_s = 0.0
                if attempt > 1:
                    if progress_cb:
                        progress_cb(idx, f"🔄 Đang thử lại lần {attempt}/{max_attempts}...")
                    await asyncio.sleep(6 * attempt)
                else:
                    if progress_cb:
                        msg_init = "Đang gửi tới muse2api & đưa thoại vào prompt (AI Voice)..." if is_ai_voice else "Đang gửi tới muse2api & sinh TTS..."
                        progress_cb(idx, msg_init)

                # 1. Sinh TTS (Bỏ qua khi ở chế độ AI Voice)
                # Audit #9: dùng bản _with_status để biết TTS có lỗi không —
                # lỗi thì vẫn fallback im lặng nhưng phải đánh dấu scene.
                # Chồng chéo (nhóm 4): nếu có prefetch_task cho cảnh này
                # (đã chạy trong lúc cảnh trước poll / chờ chain) thì dùng
                # nó làm tts_task — KHÔNG sinh TTS lần 2; task được await
                # sau poll như thường, TTS prefetched vẫn chồng lấn poll.
                # Chỉ dùng prefetch ở attempt 1; retry attempt 2 đi nhánh
                # thường (kiểm tra file audio đã hoàn chỉnh chưa).
                tts_failed = False
                tts_error = ""
                tts_task_is_prefetch = False
                if is_ai_voice or raw_only:
                    tts_task = None
                elif prefetch_task is not None and attempt == 1:
                    tts_task = prefetch_task
                    tts_task_is_prefetch = True
                else:
                    if not await _is_complete_audio_file(audio_path):
                        if voice_segments and len(voice_segments) > 0:
                            tts_task = asyncio.create_task(
                                generate_multi_voice_tts_with_status(voice_segments, audio_path, tmp_seg_dir)
                            )
                        else:
                            tts_task = asyncio.create_task(
                                generate_tts_with_status(voiceover, scene_voice, audio_path)
                            )
                    else:
                        tts_task = None
                if tts_task is not None and not tts_task_is_prefetch:
                    tts_started = time.monotonic()

                outgoing_prompt = append_muse_speech(prompt, muse_voice_direction)
                result["used_prompt"] = outgoing_prompt
                payload = {"prompt": outgoing_prompt, "duration": duration, "size": size, "timeout": 600}
                affinity = current_muse_affinity()
                if affinity:
                    payload["affinity"] = affinity
                if ref_str:
                    if ref_str.startswith(("http://", "https://", "data:")):
                        # URL/data: passthrough, không fetch ở đây (§2.3).
                        payload["reference_image"] = ref_str
                    else:
                        # Chỉ đọc file sau khi _resolve_safe_reference() xác nhận
                        # nằm trong workspace/ (nhánh đọc đường dẫn tuyệt đối
                        # tùy ý đã bị xóa — audit §2.3).
                        safe_ref = _resolve_safe_reference(ref_str)
                        if safe_ref is not None:
                            if safe_ref.stat().st_size > MAX_REFERENCE_IMAGE_BYTES:
                                print(f"[batch_engine] Bỏ qua reference_image quá lớn "
                                      f"({safe_ref.stat().st_size} bytes): {ref_str[:80]}")
                            else:
                                m = mimetypes.guess_type(str(safe_ref))[0] or "image/jpeg"
                                with open(safe_ref, "rb") as f:
                                    payload["reference_image"] = (
                                        f"data:{m};base64,{base64.b64encode(f.read()).decode('ascii')}"
                                    )
                        else:
                            print(f"[batch_engine] Bỏ qua đường dẫn reference_image không tồn tại hoặc không hợp lệ: {ref_str[:80]}")

                if scene.get("keep_reference") and not payload.get("reference_image"):
                    raise RuntimeError("Không đọc được ảnh tham chiếu đã chọn.")
                task_id = browser_task_id
                if not task_id:
                    submit_headers = ({**headers, "Idempotency-Key": browser_submission}
                                      if browser_submission else headers)
                    res = await client.post(
                        f"{base_url}/v1/videos", json=payload, headers=submit_headers, timeout=60.0,
                    )
                    res.raise_for_status()
                    try:
                        task_id = res.json().get("id", "")
                    except ValueError as json_err:
                        raise RuntimeError(
                            f"Muse2API trả về nội dung không phải JSON (HTTP {res.status_code}): {json_err}"
                        ) from json_err
                    if not task_id:
                        raise ValueError("Muse2API không trả về task_id hợp lệ")
                    if browser_submission:
                        browser_task_id = task_id
                        if on_browser_submit:
                            on_browser_submit(task_id)

                if progress_cb:
                    progress_cb(idx, f"⏳ Task ID: {task_id[:12]}... đang render")

                # 2. Poll kết quả
                _poll_t0 = time.monotonic()
                video_url = await poll_video_task(
                    client, task_id, base_url, headers, idx, progress_cb,
                    cancel_event=cancel_event,
                    **({"browser_task": True} if browser_submission else {}),
                )
                poll_s += time.monotonic() - _poll_t0

                if tts_task:
                    if tts_task_is_prefetch:
                        # Prefetch đã sinh TTS từ trước (trong lúc cảnh trước
                        # poll / chờ chain): lấy kết quả + tts_s thật của nó
                        # để job["timing"] vẫn cộng đúng (tts_s prefetched
                        # chồng lấn với poll_s như quy ước cũ).
                        _pref = None
                        try:
                            _pref = await tts_task
                        except asyncio.CancelledError:
                            if cancel_event is not None and cancel_event.is_set():
                                raise
                            print(f"[batch_engine Warning] Prefetch TTS scene {idx} bị hủy — sinh TTS lại.")
                        except Exception as pref_err:
                            print(f"[batch_engine Warning] Prefetch TTS scene {idx} lỗi ({pref_err}) — sinh TTS lại.")
                        if _pref is not None and _pref.get("tts_started"):
                            audio_duration = _pref.get("audio_duration") or _estimate_audio_duration(voiceover)
                            tts_failed = bool(_pref.get("tts_failed"))
                            tts_error = _pref.get("tts_error") or ""
                            tts_s = float(_pref.get("tts_s") or 0.0)
                        elif _pref is not None:
                            # Prefetch xong nhưng không sinh TTS (audio đã có
                            # sẵn từ trước): dùng nhánh ước lượng như khi
                            # tts_task None.
                            audio_duration = _estimate_audio_duration(voiceover)
                        else:
                            # Prefetch chết giữa chừng (hiếm): sinh TTS lại
                            # ngay tại đây — nối tiếp, không retry prefetch.
                            _retry_t0 = time.monotonic()
                            if voice_segments and len(voice_segments) > 0:
                                audio_duration, tts_failed, tts_error = await generate_multi_voice_tts_with_status(
                                    voice_segments, audio_path, tmp_seg_dir
                                )
                            else:
                                audio_duration, tts_failed, tts_error = await generate_tts_with_status(
                                    voiceover, scene_voice, audio_path
                                )
                            tts_s = time.monotonic() - _retry_t0
                    else:
                        # Audit #7: tran cho viec doi tts_task — bang tong
                        # tran cua tung segment (moi segment da co tran rieng
                        # trong generate_tts_with_status) + 120s du phong.
                        _n_seg = len(voice_segments) if voice_segments else 1
                        _tts_text_len = (
                            sum(len(s.get("text", "")) for s in voice_segments)
                            if voice_segments else len(voiceover or "")
                        )
                        _tts_await_timeout = max(
                            300.0, _n_seg * 180.0 + _tts_text_len / 5.0 * 2 + 120.0
                        )
                        try:
                            audio_duration, tts_failed, tts_error = await asyncio.wait_for(
                                tts_task, timeout=_tts_await_timeout
                            )
                        except (asyncio.TimeoutError, TimeoutError):
                            # TTS qua lau (vuot ca tran trong
                            # generate_tts_with_status): huy task, dung
                            # duration uoc luong + danh dau tts_failed de
                            # scene van done voi canh bao mat tieng.
                            tts_task.cancel()
                            audio_duration = _estimate_audio_duration(voiceover or "")
                            tts_failed = True
                            tts_error = "TTS quá thời gian chờ (timeout)"
                        if tts_started is not None:
                            tts_s = time.monotonic() - tts_started
                    if tts_failed:
                        # Audit #9: TTS lỗi -> audio im lặng, cảnh mất tiếng.
                        # Báo ngay qua progress (Monitor/log thấy liền) và
                        # đánh dấu vào result để film_pipeline cảnh báo tiếp.
                        print(f"[batch_engine Warning] TTS scene {idx} lỗi "
                              f"({tts_error[:120]}): dùng audio im lặng — cảnh sẽ không có tiếng.")
                        if progress_cb:
                            warn_msg = (f"⚠️ TTS lỗi: {tts_error[:60]} — cảnh này "
                                        f"sẽ không có tiếng (audio im lặng).")
                            try:
                                progress_cb(idx, warn_msg, {"tts_failed": True, "tts_error": tts_error})
                            except TypeError:
                                progress_cb(idx, warn_msg)
                    if audio_path and not await _is_complete_audio_file(audio_path):
                        print(f"[batch_engine Warning] TTS scene {idx} xong nhưng file audio "
                              f"không hoàn chỉnh — dùng duration ước lượng.")
                        audio_duration = _estimate_audio_duration(voiceover)
                        if not tts_failed and (voiceover or voice_segments):
                            tts_failed = True
                            tts_error = "file audio không hoàn chỉnh sau khi sinh TTS"
                else:
                    if is_ai_voice:
                        text_len = len(voiceover) if voiceover else sum(len(s.get("text", "")) for s in voice_segments)
                        audio_duration = max(float(duration), min(10.0, max(2.5, text_len / 15.0)))
                    else:
                        audio_duration = _estimate_audio_duration(voiceover)

                if progress_cb:
                    progress_cb(idx, "📥 Đang tải video về...")

                raw_video_path = os.path.join(output_dir, "scenes", f"scene_{idx:03d}_raw.mp4")
                media_headers = browser_media_headers(video_url, base_url, api_key)
                await _download_validated(
                    client, video_url, raw_video_path,
                    expected="video", max_bytes=MAX_DOWNLOAD_BYTES, timeout=300.0,
                    **({"headers": media_headers} if media_headers else {}),
                )
                if raw_only:
                    # Reviewed productions synthesize speech independently and compose after approval.
                    return {"index": idx, "status": "done", "video_path": raw_video_path, "used_prompt": prompt}

                # Bảo vệ chống video tích lũy/kéo dài: tự động cắt phần đuôi mới sinh nếu video bị dài hơn thời lượng
                expected_dur = max(float(duration), float(audio_duration or 0.0))
                try:
                    raw_dur = await get_media_duration_async(raw_video_path)
                    if raw_dur > (expected_dur + 0.3):
                        offset = max(0.0, raw_dur - expected_dur)
                        temp_raw = raw_video_path + ".trim.mp4"
                        import imageio_ffmpeg
                        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
                        await asyncio.to_thread(
                            _run_ffmpeg,
                            [ffmpeg_exe, "-y",
                             "-ss", f"{offset:.3f}",
                             "-i", raw_video_path,
                             "-t", f"{expected_dur:.3f}",
                             "-c:v", "libx264", "-preset", "fast", "-crf", "20",
                             "-pix_fmt", "yuv420p",
                             "-c:a", "aac", "-b:a", "192k",
                             temp_raw],
                            180,
                            check=True, capture_output=True)
                        if os.path.exists(temp_raw) and os.path.getsize(temp_raw) > 500:
                            os.replace(temp_raw, raw_video_path)
                except Exception as trim_err:
                    print(f"[batch_engine Warning] Trimming raw video scene {idx} failed: {trim_err}")

                # Ghép ngay audio thoại vào video cảnh để bản preview có tiếng ngay lập tức
                final_dir = os.path.join(output_dir, "final")
                os.makedirs(final_dir, exist_ok=True)
                clip_path = os.path.join(final_dir, f"clip_{idx:03d}.mp4")

                try:
                    from composer import compose_scene_video
                    if progress_cb:
                        msg_sync = "🎬 Đang chuẩn hóa âm thanh & giọng gốc AI..." if is_ai_voice else "🎬 Đang đồng bộ lời thoại & âm thanh..."
                        progress_cb(idx, msg_sync)

                    has_real_audio = bool(audio_path and os.path.exists(audio_path) and os.path.getsize(audio_path) > 500)
                    await asyncio.to_thread(
                        compose_scene_video,
                        scene_video=raw_video_path,
                        scene_audio=audio_path if has_real_audio else None,
                        output=video_path,
                        audio_duration=audio_duration,
                        target_duration=expected_dur,
                        aspect_ratio=size,
                    )
                    import shutil
                    shutil.copy2(video_path, clip_path)
                except Exception as comp_err:
                    if scene.get("require_narration"):
                        raise RuntimeError(f"Ghép lời kể vào cảnh {idx} thất bại: {comp_err}") from comp_err
                    print(f"[batch_engine Warning] Ghép âm thanh ngay cho scene {idx} thất bại: {comp_err}")
                    import shutil
                    # Fallback chỉ được copy file ĐÃ validate hợp lệ (§1.12) —
                    # không bao giờ copy file rác làm clip_path.
                    if not _is_valid_media_file(raw_video_path, ("mp4", "webm")):
                        raise RuntimeError(
                            f"Video gốc scene {idx} không hợp lệ (magic bytes/size) "
                            f"nên không thể fallback sau khi compose lỗi: {comp_err}"
                        ) from comp_err
                    if not os.path.exists(video_path):
                        shutil.copy2(raw_video_path, video_path)
                    if not os.path.exists(clip_path):
                        shutil.copy2(video_path, clip_path)

                # ── Nhóm 1 — QC kỹ thuật clip vừa render xong ──
                # Chạy sau khi compose xong (video_path là clip Monitor sẽ
                # phát). Clip không đạt chỉ gắn cờ qc_failed + lý do — KHÔNG
                # tự xóa clip, KHÔNG đổi status "done". QC lỗi công cụ thì
                # ghi qc_error và cho qua (không chặn render vì lỗi QC).
                try:
                    from qc import expected_resolution_for_size, qc_clip
                    exp_w, exp_h = expected_resolution_for_size(size)
                    qc_res = await asyncio.to_thread(
                        qc_clip,
                        video_path,
                        expected_duration=expected_dur,
                        expected_width=exp_w,
                        expected_height=exp_h,
                    )
                    result["qc"] = qc_res
                    result["qc_issues"] = list(qc_res.get("issues") or [])
                    if qc_res.get("error") and not qc_res.get("issues"):
                        result["qc_error"] = qc_res["error"]
                        print(f"[batch_engine Warning] QC scene {idx} không chạy được: {qc_res['error']}")
                    elif not qc_res.get("passed"):
                        result["qc_failed"] = True
                        print(f"[batch_engine Warning] QC scene {idx} KHÔNG ĐẠT: {'; '.join(result['qc_issues'])}")
                        if progress_cb:
                            try:
                                progress_cb(idx, f"🔍 QC không đạt: {result['qc_issues'][0][:80] if result['qc_issues'] else ''}",
                                            {"qc_failed": True, "qc_issues": result["qc_issues"], "qc": qc_res})
                            except TypeError:
                                pass
                except Exception as qc_err:
                    result["qc_error"] = str(qc_err)
                    print(f"[batch_engine Warning] QC scene {idx} lỗi ngoài dự kiến (bỏ qua): {qc_err}")

                # 3. Trích xuất khung hình cuối cùng (Last Frame Extraction)
                last_frame_path = os.path.join(output_dir, "scenes", f"scene_{idx:03d}_last_frame.jpg")
                extracted_frame = await asyncio.to_thread(
                    extract_last_frame, video_path, last_frame_path
                )
                job_id = os.path.basename(output_dir)
                last_frame_url = f"/api/jobs/{job_id}/last-frame/{idx}" if extracted_frame else None

                full_voiceover = voiceover
                if voice_segments:
                    full_voiceover = " | ".join(
                        f"{seg.get('character', '')}: {seg.get('text', '')}" if seg.get('character') else seg.get('text', '')
                        for seg in voice_segments
                    )

                result.update(
                    {
                        "status": "done",
                        "video_path": video_path,
                        "raw_video_path": raw_video_path,
                        "audio_path": audio_path,
                        "audio_duration": audio_duration,
                        "voiceover": full_voiceover,
                        "last_frame_path": extracted_frame,
                        "last_frame_url": last_frame_url,
                        "error": None,
                        "tts_failed": tts_failed,
                        "tts_error": tts_error or None,
                        "prefetched": _prefetched is not None,
                        # Nhóm 1: QC + compliance đã ghi ở trên, giữ nguyên
                        # trong result để film_pipeline/Monitor thấy được.
                        "qc_failed": bool(result.get("qc_failed")),
                        "qc_issues": list(result.get("qc_issues") or []),
                        "qc": result.get("qc"),
                        "used_compliance": bool(result.get("used_compliance")),
                        "compliance_failed": bool(result.get("compliance_failed")),
                        "timing": {
                            "render_s": round(time.monotonic() - attempt_t0, 3),
                            "poll_s": round(poll_s, 3),
                            "tts_s": round(tts_s, 3),
                        },
                    }
                )

                if progress_cb:
                    extra_data = {
                        "status": "done",
                        "video_url": f"/api/jobs/{job_id}/scenes/{idx}/video",
                        "last_frame_url": last_frame_url,
                        "prompt": scene.get("prompt", ""),
                        "voiceover": full_voiceover,
                        "error": None,
                        "tts_failed": tts_failed,
                        "tts_error": tts_error or None,
                        "qc_failed": bool(result.get("qc_failed")),
                        "qc_issues": list(result.get("qc_issues") or []),
                        "qc": result.get("qc"),
                        "used_compliance": bool(result.get("used_compliance")),
                        "compliance_failed": bool(result.get("compliance_failed")),
                    }
                    if tts_failed:
                        msg_text = "✅ Hoàn thành ⚠️ TTS lỗi — cảnh mất tiếng (audio im lặng)"
                    elif result.get("qc_failed"):
                        msg_text = "✅ Hoàn thành 🔍 QC không đạt — xem chi tiết trong thẻ cảnh"
                    else:
                        msg_text = "✅ Hoàn thành (Đã trích xuất Last Frame)" if extracted_frame else "✅ Hoàn thành!"
                    try:
                        progress_cb(idx, msg_text, extra_data)
                    except TypeError:
                        progress_cb(idx, msg_text)
                break

            except asyncio.CancelledError:
                if tts_task is not None and not tts_task.done():
                    tts_task.cancel()
                    try:
                        await tts_task
                    except (asyncio.CancelledError, Exception):
                        pass
                raise
            except Exception as e:
                # Task TTS nền không được để rò rỉ: cancel + await trong mọi
                # nhánh lỗi để nó không ghi đè file khi retry (§1.10).
                if tts_task is not None and not tts_task.done():
                    tts_task.cancel()
                    try:
                        await tts_task
                    except (asyncio.CancelledError, Exception):
                        pass
                clean_err = str(e).replace('\n', ' ')
                if "Server disconnected" in clean_err or "Connection reset" in clean_err:
                    clean_err = "Mất kết nối tạm thời với server Muse"

                # Lỗi xác thực nghiêm trọng: dừng ngay
                if "401" in clean_err or "Unauthorized" in clean_err or "Forbidden" in clean_err:
                    result["status"] = "error"
                    result["error"] = "Lỗi xác thực API Key với Muse2API"
                    if progress_cb:
                        progress_cb(idx, "❌ Lỗi xác thực API Key")
                    break

                # Nhận diện nếu Muse AI từ chối nội dung
                is_prompt_refusal = any(k in clean_err for k in [
                    "模型未生成媒体", "仅返回文本", "没法直接生成", "做不了", 
                    "抱歉", "换个方向", "不带血腥", "去掉", "换个思路", "无法直接生成", "policy"
                ])

                # Nhận diện lỗi tải trang hoặc mạng bận tạm thời của muse.ai
                is_transient_error = (bool(browser_submission) and isinstance(e, httpx.TransportError)) or any(k in clean_err for k in [
                    "页面加载超时", "timeout", "timed out", "502", "503", "504", 
                    "Mất kết nối", "Connection reset", "aborted", "10053"
                ])

                # Nếu bị lỗi ở lần 1, thử lại ĐÚNG 1 LẦN sau khoảng nghỉ
                if attempt == 1:
                    if is_prompt_refusal:
                        # Nhóm 1 — retry compliance: ưu tiên compliance_prompt
                        # của shot (nếu có) thay vì tự sanitize. Chỉ 1 lần duy
                        # nhất; lần 2 mà vẫn bị từ chối thì dừng (nhánh dưới).
                        if compliance_prompt and compliance_prompt != prompt.strip() and not compliance_tried:
                            compliance_tried = True
                            result["used_compliance"] = True
                            prompt = compliance_prompt
                            scene["prompt"] = compliance_prompt
                            result["compliance_prompt_used"] = compliance_prompt
                            if browser_submission:
                                browser_submission, browser_task_id = uuid.uuid4().hex, None
                            msg_retry = (f"🛡️ Cảnh {idx}: prompt gốc bị từ chối — "
                                         f"thử lại ĐÚNG 1 lần bằng compliance_prompt (lần 2/2)...")
                            print(f"[batch_engine] {msg_retry}")
                            if progress_cb:
                                progress_cb(idx, msg_retry)
                            continue
                        healed_prompt = sanitize_prompt_heuristics(prompt, clean_err, aggressive=True)
                        if healed_prompt != prompt:
                            prompt = healed_prompt
                            scene["prompt"] = healed_prompt
                            result["revised_prompt"] = healed_prompt
                            if browser_submission:
                                browser_submission, browser_task_id = uuid.uuid4().hex, None
                            if progress_cb:
                                progress_cb(idx, "✨ Thử lại lần 2 với prompt an toàn...")
                            continue
                    elif is_transient_error:
                        if progress_cb:
                            progress_cb(idx, "⏳ Muse2API đang bận tải trang, tự động thử lại lần 2...")
                        await asyncio.sleep(8)
                        continue

                # Đã thử hết số lần hoặc lỗi không thể khắc phục -> DỪNG NGAY
                # (không retry prompt gốc, không retry lần 2).
                result["status"] = "error"
                result["error"] = clean_err
                result["prompt"] = prompt
                if is_prompt_refusal and result.get("used_compliance"):
                    # Lần 2 đã dùng compliance_prompt mà vẫn bị từ chối:
                    # ghi rõ để Monitor/log nói đúng, không thử nữa.
                    result["compliance_failed"] = True
                    result["error"] = (
                        "Cả prompt gốc và compliance_prompt đều bị từ chối: " + clean_err
                    )
                if is_prompt_refusal:
                    result["suggested_prompt"] = sanitize_prompt_heuristics(prompt, clean_err, aggressive=True)
                if progress_cb:
                    # Nhóm 1: báo rõ compliance đã thử/không đạt qua extra để
                    # Monitor hiện badge; msg lỗi dùng result["error"] (đã ghi
                    # rõ "cả prompt gốc và compliance đều bị từ chối" nếu có).
                    final_err = result.get("error") or clean_err
                    err_extra = {
                        "status": "error",
                        "error": final_err,
                        "prompt": prompt,
                        "suggested_prompt": result.get("suggested_prompt", ""),
                        "is_refusal": is_prompt_refusal,
                        "used_compliance": bool(result.get("used_compliance")),
                        "compliance_failed": bool(result.get("compliance_failed")),
                    }
                    try:
                        progress_cb(idx, f"❌ Thất bại: {final_err[:60]}", err_extra)
                    except TypeError:
                        progress_cb(idx, f"❌ Thất bại: {final_err[:60]}")
                break

        return result


def summarize_batch_timing(results: List[Dict[str, Any]], wall_s: float) -> Dict[str, float]:
    """Gộp timing từng scene thành timing của cả batch.
    - render_s: wall time toàn bộ run_batch (submit + poll + tải + đồng bộ).
    - poll_s / tts_s: TỔNG thời gian chờ API / sinh TTS của các scene.
      Hai số này chồng lấn nhau (TTS chạy song song với poll) và ở chế độ
      song song còn chồng lấn giữa các scene — nên poll_s/tts_s có thể lớn
      hơn render_s; chúng dùng để soi bottleneck, KHÔNG cộng vào total.
      Từ nhóm 4 (chồng chéo): tts_s gồm cả TTS prefetched — TTS của cảnh
      N+1 sinh trong lúc cảnh N đang poll / chờ chain, nên tts_s càng
      chồng lấn với poll_s của cảnh trước; quy ước cộng dồn giữ nguyên.
    - compose_s / total_s: do film_pipeline điền sau (ghép + tổng pipeline).
    Scene nào thiếu timing (lỗi setup, job cũ) thì tính là 0.
    """
    def _t(r: Dict[str, Any], key: str) -> float:
        try:
            return float((r.get("timing") or {}).get(key, 0) or 0)
        except (TypeError, ValueError):
            return 0.0

    return {
        "render_s": round(wall_s, 3),
        "poll_s": round(sum(_t(r, "poll_s") for r in results), 3),
        "tts_s": round(sum(_t(r, "tts_s") for r in results), 3),
        "compose_s": 0.0,
        "total_s": 0.0,
    }


def _cancelled_result(scene: Any) -> Dict[str, Any]:
    """Kết quả giả cho 1 cảnh chưa kịp render vì job bị hủy (audit #8)."""
    idx = scene.get("index") if isinstance(scene, dict) else None
    return {
        "index": idx,
        "status": "cancelled",
        "error": "Job đã bị hủy bởi người dùng.",
        "video_path": None,
        "audio_path": None,
        "voiceover": scene.get("voiceover", "") if isinstance(scene, dict) else "",
        "audio_duration": int(scene.get("duration", 5)) if isinstance(scene, dict) else 5,
    }


async def run_batch(
    scenes: List[Dict[str, Any]],
    base_url: str,
    api_key: str,
    output_dir: str,
    voice: str = "vi-VN-HoaiMyNeural",
    max_concurrent: int = 6,
    progress_cb: Optional[Callable] = None,
    chain_mode: str = "none",
    chain_fallback_mode: str = "independent",
    style_locks: Optional[Dict[str, str]] = None,
    start_scene_idx: int = 1,
    voice_mode: str = "tts",
    timing: Optional[Dict[str, float]] = None,
    cancel_event: Optional[asyncio.Event] = None,
    characters: Optional[List[Dict[str, Any]]] = None,
    muse_provider: str = "muse2api",
) -> List[Dict[str, Any]]:
    """
    Chạy hàng loạt tất cả các cảnh với hỗ trợ kỹ thuật First/Last Frame Chaining & Fallback:
    - chain_mode == 'sequential': Chạy theo chuỗi nối tiếp.
    - chain_mode == 'none': Chạy song song (nếu cảnh nào có chain_from_previous=True thì đợi cảnh trước).
    - chain_fallback_mode: 'independent' (render độc lập), 'fallback_image' (dùng keyframe), 'stop' (tạm dừng).
    - start_scene_idx: Cho phép chạy lại từ cảnh N mà không làm mất cảnh 1..N-1 đã hoàn thành.
    - timing: dict tùy chọn — run_batch điền timing từng giai đoạn vào đó
      (render_s/poll_s/tts_s; compose_s/total_s do film_pipeline điền sau).
    - cancel_event: asyncio.Event được set khi người dùng hủy job (audit #8).
      run_batch kiểm tra trước mỗi cảnh + trong vòng poll từng cảnh
      (qua process_scene/poll_video_task); cảnh chưa render trả về
      status "cancelled" thay vì chạy tiếp. GIỚI HẠN: ffmpeg đồng bộ chạy
      trong asyncio.to_thread (ghép clip/last frame) không bị giết khi
      cancel — cảnh đang chạy sẽ xong bước đó rồi mới dừng hẳn.
    Chồng chéo pipeline (nhóm 4) — prefetch_scene():
    - sequential: trong lúc cảnh N poll video thì prompt + TTS của cảnh
      N+1 được chuẩn bị song song; cảnh N+1 vẫn chỉ render SAU KHI có
      last frame của cảnh N (reference_image gán sau khi N xong) nên
      chain không bao giờ bị phá — chỉ chồng chéo phần chuẩn bị/TTS.
    - none/parallel: mỗi worker prefetch prompt + TTS của chính nó ngay
      từ đầu, chồng lên stagger sleep và lúc chờ chain_from_previous.
    - Prefetch KHÔNG gọi API video, KHÔNG đụng reference_image/last
      frame, KHÔNG render sớm; TTS mỗi cảnh chỉ sinh đúng 1 lần và
      tts_s của nó vẫn được cộng vào timing (xem summarize_batch_timing).
    - characters: snapshot nhân vật CỦA PHIM này (job["characters"], PR #8).
      Scene nhắc tên nhân vật nào thì process_scene dán Character Block
      nguyên văn của đúng nhân vật đó vào prompt — không dùng thư viện
      toàn cục _characters.json.
    """
    batch_t0 = time.monotonic()

    def _finish(res: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        if timing is not None:
            timing.update(summarize_batch_timing(res, time.monotonic() - batch_t0))
        return res

    os.makedirs(os.path.join(output_dir, "audio"), exist_ok=True)
    os.makedirs(os.path.join(output_dir, "scenes"), exist_ok=True)
    os.makedirs(os.path.join(output_dir, "final"), exist_ok=True)

    # Audit #8: job đã bị hủy trước khi batch bắt đầu -> không gọi API nữa.
    if cancel_event is not None and cancel_event.is_set():
        return _finish([_cancelled_result(s) for s in scenes])

    sem = asyncio.Semaphore(max_concurrent)
    sorted_scenes = sorted(
        scenes, key=lambda x: x.get("index", 0) if isinstance(x, dict) else 0
    )

    for scene in sorted_scenes:
        if scene.get("characters") or scene.get("dialogue"):
            _, segments = resolve_scene_cast(scene, characters or [])
            if segments:
                scene["voice_segments"] = segments
                scene["voiceover"] = " ".join(item["text"] for item in segments)
    async with httpx.AsyncClient(follow_redirects=True) as client:
        # Pre-check health của base_url trước khi bắn batch (§1.11):
        # healthz trả non-200 thì DỪNG batch với lỗi rõ ràng thay vì chạy tiếp.
        def _health_error_results(detail: str) -> List[Dict[str, Any]]:
            return [
                {
                    "index": s["index"],
                    "status": "error",
                    "error": detail,
                    "video_path": None,
                    "audio_path": None,
                    "voiceover": s.get("voiceover", ""),
                    "audio_duration": int(s.get("duration", 5)),
                }
                for s in scenes
            ]

        browser_mode = muse_provider == "browser"
        provider_name = "Muse Browser" if browser_mode else "Muse2API"
        health_ok = False
        health_err = f"Không thể kết nối tới {provider_name} tại {base_url}. Vui lòng kiểm tra server."
        health_paths = ("/admin/accounts",) if browser_mode else ("/healthz", "/admin/status")
        health_kwargs = {"headers": {"Authorization": f"Bearer {api_key}"}} if browser_mode else {}
        for health_path in health_paths:
            try:
                r = await client.get(f"{base_url}{health_path}", timeout=5.0, **health_kwargs)
                if browser_mode and r.status_code == 200:
                    state = r.json()
                    health_ok = state.get("ready") is True
                    health_err = state.get("error") or "Muse Browser chưa sẵn sàng. Kiểm tra tab Muse trong Chrome."
                    break
            except Exception as exc:
                health_err = (
                    f"Không thể kết nối tới {provider_name} tại {base_url} ({exc}). "
                    "Vui lòng kiểm tra server."
                )
                continue
            if r.status_code == 200:
                health_ok = True
                break
            health_err = (
                f"{provider_name} health-check trả về HTTP {r.status_code} ({health_path}) "
                "— dừng batch, không render tiếp."
            )
        if not health_ok:
            return _finish(_health_error_results(health_err))

        # ── Kỹ thuật Chaining: Tuần tự toàn bộ phim (Seamless Sequential Chaining) ──
        # Chồng chéo (nhóm 4): trong lúc cảnh N chờ API video (poll) thì
        # prefetch_scene() chuẩn bị prompt + TTS cho cảnh N+1 — TTS/ghép
        # hậu kỳ của cảnh đã xong không bị chặn bởi poll. Prefetch KHÔNG
        # gọi API video, KHÔNG đụng reference_image, nên chain vẫn đúng:
        # cảnh N+1 chỉ bắt đầu render SAU KHI có last frame của cảnh N
        # (reference_image được gán ngay dưới đây, sau khi N xong).
        if chain_mode == "sequential":
            results = []
            prev_last_frame = None
            pending_prefetch: Dict[int, asyncio.Task] = {}

            async def _cancel_pending_prefetch() -> None:
                for t in list(pending_prefetch.values()):
                    if not t.done():
                        t.cancel()
                if pending_prefetch:
                    await asyncio.gather(*pending_prefetch.values(), return_exceptions=True)
                pending_prefetch.clear()

            for si, s in enumerate(sorted_scenes):
                idx = s["index"]
                # Audit #8: dừng trước mỗi cảnh khi job đã bị hủy; các cảnh
                # còn lại trả về status "cancelled" thay vì render tiếp.
                if cancel_event is not None and cancel_event.is_set():
                    await _cancel_pending_prefetch()
                    results.extend(_cancelled_result(x) for x in sorted_scenes[si:])
                    break
                # Prefetch cảnh kế (N+1) TRƯỚC khi render cảnh N: prompt +
                # TTS của N+1 chạy song song với poll video của N.
                if si + 1 < len(sorted_scenes):
                    nxt = sorted_scenes[si + 1]
                    nxt_idx = nxt.get("index")
                    if (
                        nxt_idx is not None
                        and nxt_idx not in pending_prefetch
                        and not (nxt_idx < start_scene_idx and nxt.get("status") == "done" and nxt.get("video_path"))
                    ):
                        pending_prefetch[nxt_idx] = asyncio.create_task(
                            prefetch_scene(nxt, output_dir, voice, style_locks=style_locks,
                                           voice_mode=voice_mode, cancel_event=cancel_event, characters=characters)
                        )
                pf_task = pending_prefetch.pop(idx, None)
                if idx < start_scene_idx and s.get("status") == "done" and s.get("video_path"):
                    if pf_task is not None and not pf_task.done():
                        pf_task.cancel()
                        await asyncio.gather(pf_task, return_exceptions=True)
                    results.append(s)
                    if s.get("last_frame_path"):
                        prev_last_frame = s["last_frame_path"]
                    continue

                # Neo lại nhân vật định kỳ (Đồng nhất tối đa): cứ mỗi
                # CONSISTENCY_ANCHOR_EVERY scene thì ưu tiên ảnh nhân vật /
                # keyframe của chính scene đó thay cho prev_last_frame để
                # reset drift tích lũy. Không có ảnh neo thì giữ nguyên
                # Last Frame (không crash, không đổi hành vi).
                previous = next((p for p in sorted_scenes if p["index"] == idx - 1), None)
                try:
                    ref, source = opening_reference(s, previous, prev_last_frame, consistency_anchor_reference(s), chain_fallback_mode)
                except ValueError as failure:
                    if pf_task is not None:
                        pf_task.cancel()
                        await asyncio.gather(pf_task, return_exceptions=True)
                    await _cancel_pending_prefetch()
                    for pending in sorted_scenes:
                        if pending["index"] >= idx:
                            results.append({"index":pending["index"], "status":"error", "error":str(failure), "video_path":None})
                    break
                s["reference_image"] = ref
                if progress_cb:
                    progress_cb(idx, f"Ảnh nối cảnh {idx}: {source}")

                try:
                    res = await process_scene(
                        client, s, sem, base_url, api_key,
                        output_dir, voice, progress_cb, style_locks=style_locks,
                        voice_mode=voice_mode, cancel_event=cancel_event,
                        prefetch_task=pf_task,
                        characters=characters,
                        muse_provider=muse_provider,
                    )
                except asyncio.CancelledError:
                    # Hủy là hủy thật (audit #8): dọn luôn task prefetch
                    # của cảnh kế để không sinh TTS / giữ task rò rỉ.
                    await _cancel_pending_prefetch()
                    raise
                except Exception as seq_err:
                    # Sequential mode cũng không sập batch vì 1 scene lỗi (§1.9).
                    res = {
                        "index": s.get("index"),
                        "status": "error",
                        "error": f"Lỗi scene {s.get('index')}: {seq_err}",
                        "video_path": None,
                        "audio_path": None,
                        "voiceover": s.get("voiceover", ""),
                    }
                res["reference_source"] = source
                res["transition_out"] = s.get("transition_out")
                results.append(res)
                if res.get("status") == "done" and res.get("last_frame_path") and not res.get("qc_failed"):
                    prev_last_frame = res["last_frame_path"]
                else:
                    prev_last_frame = None
            results.sort(key=lambda x: x.get("index") if isinstance(x.get("index"), int) else -1)
            return _finish(results)

        # ── Kỹ thuật Chaining theo từng phân cảnh (Selective Chaining with Async Events) ──
        done_events: Dict[int, asyncio.Event] = {s["index"]: asyncio.Event() for s in sorted_scenes}
        results_map: Dict[int, Dict[str, Any]] = {}

        # Khởi tạo trạng thái cho các cảnh trước start_scene_idx đã xong
        for s in sorted_scenes:
            idx = s["index"]
            if idx < start_scene_idx and s.get("status") == "done" and s.get("video_path"):
                results_map[idx] = s
                done_events[idx].set()

        async def worker_with_chain(s: Dict[str, Any], order_idx: int):
            idx = s["index"]
            if idx < start_scene_idx and s.get("status") == "done" and s.get("video_path"):
                return s
            # Chồng chéo (nhóm 4): prefetch prompt + TTS cho chính cảnh này
            # ngay từ đầu worker — chạy song song với stagger sleep và với
            # lúc chờ chain_from_previous (cảnh trước chưa xong). Prefetch
            # KHÔNG gọi API video, KHÔNG đụng reference_image nên chain
            # vẫn đúng: render chỉ bắt đầu sau khi nhận last frame trước.
            pf_task = asyncio.create_task(
                prefetch_scene(s, output_dir, voice, style_locks=style_locks,
                               voice_mode=voice_mode, cancel_event=cancel_event, characters=characters)
            )
            try:
                return await _worker_with_chain_inner(s, order_idx, pf_task)
            finally:
                # Worker xong (hoặc lỗi / hủy / timeout chain) mà prefetch
                # chưa được process_scene dùng thì dọn — không rò rỉ task.
                if not pf_task.done():
                    pf_task.cancel()
                    await asyncio.gather(pf_task, return_exceptions=True)

        async def _worker_with_chain_inner(s: Dict[str, Any], order_idx: int, pf_task):
            idx = s["index"]
            if idx < start_scene_idx and s.get("status") == "done" and s.get("video_path"):
                return s

            # Giãn cách nhẹ (staggered launch) 1.5s giữa các cảnh để tránh sốc tải đồng thời lên Chrome CDP / muse.ai
            if not s.get("chain_from_previous") and order_idx > 0:
                stagger = min(order_idx * 1.5, 6.0)
                await asyncio.sleep(stagger)

            # Nếu cảnh này yêu cầu nối tiếp cảnh trước đó
            if s.get("chain_from_previous") and (idx - 1) in done_events:
                if progress_cb:
                    progress_cb(idx, f"⏳ Đang đợi Cảnh {idx-1} hoàn thành để lấy khung hình cuối...")
                try:
                    # §1.9: chờ có timeout — event không được set thì lỗi scene
                    # thay vì treo chain vĩnh viễn.
                    await asyncio.wait_for(done_events[idx - 1].wait(), timeout=CHAIN_WAIT_TIMEOUT)
                except asyncio.TimeoutError:
                    err_msg = (f"Cảnh {idx-1} không hoàn thành sau {int(CHAIN_WAIT_TIMEOUT / 60)} phút "
                               f"chờ chaining — Cảnh {idx} lỗi timeout.")
                    if progress_cb:
                        progress_cb(idx, f"⛔ {err_msg}")
                    res = {
                        "index": idx,
                        "status": "error",
                        "error": err_msg,
                        "prompt": s.get("prompt"),
                        "video_path": None,
                        "audio_path": None,
                        "voiceover": s.get("voiceover", ""),
                    }
                    results_map[idx] = res
                    done_events[idx].set()
                    return res
                prev_res = results_map.get(idx - 1)
                previous = sorted_scenes[order_idx - 1] if order_idx else None
                last = prev_res.get("last_frame_path") if prev_res and not prev_res.get("qc_failed") else None
                try:
                    ref, source = opening_reference(s, previous, last, consistency_anchor_reference(s), chain_fallback_mode)
                    s["reference_image"] = ref
                    if progress_cb:
                        progress_cb(idx, f"Ảnh nối cảnh {idx}: {source}")
                except ValueError as failure:
                    res = {"index":idx, "status":"error", "error":str(failure), "video_path":None,
                           "audio_path":None, "voiceover":s.get("voiceover","")}
                    results_map[idx] = res
                    done_events[idx].set()
                    return res

            try:
                # Audit #8: không bắt đầu render cảnh mới khi job đã bị hủy
                # (kiểm tra sau cả lúc chờ chain + stagger).
                if cancel_event is not None and cancel_event.is_set():
                    res = _cancelled_result(s)
                    results_map[idx] = res
                    done_events[idx].set()
                    return res
                res = await process_scene(
                    client, s, sem, base_url, api_key,
                    output_dir, voice, progress_cb, style_locks=style_locks,
                    voice_mode=voice_mode, cancel_event=cancel_event,
                    prefetch_task=pf_task,
                    characters=characters,
                    muse_provider=muse_provider,
                )
            except asyncio.CancelledError:
                raise
            except Exception as worker_err:
                # 1 worker lỗi không được sập cả batch (§1.9): ghi lỗi scene.
                res = {
                    "index": idx,
                    "status": "error",
                    "error": f"Lỗi worker cảnh {idx}: {worker_err}",
                    "prompt": s.get("prompt"),
                    "video_path": None,
                    "audio_path": None,
                    "voiceover": s.get("voiceover", ""),
                }
            finally:
                # Luôn set event để cảnh chain sau không treo (§1.9).
                done_events[idx].set()
            res["transition_out"] = s.get("transition_out")
            results_map[idx] = res
            return res

        tasks = [worker_with_chain(s, oi) for oi, s in enumerate(sorted_scenes)]
        # §1.9: return_exceptions=True — 1 scene lỗi không sập cả batch.
        gathered = await asyncio.gather(*tasks, return_exceptions=True)
        results = []
        for scene_obj, item in zip(sorted_scenes, gathered):
            if isinstance(item, dict):
                results.append(item)
            elif isinstance(item, asyncio.CancelledError):
                # Audit #8: worker bị hủy giữa chừng -> cảnh "cancelled"
                # (không phải "error") để film_pipeline nhận diện và dừng.
                results.append(_cancelled_result(scene_obj))
            else:  # BaseException lọt qua (vd CancelledError được gather bọc)
                results.append({
                    "index": scene_obj["index"],
                    "status": "error",
                    "error": f"Lỗi worker cảnh {scene_obj['index']}: {item!r}",
                    "video_path": None,
                    "audio_path": None,
                    "voiceover": scene_obj.get("voiceover", ""),
                })

    # Sắp xếp đúng thứ tự
    results.sort(key=lambda x: x.get("index") if isinstance(x.get("index"), int) else -1)
    return _finish(results)

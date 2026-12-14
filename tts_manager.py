"""
tts_manager.py - Unified Multi-Engine TTS Manager for AI Movie Studio
Supports:
1. VieNeu-TTS (On-device neural Vietnamese TTS with instant voice cloning, ONNX/CPU)
   Repository: https://github.com/pnnbao97/VieNeu-TTS
2. OmniVoice (k2-fsa massively multilingual >600 languages with voice design & zero-shot cloning)
   Repository: https://github.com/k2-fsa/OmniVoice
3. Microsoft Edge-TTS (Multi-language cloud neural TTS fallback)
4. AI Native Voice (Muse AI direct prompt dialogue synthesis)
"""

import os
import re
import sys
import asyncio
import json
import time
import tempfile
import threading
import subprocess
import logging
from pathlib import Path
from typing import Optional, Dict, Any, List

import imageio_ffmpeg
import studio_resources

# Setup pydub ffmpeg path safely to prevent warnings
try:
    import pydub
    pydub.AudioSegment.converter = imageio_ffmpeg.get_ffmpeg_exe()
except Exception:
    pass

logger = logging.getLogger("TTSManager")
logging.basicConfig(level=logging.INFO)

FFMPEG_EXE = imageio_ffmpeg.get_ffmpeg_exe()


def get_media_duration(file_path: str) -> float:
    """Lấy thời lượng file audio/video bằng ffmpeg."""
    if not os.path.exists(file_path):
        return 0.0
    try:
        cmd = [FFMPEG_EXE, "-i", file_path]
        proc = subprocess.run(cmd, stderr=subprocess.PIPE, stdout=subprocess.PIPE, text=True, errors="replace", timeout=30)
        m = re.search(r"Duration:\s*(\d+):(\d+):([\d\.]+)", proc.stderr)
        if m:
            return float(m.group(1)) * 3600 + float(m.group(2)) * 60 + float(m.group(3))
    except Exception as exc:
        logger.warning(f"Error checking duration for {file_path}: {exc}")
    return 3.0


def _voice_gender_tokens(voice: str) -> List[str]:
    """Tách voice key thành token chữ thường (tách cả camelCase / _ / - / :).

    Dùng để suy luận giới tính mà KHÔNG dùng substring 'nam'/'male' thô —
    substring sẽ nhận nhầm ('female' chứa 'male', 'NamMinh' chứa 'nam'...).
    """
    parts = re.findall(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+", voice or "")
    return [p.lower() for p in parts]


def _is_male_voice(voice: str) -> bool:
    """True nếu voice key chỉ rõ giọng nam (theo token, không substring).

    Ưu tiên tra config: VieNeu/OmniVoice/Edge đều có trường gender.
    """
    v = (voice or "").strip()
    for cfg in VIENEU_VOICES_CONFIG:
        if cfg["id"].lower() == v.lower() or cfg["preset"].lower() == v.replace("vieneu:", "").strip().lower():
            return cfg.get("gender") == "male"
    for cfg in OMNIVOICE_VOICES_CONFIG:
        if cfg["id"].lower() == v.lower():
            return cfg.get("gender") == "male"
    for cfg in EDGE_VOICES_CONFIG:
        if cfg["id"].lower() == v.lower():
            return cfg.get("gender") == "male"
    tokens = _voice_gender_tokens(v)
    if "male" in tokens or "nam" in tokens:
        return True
    if "female" in tokens or "nu" in tokens:
        return False
    return False


# ── 1. VIENEU-TTS ENGINE ────────────────────────────────────────────────────────

VIENEU_VOICES_CONFIG = [
    {"id": "vieneu:AdamBua",   "preset": "Adam bựa",   "gender": "male",   "region": "Bắc", "desc": "Nam Bắc · Hài hước, vui nhộn, meme troll", "sample_text": "Ê mấy ông giáo, hôm nay làm video gì vui vui nào!", "mode": "v3turbo"},
    {"id": "vieneu:TrucLy",    "preset": "Trúc Ly",    "gender": "female", "region": "Bắc", "desc": "Nữ Bắc · Tự nhiên, truyền cảm", "sample_text": "Xin chào, tôi là Trúc Ly, giọng đọc tự nhiên và truyền cảm của VieNeu TTS.", "mode": "v3nano"},
    {"id": "vieneu:DucTri",    "preset": "Đức Trí",    "gender": "male",   "region": "Bắc", "desc": "Nam Bắc · Kể chuyện, đọc truyện", "sample_text": "Xin chào, tôi là Đức Trí, giọng đọc truyền cảm cho phim ảnh và truyện đọc.", "mode": "v3nano"},
    {"id": "vieneu:ThienMinh", "preset": "Thiện Minh", "gender": "male",   "region": "Bắc", "desc": "Nam Bắc · Kể chuyện điện ảnh, hào hùng", "sample_text": "Chào mừng bạn đến với thế giới điện ảnh kỳ ảo của chúng tôi.", "mode": "v3turbo"},
    {"id": "vieneu:HaiDang",   "preset": "Hải Đăng",   "gender": "male",   "region": "Bắc", "desc": "Nam Bắc · Thanh lịch, tự nhiên", "sample_text": "Xin chào, tôi là Hải Đăng, giọng đọc thanh lịch và truyền cảm.", "mode": "v3turbo"},
    {"id": "vieneu:ThuyDung",  "preset": "Thùy Dung",  "gender": "female", "region": "Nam", "desc": "Nữ Nam · Tin tức, lưu loát", "sample_text": "Bản tin điện ảnh hôm nay sẽ mang đến cho quý vị những tin tức đặc sắc nhất.", "mode": "v3turbo"},
    {"id": "vieneu:QuangSon",  "preset": "Quang Sơn",  "gender": "male",   "region": "Trung", "desc": "Nam Trung · Ấm áp, mộc mạc", "sample_text": "Xin chào bà con cô bác, tôi là Quang Sơn, giọng đọc miền Trung mộc mạc.", "mode": "v3turbo"},
    {"id": "vieneu:MyDuyen",   "preset": "Mỹ Duyên",   "gender": "female", "region": "Bắc", "desc": "Nữ Bắc · Phong cách đọc truyện", "sample_text": "Xin chào, tôi là Mỹ Duyên, giọng kể chuyện truyền cảm và sâu lắng.", "mode": "v3nano"},
    {"id": "vieneu:AnhKhoi",   "preset": "Anh Khôi",   "gender": "male",   "region": "Bắc", "desc": "Nam Bắc · Kể chuyện hào hùng", "sample_text": "Xin chào, tôi là Anh Khôi, giọng đọc kể chuyện hào hùng và cuốn hút.", "mode": "v3nano"},
    {"id": "vieneu:MinhQuan",  "preset": "Minh Quân",  "gender": "male",   "region": "Bắc", "desc": "Nam Bắc · Tự nhiên, trầm ấm", "sample_text": "Xin chào, tôi là Minh Quân, giọng đọc tự nhiên và thân thiện.", "mode": "v3nano"},
    {"id": "vieneu:ManhDung",  "preset": "Mạnh Dũng",  "gender": "male",   "region": "Bắc", "desc": "Nam Bắc · Trầm ấm, chững chạc", "sample_text": "Xin chào, tôi là Mạnh Dũng, giọng đọc nam tính và chững chạc.", "mode": "v3nano"},
    {"id": "vieneu:HuuQuan",   "preset": "Hữu Quân",   "gender": "male",   "region": "Bắc", "desc": "Nam Bắc · Tin tức, phóng sự", "sample_text": "Xin chào, tôi là Hữu Quân, giọng đọc tin tức rõ ràng và dứt khoát.", "mode": "v3nano"},
    {"id": "vieneu:MaiAnh",    "preset": "Mai Anh",    "gender": "female", "region": "Bắc", "desc": "Nữ Bắc · Tin tức, thời sự", "sample_text": "Xin chào, tôi là Mai Anh, giọng đọc tin tức chuẩn và trang trọng.", "mode": "v3nano"},
    {"id": "vieneu:XuanTien",  "preset": "Xuân Tiên",  "gender": "female", "region": "Bắc", "desc": "Nữ Bắc · Phong cách tin tức", "sample_text": "Xin chào, tôi là Xuân Tiên, giọng đọc tin tức lưu loát.", "mode": "v3nano"},
    {"id": "vieneu:Adam",      "preset": "Adam",       "gender": "male",   "region": "Nam", "desc": "Nam Nam · Giọng đọc tự nhiên, hiện đại", "sample_text": "Xin chào bạn, tôi là Adam, giọng đọc miền Nam tự nhiên và hiện đại.", "mode": "v3nano"},
    {"id": "vieneu:AiHan",     "preset": "Ái Hân",     "gender": "female", "region": "Nam", "desc": "Nữ Nam · Tin tức, sinh động", "sample_text": "Xin chào bạn, tôi là Ái Hân, giọng đọc miền Nam sinh động và truyền cảm.", "mode": "v3nano"},
]

VIENEU_NAME_MAP = {
    "adambua": "Adam bựa", "adam bựa": "Adam bựa", "adam_bua": "Adam bựa", "adambựa": "Adam bựa", "bua": "Adam bựa", "bựa": "Adam bựa",
    "trucly": "Trúc Ly", "trúc ly": "Trúc Ly",
    "ductri": "Đức Trí", "đức trí": "Đức Trí",
    "thienminh": "Thiện Minh", "thiện minh": "Thiện Minh",
    "haidang": "Hải Đăng", "hải đăng": "Hải Đăng",
    "thuydung": "Thùy Dung", "thùy dung": "Thùy Dung",
    "quangson": "Quang Sơn", "quang sơn": "Quang Sơn",
    "myduyen": "Mỹ Duyên", "mỹ duyên": "Mỹ Duyên",
    "anhkhoi": "Anh Khôi", "anh khôi": "Anh Khôi",
    "minhquan": "Minh Quân", "minh quân": "Minh Quân",
    "manhdung": "Mạnh Dũng", "mạnh dũng": "Mạnh Dũng",
    "huuquan": "Hữu Quân", "hữu quân": "Hữu Quân",
    "maianh": "Mai Anh", "mai anh": "Mai Anh",
    "xuantien": "Xuân Tiên", "xuân tiên": "Xuân Tiên",
    "adam": "Adam",
    "aihan": "Ái Hân", "ái hân": "Ái Hân",
}


class VieNeuEngine:
    _nano_instance = None
    _turbo_instance = None
    # Audit §4: singleton lazy-init phải có lock — gọi qua asyncio.to_thread
    # từ nhiều worker có thể load model 2 lần (tốn RAM lớn).
    _nano_lock = threading.Lock()
    _turbo_lock = threading.Lock()

    @classmethod
    def get_nano_instance(cls):
        if cls._nano_instance is None:
            with cls._nano_lock:
                if cls._nano_instance is None:  # double-checked locking
                    try:
                        from vieneu import Vieneu
                        logger.info("Initializing VieNeu-TTS (mode='v3nano' ONNX)...")
                        cls._nano_instance = Vieneu(mode="v3nano")
                        logger.info("VieNeu-TTS (v3nano) ready.")
                    except Exception as e:
                        logger.error(f"Failed to initialize VieNeu-TTS v3nano: {e}")
                        raise
        return cls._nano_instance

    @classmethod
    def get_turbo_instance(cls):
        if cls._turbo_instance is None:
            with cls._turbo_lock:
                if cls._turbo_instance is None:  # double-checked locking
                    try:
                        from vieneu import Vieneu
                        logger.info("Initializing VieNeu-TTS (mode='v3turbo' PyTorch)...")
                        cls._turbo_instance = Vieneu(mode="v3turbo")
                        logger.info("VieNeu-TTS (v3turbo) ready.")
                    except Exception as e:
                        logger.error(f"Failed to initialize VieNeu-TTS v3turbo: {e}")
                        raise
        return cls._turbo_instance

    @classmethod
    def resolve_preset_name_and_mode(cls, voice_key: str, allow_fallback: bool = True):
        k = voice_key.replace("vieneu:", "").strip()
        normalized = k.lower()
        preset = VIENEU_NAME_MAP.get(normalized)
        mode = "v3nano"
        if not preset:
            for cfg in VIENEU_VOICES_CONFIG:
                if cfg["id"].lower() == voice_key.lower() or cfg["preset"].lower() == k.lower():
                    preset = cfg["preset"]
                    mode = cfg.get("mode", "v3nano")
                    break
        else:
            turbo_voices = {"Adam bựa", "Thiện Minh", "Hải Đăng", "Thùy Dung", "Quang Sơn"}
            mode = "v3turbo" if preset in turbo_voices else "v3nano"

        if not preset:
            # Audit §1.17: voice không nhận diện được thì KHÔNG được lặng lẽ
            # dùng giọng mặc định. Mặc định allow_fallback=True để không vỡ
            # caller cũ (chỉ log warning rõ ràng); truyền allow_fallback=False
            # để raise ValueError rõ ràng.
            # TODO: khi mọi caller đã truyền allow_fallback=False rõ ràng thì
            # đổi default thành False và bỏ nhánh fallback này.
            if not allow_fallback:
                raise ValueError(
                    f"VieNeu voice không nhận diện được: {voice_key!r}. "
                    "Các giọng hợp lệ: " + ", ".join(c["id"] for c in VIENEU_VOICES_CONFIG)
                )
            logger.warning(
                f"[VieNeu] Voice không nhận diện được: {voice_key!r} — "
                "fallback tạm sang giọng mặc định Trúc Ly (xem TODO ở resolve_preset_name_and_mode)."
            )
            preset = "Trúc Ly"
            mode = "v3nano"
        return preset, mode

    @classmethod
    def synthesize(
        cls,
        text: str,
        voice_key: str,
        output_path: str,
        ref_audio: Optional[str] = None,
        speed: float = 1.0,
        allow_fallback: bool = False,
    ) -> float:
        """Sinh audio VieNeu-TTS đồng bộ (hoặc bọc qua to_thread) và xuất ra MP3/WAV.

        allow_fallback=False (mặc định): voice không nhận diện được thì raise
        ValueError rõ ràng thay vì lặng lẽ dùng giọng mặc định (§1.17).
        """
        preset, mode = cls.resolve_preset_name_and_mode(voice_key, allow_fallback=allow_fallback)
        clean_text = text.strip() or "..."
        logger.info(f"[VieNeu] Synthesizing '{clean_text[:40]}...' with preset='{preset}', mode='{mode}'")

        try:
            engine = cls.get_turbo_instance() if mode == "v3turbo" else cls.get_nano_instance()
        except Exception as exc:
            logger.warning(f"Preferred VieNeu mode {mode} failed: {exc}. Trying fallback...")
            engine = cls.get_nano_instance() if mode == "v3turbo" else cls.get_turbo_instance()

        if ref_audio and os.path.exists(ref_audio):
            audio_data = engine.infer(text=clean_text, ref_audio=ref_audio, speed=speed)
        else:
            audio_data = engine.infer(text=clean_text, voice=preset, speed=speed)

        out_path_obj = Path(output_path)
        out_path_obj.parent.mkdir(parents=True, exist_ok=True)

        # Lưu ra file tạm WAV rồi chuyển sang output format (thường là MP3)
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp_wav:
            tmp_wav_path = tmp_wav.name

        try:
            engine.save(audio_data, tmp_wav_path)
            # Chuyển đổi định dạng nếu cần hoặc copy
            if out_path_obj.suffix.lower() == ".wav":
                import shutil
                shutil.copyfile(tmp_wav_path, output_path)
            else:
                cmd = [
                    FFMPEG_EXE, "-y",
                    "-i", tmp_wav_path,
                    "-codec:a", "libmp3lame",
                    "-qscale:a", "2",
                    output_path
                ]
                subprocess.run(cmd, check=True, capture_output=True, timeout=120)
        finally:
            if os.path.exists(tmp_wav_path):
                os.remove(tmp_wav_path)

        dur = get_media_duration(output_path)
        return dur if dur > 0.2 else max(2.0, len(clean_text) / 15.0)


# ── 2. OMNIVOICE ENGINE ─────────────────────────────────────────────────────────

OMNIVOICE_VOICES_CONFIG = [
    {
        "id": "omnivoice:vi_narrator_male",
        "label": "OmniVoice - Nam Thuyết Minh (Trầm ấm, chững chạc)",
        "gender": "male",
        "lang": "omnivoice",
        "instruct": "male, low pitch, middle-aged",
        "language": "vietnamese",
        "sample_text": "Chào mừng bạn đến với AI Movie Studio, hệ thống kiến tạo điện ảnh đa năng.",
    },
    {
        "id": "omnivoice:vi_narrator_female",
        "label": "OmniVoice - Nữ Dẫn Chuyện (Sâu lắng, truyền cảm)",
        "gender": "female",
        "lang": "omnivoice",
        "instruct": "female, moderate pitch, middle-aged",
        "language": "vietnamese",
        "sample_text": "Mỗi thước phim là một câu chuyện độc bản được kể bằng trái tim và công nghệ.",
    },
    {
        "id": "omnivoice:vi_casual_male",
        "label": "OmniVoice - Nam Tự Nhiên (Trẻ trung, hiện đại)",
        "gender": "male",
        "lang": "omnivoice",
        "instruct": "male, moderate pitch, young adult",
        "language": "vietnamese",
        "sample_text": "Chào các bạn! Hôm nay chúng ta sẽ cùng khám phá những công nghệ làm phim mới nhất.",
    },
    {
        "id": "omnivoice:vi_casual_female",
        "label": "OmniVoice - Nữ Tự Nhiên (Tươi sáng, năng động)",
        "gender": "female",
        "lang": "omnivoice",
        "instruct": "female, high pitch, young adult",
        "language": "vietnamese",
        "sample_text": "Xin chào mọi người! Cùng đồng hành và tận hưởng những khoảnh khắc tuyệt vời nhé.",
    },
    {
        "id": "omnivoice:en_cinematic_male",
        "label": "OmniVoice - English Cinematic Narrator (Deep Trailer)",
        "gender": "male",
        "lang": "omnivoice",
        "instruct": "male, very low pitch, middle-aged, american accent",
        "language": "english",
        "sample_text": "In a world reshaped by artificial intelligence, cinema enters a brand new era.",
    },
    {
        "id": "omnivoice:en_cinematic_female",
        "label": "OmniVoice - English Cinematic Narrator (British Eloquent)",
        "gender": "female",
        "lang": "omnivoice",
        "instruct": "female, moderate pitch, young adult, british accent",
        "language": "english",
        "sample_text": "Welcome to the future of creative filmmaking, powered by intelligent autonomous agents.",
    },
]


class OmniVoiceEngine:
    _instance = None
    _loading = False  # cờ thật: True trong lúc đang load model (§4)
    _lock = threading.Lock()

    @classmethod
    def get_instance(cls):
        if cls._instance is None:
            with cls._lock:
                if cls._instance is None:  # double-checked locking
                    cls._loading = True
                    try:
                        import torch
                        from omnivoice.models.omnivoice import OmniVoice
                        logger.info("Loading OmniVoice model (k2-fsa/OmniVoice on CPU)...")
                        cls._instance = OmniVoice.from_pretrained(
                            "k2-fsa/OmniVoice",
                            device_map="cpu",
                            dtype=torch.float32,
                        )
                        logger.info("OmniVoice model loaded successfully.")
                    finally:
                        cls._loading = False
        return cls._instance

    @classmethod
    def is_loading(cls) -> bool:
        """Model có đang được load bởi thread khác không."""
        return cls._loading

    @classmethod
    def is_available(cls) -> bool:
        try:
            import omnivoice
            return True
        except ImportError:
            return False

    @classmethod
    def synthesize(
        cls,
        text: str,
        voice_key: str,
        output_path: str,
        ref_audio: Optional[str] = None,
        ref_text: Optional[str] = None,
        instruct: Optional[str] = None,
        speed: float = 1.0,
    ) -> float:
        """Sinh audio bằng OmniVoice (k2-fsa/OmniVoice)."""
        import soundfile as sf
        model = cls.get_instance()

        clean_text = text.strip()
        if not clean_text:
            clean_text = "..."

        # Tìm config mặc định theo voice_key
        cfg = next((c for c in OMNIVOICE_VOICES_CONFIG if c["id"] == voice_key), None)
        lang = cfg.get("language", "vietnamese") if cfg else "vietnamese"
        final_instruct = instruct or (cfg.get("instruct") if cfg else None)

        logger.info(f"[OmniVoice] Synthesizing '{clean_text[:40]}...' lang={lang}, instruct='{final_instruct}', ref_audio={ref_audio}")

        audios = model.generate(
            text=clean_text,
            language=lang,
            instruct=final_instruct,
            ref_audio=ref_audio if (ref_audio and os.path.exists(ref_audio)) else None,
            ref_text=ref_text,
            speed=speed,
            num_step=16,
        )

        out_path_obj = Path(output_path)
        out_path_obj.parent.mkdir(parents=True, exist_ok=True)

        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp_wav:
            tmp_wav_path = tmp_wav.name

        try:
            sf.write(tmp_wav_path, audios[0], model.sampling_rate)
            if out_path_obj.suffix.lower() == ".wav":
                import shutil
                shutil.copyfile(tmp_wav_path, output_path)
            else:
                cmd = [
                    FFMPEG_EXE, "-y",
                    "-i", tmp_wav_path,
                    "-codec:a", "libmp3lame",
                    "-qscale:a", "2",
                    output_path
                ]
                subprocess.run(cmd, check=True, capture_output=True, timeout=120)
        finally:
            if os.path.exists(tmp_wav_path):
                os.remove(tmp_wav_path)

        dur = get_media_duration(output_path)
        return dur if dur > 0.2 else max(2.0, len(clean_text) / 15.0)


# ── 3. MICROSOFT EDGE-TTS & SILENT FALLBACK ────────────────────────────────────

EDGE_VOICES_CONFIG = [
    # Tiếng Việt
    {"id": "vi-VN-HoaiMyNeural",     "label": "Hoài My (Truyền cảm, tự nhiên)",   "lang": "vi", "gender": "female", "flag": "VN"},
    {"id": "vi-VN-NamMinhNeural",    "label": "Nam Minh (Trầm ấm, nội lực)",     "lang": "vi", "gender": "male",   "flag": "VN"},
    # Tiếng Anh
    {"id": "en-US-ChristopherNeural","label": "Christopher (Nam US)",             "lang": "en", "gender": "male",   "flag": "US"},
    {"id": "en-US-JennyNeural",      "label": "Jenny (Nữ US)",                   "lang": "en", "gender": "female", "flag": "US"},
    {"id": "en-US-GuyNeural",        "label": "Guy (Nam US - Hùng biện)",        "lang": "en", "gender": "male",   "flag": "US"},
    {"id": "en-US-AriaNeural",       "label": "Aria (Nữ US - Tự nhiên)",         "lang": "en", "gender": "female", "flag": "US"},
    {"id": "en-GB-RyanNeural",       "label": "Ryan (Nam UK)",                   "lang": "en", "gender": "male",   "flag": "GB"},
    {"id": "en-GB-SoniaNeural",      "label": "Sonia (Nữ UK)",                   "lang": "en", "gender": "female", "flag": "GB"},
    # Tiếng Trung
    {"id": "zh-CN-XiaoxiaoNeural",   "label": "Xiaoxiao (Nữ CN)",                "lang": "zh", "gender": "female", "flag": "CN"},
    {"id": "zh-CN-YunxiNeural",      "label": "Yunxi (Nam CN)",                  "lang": "zh", "gender": "male",   "flag": "CN"},
    # Tiếng Nhật
    {"id": "ja-JP-NanamiNeural",     "label": "Nanami (Nữ JP)",                  "lang": "ja", "gender": "female", "flag": "JP"},
    {"id": "ja-JP-KeitaNeural",      "label": "Keita (Nam JP)",                   "lang": "ja", "gender": "male",   "flag": "JP"},
    # Tiếng Hàn
    {"id": "ko-KR-SunHiNeural",      "label": "SunHi (Nữ KR)",                   "lang": "ko", "gender": "female", "flag": "KR"},
    {"id": "ko-KR-InJoonNeural",     "label": "InJoon (Nam KR)",                 "lang": "ko", "gender": "male",   "flag": "KR"},
    # Tiếng Thái
    {"id": "th-TH-PremwadeeNeural",  "label": "Premwadee (Nữ TH)",               "lang": "th", "gender": "female", "flag": "TH"},
    {"id": "th-TH-NiwatNeural",      "label": "Niwat (Nam TH)",                  "lang": "th", "gender": "male",   "flag": "TH"},
]


def _tts_timeout_for(text: str) -> float:
    """Timeout cho 1 lan goi engine TTS, tinh theo do dai text (audit #7).

    Toi thieu 60s; text dai thi them 1s cho moi 5 ky tu (toc do noi ~15 ky
    tu/s, tru hao gap 3 lan). Day la tran tren cho moi lan goi engine —
    khong bao gio de mot lan goi treo vinh vien.
    """
    return max(60.0, len((text or "").strip()) / 5.0)


def _err_str(exc: BaseException) -> str:
    """Chuoi loi doc duoc ke ca khi str(exc) rong (vd TimeoutError)."""
    return str(exc) or type(exc).__name__


def word_timings_path(audio_path: str) -> Path:
    """Đường dẫn file sidecar lưu mốc thời gian từng từ (Edge-TTS WordBoundary)."""
    return Path(f"{audio_path}.words.json")


async def synthesize_edge_tts(text: str, voice: str, output_path: str,
                              timeout: Optional[float] = None) -> float:
    """Sinh audio bằng edge_tts không đồng bộ kèm lưu mốc WordBoundary cho phụ đề Karaoke khớp từng chữ.

    timeout: tran cho lan goi stream/save (mac dinh _tts_timeout_for(text));
    het timeout thi raise TimeoutError de caller fallback / ghi tts_failed
    thay vi ket vinh vien (audit #7).
    """
    import json as _json
    import edge_tts

    clean_text = text.strip()
    estimated_dur = max(2.0, len(clean_text) / 15.0)
    communicate = edge_tts.Communicate(clean_text, voice)
    eff_timeout = timeout if timeout is not None else _tts_timeout_for(clean_text)

    async def _stream_with_words():
        words: List[Dict[str, Any]] = []
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        with open(output_path, "wb") as handle:
            async for chunk in communicate.stream():
                ctype = chunk.get("type")
                if ctype == "audio":
                    handle.write(chunk["data"])
                elif ctype == "WordBoundary":
                    offset_s = round(float(chunk.get("offset", 0)) / 1e7, 3)
                    dur_s = round(float(chunk.get("duration", 0)) / 1e7, 3)
                    word_txt = str(chunk.get("text") or "").strip()
                    if word_txt and dur_s > 0:
                        words.append({
                            "start": offset_s,
                            "end": round(offset_s + dur_s, 3),
                            "word": word_txt,
                        })
        if words:
            try:
                word_timings_path(output_path).write_text(
                    _json.dumps(words, ensure_ascii=False), encoding="utf-8"
                )
            except OSError:
                pass

    if hasattr(communicate, "stream") and callable(communicate.stream):
        await asyncio.wait_for(_stream_with_words(), timeout=eff_timeout)
    else:
        await asyncio.wait_for(communicate.save(output_path), timeout=eff_timeout)
    actual_dur = await asyncio.to_thread(get_media_duration, output_path)
    return actual_dur if actual_dur and actual_dur > 0.3 else estimated_dur


def create_silent_audio_fallback(output_path: str, duration: float = 3.0) -> Optional[float]:
    """Tạo audio im lặng dự phòng khẩn cấp để render video không bao giờ bị fail.

    Trả về duration khi ffmpeg thành công VÀ file thật sự tồn tại (size > 0);
    trả về None khi ffmpeg fail — caller KHÔNG được coi duration giả là đã
    có audio (audit §1.12). Có timeout để ffmpeg treo không treo luôn worker.
    """
    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    cmd = [
        FFMPEG_EXE, "-y",
        "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono",
        "-t", str(duration),
        "-q:a", "9",
        "-acodec", "libmp3lame",
        output_path
    ]
    try:
        subprocess.run(cmd, capture_output=True, check=True, timeout=60)
    except Exception as e:
        logger.error(f"Failed to create silent fallback audio: {e}")
        return None
    if not os.path.exists(output_path) or os.path.getsize(output_path) == 0:
        logger.error("Silent fallback audio: ffmpeg báo thành công nhưng không có file output.")
        return None
    return duration


# ── 4. UNIFIED DISPATCHER & VOICE CATALOG ─────────────────────────────────────

def list_all_voices() -> List[Dict[str, Any]]:
    """Trả về toàn bộ danh mục giọng đọc theo thứ tự danh mục trực quan."""
    voices = []

    # 1. AI Native Voice
    voices.append({
        "id": "ai_voice",
        "label": "Giọng & Âm thanh gốc AI (Muse AI tự sinh tiếng & khẩu hình trực tiếp)",
        "lang": "ai",
        "gender": "neutral",
        "flag": "AI",
        "badge": "Native AI",
    })

    # 2. VieNeu-TTS (On-device neural Vietnamese TTS)
    for v in VIENEU_VOICES_CONFIG:
        voices.append({
            "id": v["id"],
            "label": f"{v['preset']} ({v['desc']})",
            "lang": "vieneu",
            "gender": v["gender"],
            "flag": "VN",
            "region": v["region"],
            "badge": "VieNeu-TTS",
        })

    # 3. OmniVoice (Multilingual Voice Design & Zero-Shot Cloning)
    for v in OMNIVOICE_VOICES_CONFIG:
        voices.append({
            "id": v["id"],
            "label": v["label"],
            "lang": "omnivoice",
            "gender": v["gender"],
            "flag": "OMNI",
            "badge": "OmniVoice",
        })

    # 4. Microsoft Edge-TTS (Cloud Voices)
    for v in EDGE_VOICES_CONFIG:
        voices.append({
            "id": v["id"],
            "label": v["label"],
            "lang": v["lang"],
            "gender": v["gender"],
            "flag": v["flag"],
            "badge": "Edge-TTS",
        })

    return voices


async def _silent_fallback_or_raise(output_path: str, estimated_dur: float) -> float:
    """Gọi create_silent_audio_fallback qua to_thread; raise nếu ffmpeg fail."""
    fb_dur = await asyncio.to_thread(create_silent_audio_fallback, output_path, estimated_dur)
    if fb_dur is None:
        raise RuntimeError("Silent audio fallback thất bại (ffmpeg lỗi, không có file audio).")
    return fb_dur

_LOCAL_ENGINES = {VieNeuEngine.synthesize: "vieneu", OmniVoiceEngine.synthesize: "omni"}
_LOCAL_SLOT = threading.BoundedSemaphore(1)


def _local_voice_worker():
    # Receive the script via a private, inherited file handle, never in argv.
    request = json.loads(sys.stdin.buffer.read())
    engine = {"vieneu": VieNeuEngine, "omni": OmniVoiceEngine}[request["engine"]]
    if not engine.synthesize(**request["options"]):
        raise RuntimeError("Không tạo được giọng đọc")


async def _isolated_voice(name, output_path, timeout, **kwargs):
    """A timed-out model must release memory before another model starts."""
    output = Path(output_path).resolve()
    deadline = time.monotonic() + timeout
    while not _LOCAL_SLOT.acquire(blocking=False):
        if time.monotonic() >= deadline:
            raise asyncio.TimeoutError("Đang chờ bộ tổng hợp giọng đọc")
        await asyncio.sleep(.05)
    try:
        available = studio_resources.free_mb()
        if name == "omni" and available is not None and available < 5120:
            raise RuntimeError("OmniVoice cần thêm RAM, chuyển sang giọng dự phòng.")
        with tempfile.TemporaryDirectory(dir=output.parent, prefix=".tts-") as tmp:
            target = Path(tmp) / ("voice" + output.suffix)
            if kwargs.get("ref_audio"):
                kwargs["ref_audio"] = str(Path(kwargs["ref_audio"]).resolve())
            request = {"engine": name, "options": dict(kwargs, output_path=str(target))}
            with tempfile.TemporaryFile() as data, tempfile.TemporaryFile() as errors:
                data.write(json.dumps(request).encode())
                data.seek(0)
                proc = subprocess.Popen(
                    [sys.executable, str(Path(__file__).resolve()), "--local-voice"],
                    stdin=data, stdout=subprocess.DEVNULL, stderr=errors,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    env={**os.environ, "OMP_NUM_THREADS": "2", "MKL_NUM_THREADS": "2",
                         "PYTHONUTF8": "1"})
                try:
                    while proc.poll() is None:
                        if time.monotonic() >= deadline:
                            raise asyncio.TimeoutError(f"{name} vượt hạn {timeout:g}s")
                        await asyncio.sleep(.05)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=5)
                if proc.returncode or not target.is_file():
                    errors.seek(max(0, errors.tell()-500))
                    detail = errors.read().decode("utf8", "replace").strip().splitlines()
                    raise RuntimeError(f"{name}: " + (detail[-1][:200] if detail else "Không có âm thanh"))
            duration = await asyncio.to_thread(get_media_duration, str(target))
            if not duration or duration <= .2:
                raise RuntimeError("Giọng đọc bị trống hoặc không giải mã được.")
            os.replace(target, output)
            return duration
    finally:
        _LOCAL_SLOT.release()


async def _synthesize_threaded(engine, output_path: str, timeout: float, **kwargs) -> float:
    """Publish audio only after this attempt completes within its timeout."""
    if engine in _LOCAL_ENGINES:
        return await _isolated_voice(_LOCAL_ENGINES[engine], output_path, timeout, **kwargs)
    output = Path(output_path)
    staging = None
    lock = threading.Lock()
    abandoned = False
    finished = False

    def render():
        nonlocal finished, staging
        with lock:
            if abandoned:
                return 0.0
            with tempfile.NamedTemporaryFile(
                prefix=".tts-", suffix=output.suffix, dir=output.parent, delete=False,
            ) as handle:
                staging = Path(handle.name)
        try:
            return engine(output_path=str(staging), **kwargs)
        finally:
            with lock:
                finished = True
                if abandoned:
                    staging.unlink(missing_ok=True)

    try:
        duration = await asyncio.wait_for(asyncio.to_thread(render), timeout=timeout)
        if duration and duration > 0.2:
            if staging.stat().st_size == 0:
                raise RuntimeError("Engine TTS không tạo được file âm thanh.")
            os.replace(staging, output)
        return duration
    finally:
        with lock:
            abandoned = True
            if finished:
                staging.unlink(missing_ok=True)


async def synthesize_voice(
    text: str,
    voice: str,
    output_path: str,
    ref_audio: Optional[str] = None,
    instruct: Optional[str] = None,
    speed: float = 1.0,
    allow_silent_fallback: bool = True,
    timeout: Optional[float] = None,
) -> float:
    """
    Hàm phân phối TTS duy nhất cho toàn bộ hệ thống AI Movie Studio.
    Hỗ trợ VieNeu-TTS, OmniVoice, Edge-TTS, AI Native Voice, tự động fallback an toàn.
    Khi allow_silent_fallback=False (dùng bởi generate_tts_with_status), hàm sẽ raise
    RuntimeError khi mọi engine thật đều lỗi để caller ghi nhận tts_failed và không lưu cache câm.
    timeout: tran cho MOI lan goi engine (mac dinh _tts_timeout_for(text));
    het timeout thi lan goi do raise TimeoutError va chuyen sang engine
    fallback ke tiep thay vi ket vinh vien (audit #7).
    """
    clean_text = text.strip()
    if not clean_text or voice in ("ai_voice", "native", "none", "no_dub"):
        return 0.0

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    estimated_dur = max(2.0, len(clean_text) / 15.0)
    # Audit #6 (2026-11-25): giong VieNeu/Omni la KHONG duoc lang le doi
    # sang Edge — validate voi catalog ngay dau; khong co trong catalog
    # thi raise ro rang de caller danh tts_failed=True thay vi long
    # nham giong khac vao video.
    if voice.startswith("vieneu:"):
        _valid_vn = {c["id"] for c in VIENEU_VOICES_CONFIG}
        if voice not in _valid_vn:
            raise ValueError(
                f"Giọng VieNeu '{voice}' không có trong catalog. "
                f"Các giọng hợp lệ: {', '.join(sorted(_valid_vn))}")
    elif voice.startswith("omnivoice:"):
        _valid_om = {c["id"] for c in OMNIVOICE_VOICES_CONFIG}
        if voice not in _valid_om:
            raise ValueError(
                f"Giọng OmniVoice '{voice}' không có trong catalog. "
                f"Các giọng hợp lệ: {', '.join(sorted(_valid_om))}")
    attempt_timeout = timeout if timeout is not None else _tts_timeout_for(clean_text)

    # 1. Dispatch VieNeu-TTS
    if voice.startswith("vieneu:"):
        try:
            dur = await _synthesize_threaded(
                VieNeuEngine.synthesize, output_path, attempt_timeout,
                text=clean_text,
                voice_key=voice,
                ref_audio=ref_audio,
                speed=speed,
            )
            if dur and dur > 0.2:
                return dur
            raise RuntimeError("VieNeu trả về thời lượng audio rỗng")
        except Exception as e:
            logger.warning(f"[VieNeu Error] {e}. Falling back to Edge-TTS...")
            # Fallback sang Edge-TTS theo giới tính
            # Suy luận giới tính bằng token (không substring "nam" thô — §1.17).
            fb_voice = "vi-VN-NamMinhNeural" if _is_male_voice(voice) else "vi-VN-HoaiMyNeural"
            try:
                dur2 = await synthesize_edge_tts(clean_text, fb_voice, output_path, timeout=attempt_timeout)
                if dur2 and dur2 > 0.2:
                    return dur2
                raise RuntimeError("Edge-TTS fallback trả về thời lượng audio rỗng")
            except Exception as e2:
                if not allow_silent_fallback:
                    raise RuntimeError(f"VieNeu ({_err_str(e)}) và Edge-TTS fallback ({_err_str(e2)}) đều thất bại") from e2
                logger.error(f"[TTS Fallback Error] {e2}. Creating silent audio.")
                return await _silent_fallback_or_raise(output_path, estimated_dur)

    # 2. Dispatch OmniVoice
    elif voice.startswith("omnivoice:"):
        try:
            dur = await _synthesize_threaded(
                OmniVoiceEngine.synthesize, output_path, attempt_timeout,
                text=clean_text,
                voice_key=voice,
                ref_audio=ref_audio,
                instruct=instruct,
                speed=speed,
            )
            if dur and dur > 0.2:
                return dur
            raise RuntimeError("OmniVoice trả về thời lượng audio rỗng")
        except Exception as e:
            logger.warning(f"[OmniVoice Error] {e}. Falling back to VieNeu / Edge-TTS...")
            # Thử fallback sang VieNeu trước
            try:
                fb_vieneu = "vieneu:DucTri" if _is_male_voice(voice) else "vieneu:TrucLy"
                dur_vn = await _synthesize_threaded(
                    VieNeuEngine.synthesize, output_path, attempt_timeout,
                    text=clean_text,
                    voice_key=fb_vieneu,
                    speed=speed,
                )
                if dur_vn and dur_vn > 0.2:
                    return dur_vn
                raise RuntimeError("VieNeu fallback trả về thời lượng audio rỗng")
            except Exception:
                try:
                    fb_voice = "vi-VN-NamMinhNeural" if _is_male_voice(voice) else "vi-VN-HoaiMyNeural"
                    dur_ed = await synthesize_edge_tts(clean_text, fb_voice, output_path, timeout=attempt_timeout)
                    if dur_ed and dur_ed > 0.2:
                        return dur_ed
                    raise RuntimeError("Edge-TTS fallback trả về thời lượng audio rỗng")
                except Exception as e3:
                    if not allow_silent_fallback:
                        raise RuntimeError(f"OmniVoice ({_err_str(e)}) và fallback ({_err_str(e3)}) đều thất bại") from e3
                    logger.error(f"[TTS Fallback Error] {e3}. Creating silent audio.")
                    return await _silent_fallback_or_raise(output_path, estimated_dur)

    # 3. Dispatch Edge-TTS
    else:
        try:
            dur = await synthesize_edge_tts(clean_text, voice, output_path, timeout=attempt_timeout)
            if dur and dur > 0.2:
                return dur
            raise RuntimeError("Edge-TTS trả về thời lượng audio rỗng")
        except Exception as e:
            logger.warning(f"[Edge-TTS Error] {e}. Trying VieNeu fallback...")
            try:
                # Nếu là tiếng Việt thì fallback sang VieNeu
                if voice.startswith("vi"):
                    fb_vn = "vieneu:DucTri" if _is_male_voice(voice) else "vieneu:TrucLy"
                    dur_vn = await _synthesize_threaded(
                        VieNeuEngine.synthesize, output_path, attempt_timeout,
                        text=clean_text,
                        voice_key=fb_vn,
                        speed=speed,
                    )
                    if dur_vn and dur_vn > 0.2:
                        return dur_vn
            except Exception:
                pass
            if not allow_silent_fallback:
                raise RuntimeError(f"Edge-TTS thất bại cho giọng '{voice}': {_err_str(e)}") from e
            return await _silent_fallback_or_raise(output_path, estimated_dur)


if __name__ == "__main__" and sys.argv[1:] == ["--local-voice"]:
    _local_voice_worker()

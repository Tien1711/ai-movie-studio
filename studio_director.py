"""Shared film direction for the Workshop. No media jobs or model calls here."""
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parent / "studio_examples" / "film_skills"
KEYWORDS = {
    "tai-lieu": "phim tài liệu|phóng sự|chân dung tư liệu",
    "stop-motion": "stop motion|stop-motion|đất nặn",
    "hoat-hinh-3d": "hoạt hình 3d|3d animation",
    "anime": "anime|hoạt hình nhật",
    "tien-hiep": "tiên hiệp|tu tiên|kỳ ảo",
    "vien-tuong": "viễn tưởng|tàu vũ trụ|người máy",
    "cung-dinh": "cung đình|cung đấu|hoàng hậu",
    "dan-gian": "cổ tích|dân gian|truyền thuyết",
    "lich-su-viet": "lịch sử|bạch đằng|thời trần|đại việt|trần hưng đạo|thủy chiến",
    "chien-su": "chiến tranh|trận chiến|trận đánh|thời chiến|chiến trường",
    "kinh-di": "kinh dị|ma ám|rùng rợn",
    "trinh-tham": "trinh thám|phá án|vụ án|thám tử",
    "hoi-hop": "hồi hộp|giật gân|đếm ngược",
    "hai": "phim hài|hài hước|hài tình huống",
    "the-thao": "thể thao|bóng đá|vận động viên",
    "hoc-duong": "học đường|học sinh|sân trường",
    "phieu-luu": "phiêu lưu|hành động|thám hiểm",
    "chua-lanh": "chữa lành|thiền định",
    "tinh-cam": "tình yêu|tình cảm|người yêu|lãng mạn",
    "tam-ly": "tâm lý|nội tâm",
    "gia-dinh": "gia đình|mẹ con|cha con|cha và con|anh em",
    "doi-thuong": "đời thường|sinh hoạt|mưu sinh",
    "nhieu-tap": "nhiều tập|phim bộ|serial",
    "phim-doc": "phim dọc|shorts|tiktok",
}


@lru_cache(maxsize=1)
def recipes():
    from scripts.film_skills import library
    return {s["slug"]: dict(s, keywords=KEYWORDS[s["slug"][5:]].split("|")) for s in library()}


def public_catalog():
    keys = ("slug", "name", "style", "dialogue_only", "story_mode", "ratio", "keywords")
    return dict(recipes=[{key: s[key] for key in keys} for s in recipes().values()],
                template=(ROOT / "prompt-director.txt").read_text("utf8"),
                example=(ROOT / "chu-de-mau.txt").read_text("utf8").strip())


def direction(ratio, dialogue):
    space = {"16:9": "stage depth in layers, reserve lateral space ahead of movement",
             "9:16": "stack foreground and background vertically, keep faces and clues clear of UI edges",
             "1:1": "balance diagonals, keep the clue near the centre"}[ratio]
    sound = ("No narration. Use brief Vietnamese dialogue with subtext. Preserve each voice's register, accent, "
             "address and tempo. Prefer one turn, then a silent reaction." if dialogue else
             "Use a single consistent Vietnamese narrator, no character speech. Leave space for significant sounds.")
    return f"""DIRECTOR. Honour the user's premise and genre over illustrative examples. Privately compare three
openings and start with the clearest visual disruption in the first two seconds. Establish who risks losing
what by when. Link beats by consequences. Seed a concrete detail, let its meaning turn midway, force a
costly choice, then pay off that detail visually. No recap or moral speech. For nonfiction follow evidence,
never invent events. For historical fiction distinguish invented dialogue from attested facts.
Compose for {ratio}: {space}. Give the viewer a single focal point, headroom and looking room. Establish
geography early. Cut on an action or matching gaze, respect the axis, re-establish before crossing.
Reserve tight framing for decisive reactions. Move camera only to reveal information. Preserve wardrobe,
prop hand, screen direction and light. On each beat budget one playable action and a reaction before cut.
{sound} Keep one location ambience through adjoining shots. Cue a specific sound over the next reaction
or anticipate the next space just before a cut. Thin the bed at the choice. No independent score per shot.
Privately remove filler, repeated information and impossible timing before returning the requested format."""


CONTRACT = (
    " Also supply nonempty strings change (new visible consequence), staging (English, shot size, camera angle,"
    " subject placement, direction, timed action and cut cue), sound (English, stable ambience plus cue,"
    " no music or speech text) and exit_state (pose, prop owner and gaze at cut), max 300 characters each."
    " Reuse previous sound and exit_state for linked shots. Keep one continuous action per shot."
)

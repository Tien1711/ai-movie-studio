"""Universal 5-Layer Cinematic Beat-Chain Engine for continuous multi-genre pacing."""

from __future__ import annotations

import ast
import json
import re
from typing import Any

_OFFSCREEN_SPEAKER_MARKERS = (
    "loudspeaker",
    "pa system",
    "public-address",
    "intercom",
    "megaphone",
    "announcement speaker",
    "hidden speaker",
    "loa phát thanh",
    "loa thông báo",
    "loa phóng thanh",
)

_MIDDLE_CYCLES = (
    ("CONFRONT_COUNTER", "Two-Shot / Over-the-Shoulder"),
    ("ESCALATION", "Medium Close-Up"),
    ("REACTION", "Close-Up Reaction"),
    ("CLIMAX_TURN", "Tight Close-Up"),
)

_FALLBACK_SCALES = (
    "Close-Up Reaction",
    "Two-Shot / Over-the-Shoulder",
    "Medium Close-Up",
    "Medium Action",
    "Wide Establishing",
    "Tight Close-Up",
)

_BATON_RULES = {
    "ESTABLISH_HOOK": (
        "Establish setting, time-of-day lighting, and character tension; "
        "end on a clear visual focal cue pointing into scene 2."
    ),
    "NEW_BLOCK_ENTRY": (
        "Pick up directly from the preceding BRIDGE exit_state as characters enter the new location."
    ),
    "INCITING_ACTION": (
        "Trigger the provocation, obstacle, attack, or reveal right out of the prior scene's focal cue."
    ),
    "REACTION": (
        "MANDATORY REACTION SHOT: open on the opposing character's immediate facial and physical "
        "reaction to the previous scene BEFORE any counter-move or verdict."
    ),
    "CONFRONT_COUNTER": (
        "Deliver a direct verbal or physical counter-move sparked by the previous REACTION shot."
    ),
    "ESCALATION": (
        "Raise pressure via supporting ally/antagonist interference, new evidence, or escalating danger."
    ),
    "CLIMAX_TURN": (
        "Execute the block's decisive emotional, tactical, or action turning point in real time."
    ),
    "BRIDGE": (
        "Physical transition shot (walking through doors, driving, corridor chase, smoke clearing) "
        "carrying smoothly from this block into the next location."
    ),
    "PAYOFF_CLIFFHANGER": (
        "Close with a sharp emotional payoff, decisive shift in power, or gripping episode hook."
    ),
}


def partition_blocks(total_scenes: int) -> list[tuple[int, int]]:
    """Split a film into cohesive macro-blocks so each conflict breathes over 5-8+ shots."""
    if total_scenes <= 0:
        return []
    if total_scenes <= 7:
        return [(1, total_scenes)]
    if total_scenes <= 16:
        mid = (total_scenes + 1) // 2
        return [(1, mid), (mid + 1, total_scenes)]
    base, rem = divmod(total_scenes, 3)
    blocks: list[tuple[int, int]] = []
    start = 1
    for idx in range(3):
        size = base + (1 if idx < rem else 0)
        end = start + size - 1
        blocks.append((start, end))
        start = end + 1
    return blocks


def word_budget_for_seconds(seconds: int) -> tuple[int, int]:
    """Return recommended (min_words, max_words) for crisp Vietnamese clip dialogue."""
    sec = int(seconds or 8)
    if sec <= 6:
        return (7, 10)
    if sec <= 8:
        return (9, 13)
    if sec <= 10:
        return (12, 16)
    return (14, 18)


def plan_beat_sheet(total_scenes: int, seconds_per_scene: int = 8) -> list[dict[str, Any]]:
    """Generate a genre-agnostic beat role, shot-scale cadence, and baton plan per scene."""
    blocks = partition_blocks(total_scenes)
    min_w, max_w = word_budget_for_seconds(seconds_per_scene)
    word_budget = f"{min_w}-{max_w}"
    plan: list[dict[str, Any]] = []

    for b_idx, (start, end) in enumerate(blocks, 1):
        block_len = end - start + 1
        is_first_block = b_idx == 1
        is_last_block = b_idx == len(blocks)

        for offset in range(block_len):
            scene_index = start + offset
            if offset == 0:
                role = "ESTABLISH_HOOK" if is_first_block else "NEW_BLOCK_ENTRY"
                scale = "Wide Establishing"
            elif offset == block_len - 1:
                role = "PAYOFF_CLIFFHANGER" if is_last_block else "BRIDGE"
                scale = "Tight Close-Up" if is_last_block else "Medium Tracking"
            elif offset == 1:
                role = "INCITING_ACTION"
                scale = "Medium Action"
            elif offset == 2:
                role = "REACTION"
                scale = "Close-Up Reaction"
            else:
                role, scale = _MIDDLE_CYCLES[(offset - 3) % len(_MIDDLE_CYCLES)]

            if len(plan) >= 2 and plan[-1]["shot_scale"] == scale == plan[-2]["shot_scale"]:
                scale = next(alt for alt in _FALLBACK_SCALES if alt != scale)

            plan.append(
                {
                    "index": scene_index,
                    "block": b_idx,
                    "block_range": [start, end],
                    "beat_role": role,
                    "shot_scale": scale,
                    "baton_rule": _BATON_RULES[role],
                    "word_budget": word_budget,
                    "new_segment_hint": bool(b_idx > 1 and offset == 0),
                }
            )
    return plan


def compact_beat_plan(
    beat_sheet: list[dict[str, Any]],
    indexes: list[int],
) -> list[dict[str, Any]]:
    """Return a compact per-scene schedule without repeating verbose rule prose."""
    requested = set(indexes)
    compact: list[dict[str, Any]] = []
    for item in beat_sheet:
        if item["index"] not in requested:
            continue
        entry = {
            "index": item["index"],
            "block": item["block"],
            "beat_role": item["beat_role"],
            "shot_scale": item["shot_scale"],
            "word_budget": item["word_budget"],
        }
        if item.get("new_segment_hint"):
            entry["new_segment_hint"] = True
        compact.append(entry)
    return compact


def _clean_dialogue_line(line: str) -> str:
    cleaned = line.strip()
    if not cleaned:
        return ""
    cleaned = re.sub(r"""^\s*\[\s*['"]\s*""", "", cleaned)
    cleaned = re.sub(r"""\s*['"]\s*\]\s*,?\s*$""", "", cleaned)
    return cleaned.strip()


def normalize_dialogue_raw(raw_value: Any) -> str:
    """Flatten list/stringified-list dialogue values and strip stray Python repr wrappers."""
    if raw_value is None:
        return ""

    items: list[str]
    if isinstance(raw_value, (list, tuple)):
        items = [str(item) for item in raw_value if item is not None and str(item).strip()]
    else:
        text = str(raw_value).strip()
        if not text:
            return ""
        items = [text]
        if text.startswith("[") and text.endswith("]"):
            parsed = None
            for parser in (json.loads, ast.literal_eval):
                try:
                    parsed = parser(text)
                    break
                except (ValueError, SyntaxError):
                    continue
            if isinstance(parsed, (list, tuple)):
                items = [
                    str(item)
                    for item in parsed
                    if item is not None and str(item).strip()
                ]

    lines: list[str] = []
    for item in items:
        for raw_line in item.splitlines():
            cleaned = _clean_dialogue_line(raw_line)
            if cleaned:
                lines.append(cleaned)
    return "\n".join(lines)


def normalize_speaker_delivery(
    delivery: str | None,
    prompt: str,
    dialogue_only: bool = False,
) -> str | None:
    """Keep visible on-camera speakers as on_screen instead of off-screen PA loudspeakers."""
    normalized = (delivery or "").strip().lower() or None
    if normalized == "speaker":
        lower_prompt = (prompt or "").casefold()
        if not any(marker in lower_prompt for marker in _OFFSCREEN_SPEAKER_MARKERS):
            return "on_screen"
    if not normalized and dialogue_only:
        return "on_screen"
    return normalized


def _single_dialogue_speaker(dialogue: str) -> str | None:
    speakers: list[str] = []
    for raw_line in (dialogue or "").splitlines():
        line = raw_line.strip()
        if not line or ":" not in line:
            continue
        marker, _, _ = line.partition(":")
        name = re.sub(r"\s*\[[a-z_]+\]\s*$", "", marker, flags=re.I).strip()
        if name and name not in speakers:
            speakers.append(name)
    return speakers[0] if len(speakers) == 1 else None


def audit_script_pacing(
    scenes: list[dict[str, Any]],
    seconds_per_scene: int = 8,
) -> list[str]:
    """Run fast, deterministic pre-render pacing and dialogue-hygiene checks."""
    ordered = [
        s
        for s in sorted(scenes or [], key=lambda item: int(item.get("index", 0)))
        if str(s.get("prompt") or "").strip()
    ]
    if not ordered:
        return []

    warnings: list[str] = []
    min_w, max_w = word_budget_for_seconds(seconds_per_scene)
    prev_scene: dict[str, Any] | None = None
    run_speaker: str | None = None
    run_start: int | None = None
    run_count = 0

    for scene in ordered:
        idx = int(scene.get("index", 0))
        dialogue = str(scene.get("dialogue") or "")
        if re.search(r"""^\s*\[\s*['"]|['"]\s*\]\s*$""", dialogue, re.M):
            warnings.append(f"Cảnh {idx}: Lời thoại còn ký tự mảng thừa ('[' / ']').")

        words_in_dialogue = sum(
            len(line.partition(":")[2].split()) if ":" in line else len(line.split())
            for line in dialogue.splitlines()
            if line.strip()
        )
        sec = int(scene.get("duration") or seconds_per_scene or 8)
        _, s_max_w = word_budget_for_seconds(sec)
        if words_in_dialogue > s_max_w + 4:
            warnings.append(
                f"Cảnh {idx}: Thoại {words_in_dialogue} từ khá dài cho {sec}s "
                f"(khuyến nghị {min_w}–{max_w} từ để tránh hụt cuối)."
            )

        if prev_scene is not None:
            same_block = (
                prev_scene.get("block")
                and scene.get("block")
                and prev_scene.get("block") == scene.get("block")
            )
            prev_chars = [c for c in (prev_scene.get("characters") or []) if c]
            cur_chars = [c for c in (scene.get("characters") or []) if c]
            is_boundary = (
                scene.get("new_segment")
                or prev_scene.get("beat_role") == "BRIDGE"
                or scene.get("beat_role") in {"BRIDGE", "NEW_BLOCK_ENTRY", "REACTION"}
            )
            if (
                same_block
                and not is_boundary
                and prev_chars
                and cur_chars
                and set(prev_chars).isdisjoint(cur_chars)
            ):
                warnings.append(
                    f"Cảnh {prev_scene.get('index')} → {idx}: Đổi toàn bộ nhân vật "
                    "trong cùng trường đoạn mà chưa có cảnh phản ứng hoặc cầu nối."
                )

        speaker = _single_dialogue_speaker(dialogue)
        if speaker and speaker == run_speaker:
            run_count += 1
            if run_count == 3:
                warnings.append(
                    f"Cảnh {run_start}–{idx}: {speaker} nói liên tiếp nhiều cảnh, "
                    "nên xen cảnh phản ứng của nhân vật khác."
                )
        else:
            run_speaker = speaker
            run_start = idx if speaker else None
            run_count = 1 if speaker else 0

        prev_scene = scene

    return warnings


_OVERACTING_REPLACEMENTS = (
    (r"\beyes well(?:ing)? with tears(?:\s+she refuses to shed)?\b", "eyes tighten with quiet resolve"),
    (r"\btears (?:streaming|flowing|rolling|running)(?:\s+down[^,.;]*)?\b", "subtle glistening eyes"),
    (r"\btears held back\b", "composed restraint"),
    (r"\bwith(?: quiet)? tears\b", "with quiet composure"),
    (r"\beyes wide(?:n)?(?:ed)? in (?:shock|disbelief|horror|sudden recognition)\b", "eyes tighten with quiet disbelief"),
    (r"\bdrains pale with (?:shock(?: and injustice)?|fear)\b", "stiffens with quiet tension"),
    (r"\bbulging(?: wide)? eyes\b", "intense focused eyes"),
    (r"\b(?:red|swollen)(?: and swollen)? nose\b", "natural facial tone"),
    (r"\b(?:sobbing|weeping)\b", "speaking with quiet tension"),
    (r"\bcries out\b", "speaks firmly"),
    (r"\bcrying\b", "quietly tense"),
)

_OUTDOOR_WEATHER_MARKERS = (
    "ngoài sảnh",
    "sảnh ngoài",
    "ngoài trời",
    "ngoài cửa",
    "vỉa hè",
    "thềm",
    "mái hiên",
    "đường phố",
    "bên ngoài",
    "outside",
    "outdoor",
    "rainy entrance",
    "wet pavement",
    "street",
    "sidewalk",
    "portico",
    "awning",
)

_INDOOR_SETTING_MARKERS = (
    "đại sảnh",
    "trong sảnh",
    "bên trong",
    "phòng",
    "hội trường",
    "văn phòng",
    "nhà hàng",
    "khán phòng",
    "ballroom",
    "indoor",
    "inside room",
    "boardroom",
    "office",
    "penthouse",
    "restaurant",
    "studio",
    "auditorium",
)


def sanitize_cinematic_expression(text: str) -> str:
    """Replace over-the-top melodrama keywords with restrained, realistic film acting cues."""
    cleaned = str(text or "")
    for pattern, repl in _OVERACTING_REPLACEMENTS:
        cleaned = re.sub(pattern, repl, cleaned, flags=re.I)
    return re.sub(r" {2,}", " ", cleaned).strip()


def sanitize_indoor_weather(setting: str, prompt: str) -> tuple[str, str]:
    """Prevent outdoor weather words like rain in indoor settings from causing indoor rain."""
    clean_setting = str(setting or "").strip()
    clean_prompt = str(prompt or "").strip()
    s_low = clean_setting.casefold()
    is_indoor = any(m in s_low for m in _INDOOR_SETTING_MARKERS) and not any(
        m in s_low for m in _OUTDOOR_WEATHER_MARKERS
    )
    if not is_indoor:
        return clean_setting, clean_prompt

    had_rain = bool(
        re.search(r"(?:đêm mưa|mưa đêm|trời mưa|\brainy\b|\brain\b)", s_low)
    )
    if had_rain:
        clean_setting = re.sub(
            r",?\s*(?:đêm mưa|mưa đêm|trời mưa|rainy night|rainy|rain)\b",
            ", buổi tối trong nhà khô ráo",
            clean_setting,
            flags=re.I,
        ).strip(" ,")
        clean_setting = re.sub(r" {2,}", " ", clean_setting)

    p_low = clean_prompt.casefold()
    if (had_rain or re.search(r"\brain\b", p_low)) and "no rain falling inside" not in p_low:
        clean_prompt = re.sub(r"\brain-light\b", "warm chandelier light", clean_prompt, flags=re.I)
        clean_prompt = "Dry indoor interior; NO rain falling inside the room. " + clean_prompt
    return clean_setting, clean_prompt


def ensure_addressed_characters(
    dialogue: str,
    characters: list[str],
    cast: list[dict[str, Any]],
) -> list[str]:
    """Ensure any registered character explicitly greeted/addressed by name is in characters."""
    result = list(characters or [])
    registered = [
        str(c["name"]).strip()
        for c in (cast or [])
        if c.get("kind", "character") == "character" and str(c.get("name") or "").strip()
    ]
    if not registered or not dialogue:
        return result

    spoken_chunks = []
    for raw_line in str(dialogue).splitlines():
        line = raw_line.strip()
        if not line:
            continue
        _, sep, text = line.partition(":")
        spoken_chunks.append((text if sep else line).casefold())
    spoken_all = "\n".join(spoken_chunks)

    for name in registered:
        if len(result) >= 3:
            break
        if name in result or len(name) < 2:
            continue
        if re.search(rf"(?<!\w){re.escape(name.casefold())}(?!\w)", spoken_all):
            result.append(name)
    return result

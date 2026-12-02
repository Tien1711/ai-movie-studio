"""Tests for Universal 5-Layer Cinematic Beat-Chain Engine."""

from cinema_pacing import (
    audit_script_pacing,
    ensure_addressed_characters,
    normalize_dialogue_raw,
    normalize_speaker_delivery,
    partition_blocks,
    plan_beat_sheet,
    sanitize_cinematic_expression,
    sanitize_indoor_weather,
    word_budget_for_seconds,
)


def test_partition_blocks_and_word_budget():
    assert partition_blocks(0) == []
    assert partition_blocks(5) == [(1, 5)]
    assert partition_blocks(7) == [(1, 7)]
    assert partition_blocks(15) == [(1, 8), (9, 15)]
    assert partition_blocks(21) == [(1, 7), (8, 14), (15, 21)]
    assert word_budget_for_seconds(6) == (7, 10)
    assert word_budget_for_seconds(8) == (9, 13)
    assert word_budget_for_seconds(10) == (12, 16)
    assert word_budget_for_seconds(12) == (14, 18)


def test_plan_beat_sheet_enforces_reactions_bridges_and_shot_scale_variety():
    sheet = plan_beat_sheet(15, seconds_per_scene=8)
    assert len(sheet) == 15
    assert sheet[0]["beat_role"] == "ESTABLISH_HOOK"
    assert sheet[1]["beat_role"] == "INCITING_ACTION"
    assert sheet[2]["beat_role"] == "REACTION"
    assert sheet[7]["beat_role"] == "BRIDGE"
    assert sheet[8]["beat_role"] == "NEW_BLOCK_ENTRY"
    assert sheet[8]["new_segment_hint"] is True
    assert sheet[10]["beat_role"] == "REACTION"
    assert sheet[14]["beat_role"] == "PAYOFF_CLIFFHANGER"

    scales = [item["shot_scale"] for item in sheet]
    for idx in range(2, len(scales)):
        assert not (scales[idx] == scales[idx - 1] == scales[idx - 2])


def test_normalize_dialogue_raw_cleans_lists_and_stray_brackets():
    assert normalize_dialogue_raw(None) == ""
    assert (
        normalize_dialogue_raw(["Tô An Nhiên [on_screen]: Đêm nay tôi sẽ chứng minh."])
        == "Tô An Nhiên [on_screen]: Đêm nay tôi sẽ chứng minh."
    )
    assert (
        normalize_dialogue_raw("['Tô An Nhiên [on_screen]: Đây là bản vẽ của tôi.']")
        == "Tô An Nhiên [on_screen]: Đây là bản vẽ của tôi."
    )
    assert (
        normalize_dialogue_raw(
            "Tô An Nhiên [on_screen]: Đêm nay, tôi sẽ chứng minh bản thiết kế này là của tôi.']"
        )
        == "Tô An Nhiên [on_screen]: Đêm nay, tôi sẽ chứng minh bản thiết kế này là của tôi."
    )
    assert (
        normalize_dialogue_raw('Trưng Trắc [offscreen]: "Ta lên đường."')
        == 'Trưng Trắc [offscreen]: "Ta lên đường."'
    )


def test_normalize_speaker_delivery_converts_visible_mic_speaker_to_on_screen():
    assert (
        normalize_speaker_delivery(
            "speaker",
            "VP Trình Hạo holds a handheld microphone on stage pointing at Tô An Nhiên.",
            dialogue_only=True,
        )
        == "on_screen"
    )
    assert (
        normalize_speaker_delivery(
            "speaker",
            "Close shot of a ceiling loudspeaker crackling in an empty hallway.",
            dialogue_only=True,
        )
        == "speaker"
    )
    assert normalize_speaker_delivery(None, "Shot", dialogue_only=True) == "on_screen"
    assert normalize_speaker_delivery(None, "Shot", dialogue_only=False) is None


def test_audit_script_pacing_flags_jumps_monologues_and_long_dialogue():
    scenes = [
        {
            "index": 1,
            "duration": 8,
            "block": 1,
            "beat_role": "ESTABLISH_HOOK",
            "characters": ["Lâm Vi Vi"],
            "prompt": "Stage.",
            "dialogue": "Lâm Vi Vi [on_screen]: Bản thiết kế này là của tôi.",
        },
        {
            "index": 2,
            "duration": 8,
            "block": 1,
            "beat_role": "INCITING_ACTION",
            "characters": ["Tô An Nhiên"],
            "prompt": "Crowd.",
            "dialogue": "Tô An Nhiên [on_screen]: Một hai ba bốn năm sáu bảy tám chín mười mười-một mười-hai mười-ba mười-bốn mười-lăm mười-sáu mười-bảy mười-tám.",
        },
        {
            "index": 3,
            "duration": 8,
            "block": 1,
            "beat_role": "CONFRONT_COUNTER",
            "characters": ["Tô An Nhiên"],
            "prompt": "Stage.",
            "dialogue": "Tô An Nhiên [on_screen]: Cô hãy trả lại bản vẽ cho tôi.",
        },
        {
            "index": 4,
            "duration": 8,
            "block": 1,
            "beat_role": "ESCALATION",
            "characters": ["Tô An Nhiên"],
            "prompt": "Hall.",
            "dialogue": "Tô An Nhiên [on_screen]: Mọi người ở đây đều có thể làm chứng.",
        },
    ]
    warnings = audit_script_pacing(scenes, seconds_per_scene=8)
    joined = "\n".join(warnings)
    assert "Đổi toàn bộ nhân vật" in joined
    assert "khá dài cho 8s" in joined
    assert "nói liên tiếp nhiều cảnh" in joined


def test_v3_acting_indoor_weather_and_addressed_character_guards():
    cleaned = sanitize_cinematic_expression(
        "Eyes welling with tears she refuses to shed, drains pale with shock, red swollen nose, cries out loudly."
    )
    assert "tears" not in cleaned.casefold()
    assert "red swollen nose" not in cleaned.casefold()
    assert "cries out" not in cleaned.casefold()
    assert "quiet resolve" in cleaned.casefold()

    in_setting, in_prompt = sanitize_indoor_weather(
        "Đại sảnh khách sạn 5 sao, đêm mưa, ánh đèn pha lê",
        "Close-up inside ballroom with rain-light flickering across her face.",
    )
    assert "đêm mưa" not in in_setting.casefold()
    assert "trong nhà khô ráo" in in_setting.casefold()
    assert in_prompt.startswith("Dry indoor interior; NO rain falling inside the room.")
    assert "rain-light" not in in_prompt.casefold()

    out_setting, out_prompt = sanitize_indoor_weather(
        "Sảnh ngoài khách sạn, đêm mưa, đèn vàng phản chiếu mặt đường ướt",
        "Rain pours outside as he steps out of the Maybach.",
    )
    assert out_setting == "Sảnh ngoài khách sạn, đêm mưa, đèn vàng phản chiếu mặt đường ướt"
    assert "NO rain falling inside" not in out_prompt

    cast = [
        {"kind": "character", "name": "Lục Thần"},
        {"kind": "character", "name": "Chú Chu"},
        {"kind": "character", "name": "Tô An Nhiên"},
    ]
    chars = ensure_addressed_characters(
        "Lục Thần [on_screen]: Cô Tô An Nhiên? Tôi là chủ tịch Lục Thị.",
        ["Lục Thần", "Chú Chu"],
        cast,
    )
    assert chars == ["Lục Thần", "Chú Chu", "Tô An Nhiên"]

"""One dramatic question per short, shared across all writing and render batches."""
import json
import re

from cinema_pacing import word_budget_for_seconds, normalize_dialogue_raw


ARC_FIELDS = ("hook", "question", "stakes", "plant", "reversal", "choice", "payoff")
ROLES = {
    "HOOK": ("Insert / tight action", "First two seconds: show the anomaly already happening, also legible on mute. Plant the clue."),
    "STAKES": ("Medium two-shot", "Show who wants what now, and what will be lost if they wait."),
    "ATTEMPT": ("Moving medium", "A specific tactic meets resistance. Its consequence forces a different tactic."),
    "PRESSURE": ("Close-up reaction", "Show a shrinking option, a changed relationship or a concrete new cost."),
    "REVERSAL": ("Detail to reaction", "Reinterpret the planted clue. Answer the surface mystery and expose a harder choice."),
    "DILEMMA": ("Tight two-shot", "Make both losses visible. Allow a short silence before the decision."),
    "CLIMAX": ("Continuous action", "The protagonist makes the costly choice on camera. No rescue by chance."),
    "CONSEQUENCE": ("Restrained close-up", "Hold on the immediate cost and the other character's changed behavior."),
    "PAYOFF": ("Echo opening frame", "Answer the opening question through a changed image or sound. End on the reaction, no moral."),
}


def schedule(scenes):
    n = len(scenes)
    climax = min(n-1, max(2, round(n*.82)))
    turn = min(climax-1, max(2, (n+1)//2))
    anchors = {2: "STAKES", climax-1: "DILEMMA", turn: "REVERSAL",
               climax: "CLIMAX", n: "PAYOFF", 1: "HOOK"}
    out = []
    for scene in scenes:
        i = scene["index"]
        role = anchors.get(i, "CONSEQUENCE" if i > climax else "ATTEMPT" if i % 2 else "PRESSURE")
        scale, task = ROLES[role]
        if n <= 4 and i == 1:
            task += " Establish the cost here too."
        if n <= 3 and i == min(2, n):
            task += " Combine the reversal and costly choice."
        if n <= 2 and i == n:
            task += " Show the consequence in the same shot."
        out.append(dict(index=i, beat_role=role, shot_scale=scale, objective=task, block=1,
                        seconds=scene["duration"], word_budget="0-" + str(word_budget_for_seconds(scene["duration"])[1])))
    return out


OUTLINE = """Develop a short film in Vietnamese. Return only a JSON object with seven short strings
hook, question, stakes, plant, reversal, choice, payoff. Use concrete events and character names.
Consider three openings privately: a forbidden action, an impossible detail, and a line that
changes the apparent relationship. Choose the most specific one that pays off honestly.
hook = the first two seconds as a shootable image, legible without dialogue, no scenery intro.
question = the one question the viewer needs answered. stakes = personal desire, approaching
deadline and loss. plant = a small physical or audible detail seen early. reversal = that detail
changes the meaning of what we saw. choice = two incompatible outcomes, which one the protagonist
chooses and what it costs. payoff = final physical image answering the question, echoing the plant
in a changed context. No convenient rescuer, unexplained new facts, cheap fake death, sermon or
request to watch part two. For a serial, leave only a secondary consequence open after this payoff.
Respect supplied history, cast, prior continuity and tone. Invent private drama only for fictional
characters. Keep each field under 260 characters. Scale the conflict to the runtime."""

RULES = """The supplied arc is binding across batches. Follow beat_plan.objective for each scene.
Every action must be caused by the preceding beat and force the next one. Use one conflict;
a location change never resets the story. Keep the entire arc in mind, but never leak future
information into an earlier beat. Start in motion in the first frame; no title, landscape intro,
greeting, generic rhetorical question or recap. Change what the audience knows or fears each shot.
A character wants something from another; let them evade, bargain or conceal rather than explain
what we see. Write idiomatic Vietnamese, not slogans. Brief silence is valid. Respect the maximum
spoken word count INCLUDING narration. Hold after the hardest line instead of adding another.
In every scene include three extra Vietnamese strings, each <= 240 characters:
change (the NEW fact, loss or decision), staging (specific camera framing, actor business,
timing and precise cut cue), sound (one concrete sound or intentional silence, no extra speech).
Keep prompt in sync with staging. Use the supplied shot scale as a suggestion; preserve screen
direction. A cut must land on a discovery, a movement or the consequence of the previous line.
Use exact names for all speakers. For offscreen lines keep the unseen speaker out of frame.
Do not introduce characters, clues or locations merely to manufacture surprise."""


def clean_fields(data, fields, limit):
    result = {}
    for key in fields:
        value = data.get(key) if isinstance(data, dict) else None
        if not isinstance(value, str) or not 0 < len(value.strip()) <= limit:
            raise ValueError(f"Thiếu hoặc quá dài ở mục {key} (tối đa {limit} ký tự).")
        result[key] = value.strip()
    return result


def key(text):
    return " ".join(re.findall(r"\w+", text.casefold()))


def validate_outline(data):
    arc = clean_fields(data, ARC_FIELDS, 300)
    if len({key(x) for x in arc.values()}) < len(arc) or not all(key(x) for x in arc.values()):
        raise ValueError("Các nhịp truyện phải khác nhau và có nội dung.")
    return arc


def outline_input(video):
    spec = video["workshop"]
    return json.dumps(dict(topic=spec["topic"], brief=spec.get("text", ""),
                           continuity=video.get("continuity_notes", ""),
                           cast=[c["name"] for c in video.get("cast", [])],
                           seconds=sum(s["duration"] for s in video["scenes"]),
                           beats=[b["beat_role"] for b in schedule(video["scenes"])]), ensure_ascii=False)


def check_changes(video, rows, dialogue_only):
    seen = {key(s["change"]) for s in video["scenes"] if s.get("change") and s.get("prompt")}
    for row in rows:
        idx = row["index"]
        details = clean_fields(row, ("change", "staging", "sound"), 300)
        change = key(details["change"])
        if not change or change in seen:
            raise ValueError(f"Cảnh {idx} chưa có diễn biến mới.")
        seen.add(change)
        lines = normalize_dialogue_raw(row.get("dialogue")).splitlines()
        if any(not line.partition(":")[2].strip() for line in lines if line.strip()):
            raise ValueError(f"Cảnh {idx} cần ghi người nói trước lời thoại.")
        text = " ".join(line.partition(":")[2] for line in lines)
        if not dialogue_only:
            text += " " + row["voiceover"]
        max_words = word_budget_for_seconds(video["scenes"][idx-1]["duration"])[1]
        if len(text.split()) > max_words:
            raise ValueError(f"Cảnh {idx} quá dài. Tối đa {max_words} từ kể cả lời dẫn.")
        if idx == 1 and re.match(r"^(xin chào (mọi người|các bạn)|bạn có biết|hãy cùng|trong video này)\b", key(text)):
            raise ValueError("Mở bằng biến cố cụ thể thay cho lời dẫn chung chung.")


def shot_notes(scene, still=False):
    if not scene.get("staging") and not scene.get("sound"):
        return ""
    notes = f"Shot direction: {scene['staging']}" if scene.get("staging") else ""
    if still:
        return notes + " Show only the opening instant of this shot. No text, no montage."
    return notes + f" Sound cue (never spoken): {scene.get('sound', '')}. No added dialogue."


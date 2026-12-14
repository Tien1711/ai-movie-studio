import asyncio
import json
from pathlib import Path
import subprocess

import pytest
import studio_routes as r
import studio_workflow as wf


def test_frontend_and_catalog():
    data = r.director_catalog()
    assert len(data["recipes"]) == 24 and len(data["example"]) <= 1300
    js = Path("static/js/studio-director.js").read_text("utf8")
    subprocess.run(["node", "-e", js + """
    const data = JSON.parse(require('fs').readFileSync(0,'utf8'));
    const assert = require('node:assert/strict');
    for (const r of data.recipes) assert.equal(studioDirector.suggest(r.keywords[0],data.recipes).slug,r.slug);
    for (const s of [data.example,'Bach Dang nam 1288']) {
      assert.equal(studioDirector.suggest(s,data.recipes).slug,'muse-lich-su-viet');
    }
    assert.equal(studioDirector.suggest('Hai người bạn',data.recipes),null);
    const prompt = studioDirector.prompt(data.template,'$& {{SETTINGS}}','16:9');
    assert.ok(prompt.includes('$& {{SETTINGS}}') && prompt.includes('16:9'));
    """], input=json.dumps(data).encode(), check=True)


@pytest.mark.parametrize("native", [True, False])
def test_produce_is_explicit_and_directed(native, monkeypatch):
    opts = dict(topic="Thuyền", minutes=2, ratio="16:9", recipe="muse-lich-su-viet",
                auto_direct=True, dialogue_only=native)
    jobs = []
    v = {}
    def capture(topics, **kw):
        v.update(**kw["extra"], **kw["scripts"][0], visual_style=kw["visual_style"],
                 aspect_ratio=kw["aspect_ratio"])
        return [dict(id="test", updated_at=42)]
    monkeypatch.setattr(r.batch.BATCH_MANAGER, "add_batch", capture)
    monkeypatch.setattr(wf, "command", lambda *args: jobs.append("write"))
    monkeypatch.setattr(r.batch, "active_muse_provider", lambda: "browser")
    monkeypatch.setattr(r.studio_review, "asr_available", lambda: True)
    monkeypatch.setattr(r.studio_production, "enqueue", lambda _, vid, req: jobs.append(req))
    for bad in (dict(recipe="../file"), dict(production_budget=29), dict(auto_direct=False)):
        with pytest.raises(r.HTTPException):
            r.create_workshop(r.Workshop(**(opts | bad)), [])
    with pytest.raises(r.HTTPException):
        r.create_workshop(r.Workshop(**opts, production_budget=36), [], count=5)
    assert not v
    r.create_workshop(r.Workshop(**opts), [])
    assert jobs == ["write"]
    output = r.create_workshop(r.Workshop(**opts, production_budget=36), [])
    assert output["queued"] and output["scenes"] == 15 and len(jobs) == 2
    assert jobs[1].budget == 36 and jobs[1].motion_check and jobs[1].speech_check == native
    assert v["clip_parallel_mode"] == "sequential"
    assert v["clip_audio_mode"] == ("native" if native else "narrated")
    assert v["workshop"]["story_mode"] == "short"
    assert "16:9" in v["workshop"]["text"] and v["workshop"]["name"].startswith("01")


@pytest.mark.parametrize("mode", ["short", "classic"])
def test_directed_beat_repair_and_continuity(monkeypatch, mode):
    v = dict(workshop=dict(auto_direct=True, story_mode=mode, topic="đò", arc={"plant":"lụa"}),
             visual_style="cinematic", aspect_ratio="9:16", cast=[],
             scenes=[dict(index=i, duration=8) for i in range(1, 16)])
    calls = []
    async def ask(system, user):
        info = json.loads(user)
        assert "staging" in system and info["aspect_ratio"] == "9:16"
        i = info["requested_scene_numbers"][0]
        if i == 2:
            assert info["preceding_beats"][-1]["sound"] == "river"
        calls.append(i)
        return dict(characters=[], scenes=[dict(index=i, title="Vải", prompt="Empty skiff", change=f"lụa {i}",
            sound="" if len(calls) == 1 else "river", exit_state="wet fabric", staging="low wide",
            characters=[], setting="dawn", dialogue="", voiceover="")])
    monkeypatch.setattr(wf, "ask_json", ask)
    for i in [1, 2]:
        asyncio.run(wf.write_beats(v, [i]))
    assert calls == [1, 1, 2]
    assert "wet fabric" in r.studio_production.direction(v, 2)["instruction"]

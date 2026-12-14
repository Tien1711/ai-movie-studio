"""Exercise the library in isolation. No real project or provider requests."""
import asyncio
import json
from zipfile import ZipFile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scripts import film_skills as films
import studio_routes as routes
import studio_workflow as workflow
import short_drama


def test_portable_film_library(tmp_path):
    entries = films.library()
    films.bundle(entries, tmp_path)
    guide = (tmp_path / "Thu-vien-phim.html").read_text("utf8")
    assert len(entries) == len({item["text"] for item in entries}) == 24
    with ZipFile(tmp_path / "Muse-24-skills.zip") as outer:
        assert outer.testzip() is None
        for item in entries:
            name = item["name"]
            assert item["topic"] in guide and item["topic"] not in item["text"]
            for folder, ext in (("Markdown", ".md"), ("Skills", ".zip")):
                raw = outer.read(folder + "/" + name + ext)
                content = workflow.skill_text(raw, name + ext)
                assert item["text"] in content


def test_only_install_missing_names(tmp_path, monkeypatch):
    monkeypatch.setattr(routes, "store", lambda: tmp_path)
    entries = films.library()
    app = FastAPI()
    app.include_router(routes.router)
    with TestClient(app) as client:
        old = routes.save_skill(routes.Skill(name=entries[0]["name"], text="Bản riêng"))
        assert films.install(entries, client) == len(entries)-1
        assert films.install(entries, client) == 0
        assert len(routes.list_skills()) == len(entries)
        assert json.loads((tmp_path / f"skill_{old['id']}.json").read_text("utf8"))["text"] == "Bản riêng"


@pytest.mark.parametrize("entry", films.library(), ids=lambda e: e["slug"])
def test_workshop_passes_selected_skill(entry, tmp_path, monkeypatch):
    monkeypatch.setattr(routes, "store", lambda: tmp_path)
    skill = routes.save_skill(routes.Skill(name=entry["name"], text=entry["text"]))
    req = routes.Workshop(skill_id=skill["id"], **{k: entry[k] for k in
        ("topic", "style", "ratio", "minutes", "seconds", "story_mode", "dialogue_only")})
    video = {}

    def capture(topics, **kwargs):
        assert kwargs["auto_run"] is False
        video.update(**kwargs["extra"], **kwargs["scripts"][0], visual_style=kwargs["visual_style"])
        return [{"id": "fixture", "updated_at": "1"}]

    monkeypatch.setattr(routes.batch.BATCH_MANAGER, "add_batch", capture)
    monkeypatch.setattr(workflow, "command", lambda *_: None)
    result = routes.create_workshop(req, [])
    assert result["scenes"] * req.seconds == req.minutes * 60

    class ReachedWriter(Exception):
        pass

    calls = []

    async def inspect(system, user):
        payload = json.loads(user)
        if system == short_drama.OUTLINE:
            assert payload["brief"] == entry["text"]
            calls.append("outline")
            return {k: "Một nhịp " + k for k in short_drama.ARC_FIELDS}
        assert payload["skill"] == entry["text"]
        assert payload["dialogue_only"] == req.dialogue_only
        assert payload["topic"] == entry["topic"]
        calls.append("writer")
        raise ReachedWriter

    monkeypatch.setattr(workflow, "ask_json", inspect)
    with pytest.raises(ReachedWriter):
        asyncio.run(workflow.write_beats(video, [1, 2]))
    assert calls == (["outline", "writer"] if req.story_mode == "short" else ["writer"])

"""Export the local Muse film library or install missing entries on a local Studio."""
import argparse
import io
import json
import os
import re
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
LIBRARY = ROOT / "studio_examples" / "film_skills"


def library():
    sys.path.insert(0, str(ROOT))
    from studio_styles import GROUPS

    styles = {key: title for _, group in GROUPS for key, title, *_ in group}
    entries = json.loads((LIBRARY / "catalog.json").read_text("utf8"))
    names, slugs = set(), set()
    for item in entries:
        name, slug = item["name"], item["slug"]
        if (not re.fullmatch(r"muse-[a-z0-9-]+", slug) or slug in slugs
                or not 1 <= len(name) <= 120 or name.casefold() in names
                or not re.fullmatch(r"[\w ·.,()–-]+", name)):
            raise ValueError(f"Tên bị trùng hoặc không hợp lệ {slug}")
        slugs.add(slug)
        names.add(name.casefold())
        raw = (LIBRARY / slug / "SKILL.md").read_text("utf8").strip()
        front, sep, body = raw.partition("\n---\n")
        if not sep or not front.startswith(f"---\nname: {slug}\ndescription: ") or not 1 <= len(body.strip()) <= 40000:
            raise ValueError(f"Kiểm tra nội dung {slug}")
        item["text"] = body.strip()
        item["style_name"] = styles[item["style"]]
    return entries


def bundle(entries, out):
    out.mkdir(exist_ok=True, parents=True)
    template = (LIBRARY / "guide.html").read_text("utf8")
    guide = template.replace("/*FILMS*/[]", json.dumps(entries, ensure_ascii=False).replace("<", "\\u003c"))
    (out / "Thu-vien-phim.html").write_text(guide, "utf8")
    # Studio accepts a ZIP containing exactly one SKILL.md. The outer ZIP
    # is for distribution. Each inner archive also works independently.
    with ZipFile(out / "Muse-24-skills.zip", "w", ZIP_DEFLATED) as archive:
        archive.writestr("Thu-vien-phim.html", guide)
        for entry in entries:
            data = io.BytesIO()
            with ZipFile(data, "w", ZIP_DEFLATED) as one:
                one.write(LIBRARY / entry["slug"] / "SKILL.md", entry["slug"] + "/SKILL.md")
            archive.writestr("Skills/" + entry["name"] + ".zip", data.getvalue())
            archive.writestr("Markdown/" + entry["name"] + ".md", entry["text"] + "\n")


def install(entries, client):
    path = "/api/muse-studio/skills"

    def current():
        return {r["name"].casefold() for r in client.get(path).raise_for_status().json()}

    before = current()
    added = 0
    for item in entries:
        if item["name"].casefold() in before:
            continue  # Never replace a user's edited skill by name.
        req = {k: item[k] for k in ("name", "text")}
        client.post(path, json=req).raise_for_status()
        added += 1
    after = current()
    if not before.issubset(after) or any(e["name"].casefold() not in after for e in entries):
        raise RuntimeError("Danh sách skill chưa đủ sau khi nạp")
    return added


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--export", type=Path, help="Thư mục chứa bảng tra và gói tải")
    parser.add_argument("--install-port", type=int, action="append", choices=[8000, 8001])
    args = parser.parse_args()
    entries = library()
    if args.export:
        bundle(entries, args.export)
    if not args.install_port and not args.export:
        for row in entries:
            print(row["name"])
    for port in args.install_port or []:
        import httpx
        from dotenv import dotenv_values
        key = os.getenv("STUDIO_API_KEY") or dotenv_values(ROOT / ".env").get("STUDIO_API_KEY")
        with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False,
                          headers={"X-API-Key": key} if key else {}, timeout=12) as client:
            print(port, "đã thêm", install(entries, client))


if __name__ == "__main__":
    main()

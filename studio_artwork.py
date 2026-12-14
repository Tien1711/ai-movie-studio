"""Build episode artwork from real video frames, retaining a supplied cover."""
import os
import subprocess
import tempfile
import uuid
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps, ImageStat, ImageFilter

import composer


def _layout(frame, video):
    width, height = {"9:16": (1080, 1920), "1:1": (1080, 1080)}.get(video.get("aspect_ratio"), (1280, 720))
    image = ImageOps.fit(frame.convert("RGB"), (width, height), Image.Resampling.LANCZOS)
    gray = image.convert("L")
    light = ImageStat.Stat(gray).mean[0]
    texture = ImageStat.Stat(gray.filter(ImageFilter.FIND_EDGES)).stddev[0]
    score = round(texture * (1 - min(0.9, abs(120 - light) / 140)), 2)
    # Favor the quieter side for text and leave the action on the other side.
    def detail(box):
        return ImageStat.Stat(gray.crop(box)).stddev[0]
    side = detail((0, 0, width//2, height)) > detail((width//2, 0, width, height))
    wide = width > height
    ramp = Image.linear_gradient("L").resize((width, height))
    if wide:
        ramp = ramp.transpose(Image.Transpose.ROTATE_90).resize((width, height))
        if not side:
            ramp = ImageOps.mirror(ramp)
    ramp = ramp.point(lambda x: min(242, max(0, (x-52)*1.5)))
    image = Image.composite(Image.new("RGB", (width, height), "#03141e"), image, ramp)
    draw = ImageDraw.Draw(image)
    font = next((p for p in ("C:/Windows/Fonts/arialbd.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                            "/System/Library/Fonts/Supplemental/Arial Bold.ttf") if Path(p).is_file()), "DejaVuSans-Bold.ttf")
    series = str(video.get("series_title") or "").strip()
    title = str(video.get("title") or "Phim").split("•")[-1].strip().upper() or "PHIM"
    badge = " · ".join(filter(None, [series.upper(), f"TẬP {video['episode']}" if video.get("episode") else ""]))
    area = int(width * (0.45 if wide else 0.88))
    x = width - area - 58 if wide and side else 58
    def fit(text, start, rows):
        for px in range(start, 15, -2):
            face = ImageFont.truetype(font, px)
            lines = []
            for word in text.split():
                if lines and face.getlength(lines[-1] + " " + word) <= area:
                    lines[-1] += " " + word
                else:
                    lines.append(word)
            if len(lines) <= rows and all(face.getlength(line) <= area for line in lines):
                return face, lines
        raise ValueError("Tiêu đề quá dài để dàn chữ. Hãy rút gọn tiêu đề ảnh bìa.")
    face, lines = fit(title, int(width * 0.083), 3)
    y = (height - len(lines)*int(face.size*1.24))//2 + 48 if wide else height-len(lines)*int(face.size*1.24)-105
    if badge:
        small, label = fit(badge, 34, 1)
        draw.text((x, y-75), label[0], fill="#ffd58b", font=small, stroke_width=1, stroke_fill="#0c151a")
    draw.rectangle((x, y-18, x+88, y-11), fill="#e54829")
    for n, line in enumerate(lines):
        draw.text((x, y), line, font=face, fill="#fff4d9" if n == 0 else "#ffcf73",
                  stroke_width=2, stroke_fill="#07141d")
        y += int(face.size*1.24)
    return score, image


def variants(video, directory, source=None):
    directory = Path(directory)
    src = Path(source) if source else directory/"final.mp4"
    duration = composer.get_media_duration(str(src))
    if duration <= 0:
        raise ValueError("Chưa có phim để chọn ảnh bìa.")
    results = []
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        for i, fraction in enumerate((.17, .47, .79), 1):
            path = Path(tmp)/"frame.png"
            ts = round(fraction*duration, 2)
            subprocess.run([composer.FFMPEG, "-nostdin", "-y", "-v", "error", "-ss", str(ts), "-i", str(src),
                            "-map", "0:v:0", "-frames:v", "1", str(path)], check=True, capture_output=True, timeout=30)
            with Image.open(path) as frame:
                score, image = _layout(frame, video)
            composer._publish_thumbnail(image, directory/f"cover-{i}.jpg")
            results.append(dict(index=i, score=score, second=ts))
    return sorted(results, key=lambda r: -r["score"])


def select(directory, index):
    folder = Path(directory)
    if type(index) is not int or index not in (1, 2, 3):
        raise ValueError("Chọn ảnh từ 1 đến 3.")
    path = folder/f"cover-{index}.jpg"
    if not path.is_file():
        raise ValueError("Tạo phương án ảnh trước khi chọn.")
    target = folder/"thumbnail.cover.png"
    temp = folder/f"{uuid.uuid4().hex}.tmp"
    try:
        with Image.open(path) as art:
            art.save(temp, format="PNG")
            os.replace(temp, target)
            composer._publish_thumbnail(art, folder/"thumbnail.jpg")
    finally:
        temp.unlink(missing_ok=True)


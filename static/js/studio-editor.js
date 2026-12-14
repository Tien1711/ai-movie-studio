const editor = {
  catalog: null,
  view: "films",
  chapterLayout: true,
  refs: [],
  portraits: [],
  filters: {
    all: "Tất cả",
    missing: "Chưa có ảnh",
    pending: "Chờ duyệt ảnh",
    image: "Ảnh đã duyệt",
    video: "Có video",
    approved: "Video đã duyệt",
    failed: "Lỗi",
  },
};
const el = (id) => document.getElementById(id);
const btn = (text, action, disabled = false, cls = "btn-ghost") =>
  '<button type="button" class="btn btn-sm ' +
  cls +
  '" data-do="' +
  action +
  '" ' +
  (disabled ? "disabled" : "") +
  ">" +
  esc(text) +
  "</button>";
async function editorApi(url, method = "GET", data) {
  const opts = { method };
  if (data instanceof FormData) opts.body = data;
  else if (data !== undefined) {
    opts.headers = { "Content-Type": "application/json" };
    opts.body = JSON.stringify(data);
  }
  const res = await apiFetch(url, opts);
  const body = await res.json();
  if (!res.ok)
    throw new Error(
      typeof body.detail === "string"
        ? body.detail
        : body.error || body.detail?.[0]?.msg || "Yêu cầu thất bại.",
    );
  return body;
}

function setupBook(project) {
  editor.bookFilter = "all";
  const save = el("msSaveStorySettings");
  save.hidden = false;
  save.onclick = async () => {
    const { voice, visual_style, aspect_ratio, scenes_count } = storyConfig();
    save.disabled = true;
    try {
      project.render_settings = await editorApi(
        "/api/story/projects/" +
          encodeURIComponent(project.id) +
          "/render-settings",
        "PUT",
        {
          voice,
          visual_style,
          aspect_ratio,
          scenes_count,
          cast_ids: selectedStudioCast("story"),
          render_mode: el("storyRenderMode").value,
          ...captionSettings("story"),
        },
      );
      showToast("Đã lưu cài đặt cho truyện này.", "success");
    } catch (error) {
      reportFailure(error);
    } finally {
      save.disabled = false;
    }
  };
  el("panel-story").classList.add("ms-book-open");
  el("msStoryTabs")
    .querySelectorAll("[data-book]")
    .forEach((b) => (b.onclick = () => bookTab(b.dataset.book)));
  bookTab("chapters");
  updateBookChapters(project, []);
}
function bookTab(tab) {
  const panel = el("panel-story");
  panel.dataset.bookTab = tab;
  el("msStoryTabs")
    .querySelectorAll("[data-book]")
    .forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.book === tab)),
    );
  for (const [id, key] of [
    ["msBookRefs", "refs"],
    ["msChapterTools", "chapters"],
    ["storyChapterList", "chapters"],
    ["msBookCost", "cost"],
    ["msStorySettings", "settings"],
  ])
    el(id).hidden = key !== tab;
}
function updateBookChapters(book, videos) {
  if (!book || !el("panel-story").classList.contains("ms-book-open")) return;
  const entries = (book.chapters || []).map((ch, i) => {
    const v = videos.find(
      (v) =>
        v.chapter_index === i ||
        (!Number.isInteger(v.chapter_index) &&
          v.title === book.title + " — " + ch.title),
    );
    const state = v?.error
      ? "error"
      : v?.final_video_url
        ? "done"
        : ["running", "queued"].includes(v?.status)
          ? "running"
          : "pending";
    return { ch, i, v, state };
  });
  const states = {
    all: "Tất cả",
    pending: "Chưa xong",
    running: "Đang chạy",
    done: "Hoàn tất",
    error: "Lỗi",
  };
  const list = el("storyChapterList");
  const signature = JSON.stringify([
    book.id,
    editor.bookFilter,
    entries.map(({ v }) => v?.updated_at),
  ]);
  if (
    list.dataset.bookSignature !== signature ||
    !list.querySelector("[data-chapter-filter]")
  ) {
    list.dataset.bookSignature = signature;
    list.innerHTML =
      '<div class="studio-tabs">' +
      Object.entries(states)
        .map(
          ([key, t]) =>
            '<button data-chapter-filter="' +
            key +
            '" aria-pressed="' +
            (editor.bookFilter === key) +
            '">' +
            t +
            " · " +
            entries.filter((e) => key === "all" || e.state === key).length +
            "</button>",
        )
        .join("") +
      "</div>" +
      entries
        .filter(
          (e) => editor.bookFilter === "all" || e.state === editor.bookFilter,
        )
        .map(
          ({ ch, i, v, state }) =>
            '<article class="ms-book-row"><div><strong>' +
            esc(ch.title) +
            "</strong><small>" +
            Number(ch.word_count || 0) +
            " từ · " +
            (v ? v.scenes.length + " cảnh" : "Chưa dựng") +
            " · " +
            states[state] +
            "</small></div>" +
            '<div class="ms-tools">' +
            btn("Kịch bản", "adapt") +
            (v ? btn("Mở chương", "open") : btn("Tạo bản dựng", "new")) +
            '</div><input type="hidden" value="' +
            i +
            '"></article>',
        )
        .join("");
    list.querySelectorAll("[data-chapter-filter]").forEach(
      (b) =>
        (b.onclick = () => {
          editor.bookFilter = b.dataset.chapterFilter;
          updateBookChapters(book, videos);
        }),
    );
    list.querySelectorAll("[data-do]").forEach(
      (b) =>
        (b.onclick = () => {
          const { i, v } =
            entries[Number(b.closest("article").querySelector("input").value)];
          if (b.dataset.do === "new") return createStoryVideos(i);
          if (b.dataset.do === "adapt") return openStoryAdaptModal(i);
          editor.chapterLayout = true;
          switchEditorView("films");
          studioState.selected = v.id;
          studioState.filter = "all";
          showPanel("muse-studio");
        }),
    );
  }
  const all = videos.flatMap((v) => v.scenes || []);
  el("msBookCost").innerHTML =
    "<h4>Lượt tạo đã ghi nhận</h4><dl><dt>Ảnh tạo thành công</dt><dd>" +
    all.reduce((n, s) => n + (s.image_generations || 0), 0) +
    "</dd><dt>Clip tạo thành công</dt><dd>" +
    all.reduce((n, s) => n + (s.clip_generations || 0), 0) +
    "</dd></dl><p>Chi phí tiền và hạn mức còn lại chưa được Muse cung cấp trong bản dựng này.</p>";
}

async function copyToReview(v) {
  const data = await editorApi(
    "/api/muse-studio/" + encodeURIComponent(v.id) + "/rebuild",
    "POST",
  );
  studioState.selected = data.id;
  studioState.filter = "all";
  await refreshMuseBoard();
}
const colorGradeLabels = {
  none: "Nguyên bản (không phủ màu)",
  cinema_teal_orange: "Điện ảnh Teal & Orange",
  warm_epic: "Sử thi ấm (Warm Epic)",
  vibrant_3d: "Hoạt hình 3D rực rỡ (Pixar/Disney)",
  moody_noir: "Kịch tính tương phản sâu (Moody Noir)",
  soft_film: "Phim nhựa cổ điển dịu mắt (Soft Film)",
};
const clipParallelModeLabels = {
  sequential: "Tuần tự toàn bộ (1 mạch nối khung cuối liên tục — an toàn nhất)",
  segment_parallel:
    "⚡ Song song theo phân đoạn (nhanh gấp 2–5x trên nhiều Chrome / tài khoản)",
  full_parallel:
    "🚀 Song song toàn bộ · Bỏ nối đuôi (tốc độ tối đa — mỗi cảnh dùng thẳng ảnh keyframe)",
};
const timingModeLabels = {
  match_speech:
    "Tự khớp theo lời đọc (giữ tốc độ đọc 1.0x, video kéo theo lời thoại)",
  strict_clip:
    "⏱️ Khóa chặt theo thời lượng clip (tăng nhẹ tốc độ đọc tối đa 1.35x, không lặp clip, đúng tổng giây)",
  auto_expand_clip:
    "Tự nâng thời lượng clip AI (5s → 8s/10s) cho vừa lời đọc trước khi gọi Muse",
};
const clipParallelNoteHtml =
  '<div class="ms-note-box">' +
  "<strong>📌 Lưu ý về chế độ dựng video song song:</strong>" +
  "<p>• <b>Tuần tự toàn bộ (mặc định):</b> Dựng từng cảnh 1 → 2 → 3… nối khung cuối liên tiếp toàn phim, mượt tuyệt đối ngay cả khi chỉ có 1 trình duyệt.</p>" +
  "<p>• <b>Song song theo phân đoạn:</b> Tự chia phim thành các phân đoạn độc lập (khi đổi bối cảnh / mốc 8 cảnh) và chạy song song trên Chrome Pool, trong từng phân đoạn vẫn nối khung cuối tuần tự.</p>" +
  "<p>• <b>🚀 Song song toàn bộ (Bỏ nối đuôi):</b> Không đợi khung cuối của cảnh trước — mỗi cảnh lấy thẳng ảnh keyframe đã duyệt để dựng video <b>song song tối đa tất cả trình duyệt cùng lúc</b> (nhanh gấp 3–5×, rất hợp phim dài nhiều cảnh).</p>" +
  "</div>";

async function chapterSettings(v) {
  const music = await editorApi("/api/music/list");
  const options = (items, value) =>
    items
      .map(
        ([k, t]) =>
          '<option value="' +
          esc(k) +
          '" ' +
          (k === value ? "selected" : "") +
          ">" +
          esc(t) +
          "</option>",
      )
      .join("");
  const check = (name, label, checked) =>
    '<label class="ms-check-row"><input type="checkbox" name="' +
    name +
    '" ' +
    (checked ? "checked" : "") +
    "><span>" +
    esc(label) +
    "</span></label>";
  dialog(
    "Thiết lập bản dựng",
    '<label>Giọng kể mặc định<select name="voice">' +
      voiceSelectHtml(v.voice, false) +
      "</select></label>" +
      '<label>Phụ đề<select name="subtitle_style">' +
      options(Object.entries(captionLabels), v.subtitle_style) +
      "</select></label>" +
      '<label>Vị trí<select name="subtitle_position">' +
      options(
        [
          ["bottom", "Dưới"],
          ["middle", "Giữa"],
          ["top", "Trên"],
        ],
        v.subtitle_position,
      ) +
      "</select></label>" +
      '<label>Nhạc nền<select name="music">' +
      options(
        [["", "Không dùng nhạc"], ...music.map((m) => [m.filename, m.name])],
        v.music || "",
      ) +
      "</select></label>" +
      '<label>Âm lượng nhạc<input name="volume" type="range" min="0" max="1" step="0.05" value="' +
      (v.volume ?? 0.15) +
      '"></label>' +
      '<label>Ảnh đầu cảnh<select name="reference_mode">' +
      options(
        [
          ["chain", "Nối khung cuối · neo lại mỗi 8 cảnh"],
          ["approved", "Luôn dùng ảnh đã duyệt"],
        ],
        v.reference_mode || "chain",
      ) +
      "</select></label>" +
      '<label>Khi mất khung nối<select name="chain_fallback_mode">' +
      options(
        [
          ["fallback_image", "Dùng ảnh neo của cảnh"],
          ["stop", "Dừng chuỗi để kiểm tra"],
          ["independent", "Tạo độc lập từ mô tả"],
        ],
        v.chain_fallback_mode || "fallback_image",
      ) +
      "</select></label>" +
      '<div class="ms-cinema-section"><h5>🎬 Hậu kỳ điện ảnh & Tối ưu tốc độ</h5>' +
      '<label>Bảng màu điện ảnh (Color LUT)<select name="color_grade">' +
      options(Object.entries(colorGradeLabels), v.color_grade || "none") +
      "</select></label>" +
      '<label>Âm thanh khi tạo clip Muse<select name="clip_audio_mode">' +
      options([["auto", "Theo cấu hình hiện tại"], ["narrated", "Lồng tiếng · tạo bản đọc trước"], ["native", "Dùng giọng và âm thanh của Muse"]], v.clip_audio_mode || "auto") +
      "</select></label>" +
      '<label>Khớp thời lượng clip & lời đọc<select name="timing_mode">' +
      options(
        Object.entries(timingModeLabels),
        v.timing_mode || "match_speech",
      ) +
      "</select></label>" +
      '<label>Chế độ dựng video AI (Tính năng #6)<select name="clip_parallel_mode">' +
      options(
        Object.entries(clipParallelModeLabels),
        v.clip_parallel_mode || "sequential",
      ) +
      "</select></label>" +
      clipParallelNoteHtml +
      check(
        "smart_pacing",
        "Tự làm chậm mượt khi lời kể dài hơn clip (Smart Pacing — bỏ giật vòng lặp)",
        v.smart_pacing !== false,
      ) +
      check(
        "smart_trim",
        "Tự cắt 0.1–0.45s đen/đứng hình đầu clip AI (Smart Seam Trim)",
        !!v.smart_trim,
      ) +
      check(
        "auto_ducking",
        "Nhạc nền tự hạ êm khi có lời kể (Auto-Ducking)",
        v.auto_ducking !== false,
      ) +
      check(
        "transition_sfx",
        "Thêm tiếng chuyển cảnh điện ảnh nhẹ (Whoosh SFX khi hòa tan)",
        !!v.transition_sfx,
      ) +
      check(
        "vision_qc",
        "AI Vision tự chấm đồng nhất & tự vẽ lại ảnh dưới 75 điểm",
        !!v.vision_qc,
      ) +
      '<label>Watermark kênh (tùy chọn, tối đa 40 ký tự)<input name="watermark_text" maxlength="40" placeholder="Ví dụ: @TenKenhCuaBan" value="' +
      esc(v.watermark_text || "") +
      '"></label></div>',
    async (data) => {
      await editorApi("/api/muse-studio/" + v.id + "/chapter-settings", "PUT", {
        voice: data.get("voice"),
        subtitle_style: data.get("subtitle_style"),
        subtitle_position: data.get("subtitle_position"),
        music: data.get("music") || "",
        reference_mode: data.get("reference_mode") || "chain",
        chain_fallback_mode: data.get("chain_fallback_mode") || "fallback_image",
        color_grade: data.get("color_grade") || "none",
        clip_audio_mode: data.get("clip_audio_mode") || "auto",
        timing_mode: data.get("timing_mode") || "match_speech",
        clip_parallel_mode: data.get("clip_parallel_mode") || "sequential",
        smart_pacing: data.has("smart_pacing"),
        smart_trim: data.has("smart_trim"),
        auto_ducking: data.has("auto_ducking"),
        transition_sfx: data.has("transition_sfx"),
        vision_qc: data.has("vision_qc"),
        watermark_text: String(data.get("watermark_text") || "").trim(),
        version: v.updated_at,
        volume: Number(data.get("volume")),
      });
      await refreshMuseBoard();
    },
  );
}
const kindLabels = {
  character: "Nhân vật",
  setting: "Bối cảnh",
  prop: "Đạo cụ",
};
function refFields(ref = {}, locked = false) {
  return (
    (locked
      ? ""
      : '<label>Loại<select name="kind" ' +
        (ref.id ? "disabled" : "") +
        ">" +
        Object.entries(kindLabels)
          .map(
            ([key, t]) =>
              '<option value="' +
              key +
              '" ' +
              (ref.kind === key ? "selected" : "") +
              ">" +
              t +
              "</option>",
          )
          .join("") +
        "</select></label>") +
    '<label>Tên<input name="name" required maxlength="100" value="' +
    esc(ref.name || "") +
    '" ' +
    (ref.id ? "readonly" : "") +
    "></label>" +
    '<label>Mô tả nhận dạng<textarea name="description" maxlength="1500">' +
    esc(ref.description || "") +
    "</textarea></label>" +
    '<label>Ảnh tham chiếu<input name="photo" type="file" ' +
    (locked ? "required" : "") +
    ' accept="image/png,image/jpeg,image/webp"></label>' +
    (locked
      ? ""
      : '<label>Giọng nhân vật<select name="voice"><option value="">Theo giọng kể</option>' +
        voiceSelectHtml(ref.voice || "", false) +
        "</select></label>")
  );
}
async function readReference(data, ref = {}) {
  let avatar = ref.avatar || "";
  if (data.get("photo")?.size)
    avatar = await uploadStudioFile(data.get("photo"));
  return {
    kind: data.get("kind") || ref.kind || "character",
    name: data.get("name"),
    description: data.get("description") || "",
    avatar,
    voice: data.get("voice") || "",
  };
}
async function loadStoryReferences(pid) {
  if (!pid) return;
  const box = el("storyReferences");
  try {
    const rows = await editorApi(
      "/api/story/projects/" + encodeURIComponent(pid) + "/references",
    );
    if (window.storyState.projectId !== pid) return;
    editor.refs = rows;
    const base =
      "/api/story/projects/" + encodeURIComponent(pid) + "/references";
    const edit = (ref) =>
      dialog(
        ref.id ? "Sửa tham chiếu" : "Thêm tham chiếu",
        refFields(ref),
        async (data) => {
          await editorApi(base, "PUT", await readReference(data, ref));
          await loadStoryReferences(pid);
        },
      );
    box.innerHTML =
      '<div class="studio-actions">' +
      btn("＋ Thêm", "add") +
      btn("Trích xuất từ truyện", "extract") +
      (rows.length
        ? btn(
            "Vẽ ảnh còn thiếu",
            "draw-refs",
            rows.every((r) => r.avatar),
          )
        : "") +
      "</div>" +
      Object.entries(kindLabels)
        .map(
          ([key, label]) =>
            '<section class="ms-ref-group"><h4>' +
            label +
            " · " +
            rows.filter((r) => r.kind === key).length +
            "</h4>" +
            rows
              .filter((r) => r.kind === key)
              .map(
                (r) =>
                  '<article data-id="' +
                  esc(r.id) +
                  '">' +
                  (r.avatar ? '<img alt="" src="' + esc(r.avatar) + '">' : "") +
                  "<div><strong>" +
                  esc(r.name) +
                  "</strong><p>" +
                  esc(r.description) +
                  "</p>" +
                  btn("Sửa", "edit") +
                  btn(r.avatar ? "Vẽ lại" : "Vẽ ảnh", "draw") +
                  "</div></article>",
              )
              .join("") +
            "</section>",
        )
        .join("");
    box.querySelectorAll("[data-do]").forEach(
      (b) =>
        (b.onclick = async () => {
          const op = b.dataset.do,
            r = rows.find((i) => i.id === b.closest("[data-id]")?.dataset.id);
          if (op === "add" || op === "edit") return edit(r || {});
          b.disabled = true;
          const label = b.textContent;
          b.textContent = "Đang xử lý…";
          try {
            if (op === "extract") await editorApi(base + "/extract", "POST");
            else
              for (const item of r ? [r] : rows.filter((i) => !i.avatar))
                await editorApi(base + "/" + item.id + "/draw", "POST");
          } catch (error) {
            reportFailure(error);
          } finally {
            b.disabled = false;
            b.textContent = label;
            await loadStoryReferences(pid);
          }
        }),
    );
  } catch (error) {
    if (window.storyState.projectId === pid) box.textContent = error.message;
  }
}
async function initWorkshop() {
  const box = el("msWorkshop");
  if (box.dataset.ready) return;
  box.dataset.ready = "1";
  const steps = [
    ["Viết theo skill", "Lời kể và prompt theo mẫu đã chọn."],
    ["Vẽ ảnh từng cảnh", "Dùng nhân vật khoá cứng khi dựng hình."],
    ["Duyệt ảnh", "Sửa prompt hoặc thay ảnh trước khi làm clip."],
    ["Video từ ảnh duyệt", "Muse bắt đầu từ đúng ảnh đã chốt."],
    ["Dựng phim có lời kể", "Ghép clip, giọng kể, phụ đề và nhạc nền."],
  ];
  box.innerHTML =
    '<section class="ms-work-head"><h3>Video dài theo skill</h3><div class="ms-steps">' +
    steps
      .map(
        ([title, desc], i) =>
          "<div><strong>" +
          Number(i + 1) +
          ". " +
          title +
          "</strong><small>" +
          desc +
          "</small></div>",
      )
      .join("") +
    "</div></section>" +
    '<div class="ms-work-layout"><aside class="ms-film"><h3>Skill của bạn</h3><div id="msSkills"></div><div class="studio-actions">' +
    btn("＋ Nạp skill", "import") +
    btn("Dán nội dung", "paste") +
    '</div><input hidden id="msSkillFile" type="file" accept=".txt,.md,.docx,.zip"></aside>' +
    '<form id="msBrief" class="ms-film"><h3>Từ ý tưởng đến phim</h3><label class="studio-field">Chủ đề / nội dung video<textarea maxlength="1500" name="topic" required rows="5" placeholder="Một câu là đủ. Ví dụ, người cha tìm con giữa trận Bạch Đằng khi đò chỉ còn một chỗ."></textarea></label>' +
    '<div class="studio-actions"><button class="btn" type="button" id="msSample">Dùng mẫu Bạch Đằng</button><button class="btn" type="button" id="msCopyBrief">Sao chép prompt cho AI</button></div>' +
    '<textarea hidden readonly id="msCopyText" rows="5" aria-label="Prompt để sao chép"></textarea>' +
    '<p><label><input type="checkbox" checked id="msAutoDirect" style="width:auto"> Tự chọn skill và đạo diễn</label></p><p id="msProposed"></p>' +
    '<details class="studio-details" id="msMore"><summary>Tuỳ chỉnh thời lượng, hình ảnh, nhân vật và giọng</summary>' +
    '<label class="studio-field">Mạch truyện<select name="story_mode"><option value="auto">Tự động theo skill và thời lượng</option><option value="short">Phim ngắn · Biến cố, đảo chiều, cao trào và kết</option><option value="classic">Theo khối cảnh</option></select></label>' +
    '<small>Chế độ phim ngắn dùng thêm một lượt lập dàn ý trước khi viết cảnh.</small>' +
    '<div class="studio-fields"><label class="studio-field">Độ dài <output id="msMinutes">2 phút</output><input type="range" name="minutes" min="1" max="20" value="2"></label>' +
    '<label class="studio-field">Mỗi cảnh dài<select name="seconds"><option>6</option><option selected>8</option><option>10</option><option>12</option></select></label></div>' +
    '<div class="studio-fields"><label class="studio-field">Khung hình<select name="ratio"><option>16:9</option><option>9:16</option><option>1:1</option></select></label>' +
    '<label class="studio-field">Giọng kể<select name="voice">' +
    (voiceSelectHtml("vi-VN-HoaiMyNeural", false) ||
      '<option value="vi-VN-HoaiMyNeural">Hoài My</option>') +
    "</select></label>" +
    '<label class="studio-field">Phong cách<select name="style" id="msWorkshopStyle"><option value="cinematic">Điện ảnh 4K siêu thực</option></select></label></div><div data-style-cards="msWorkshopStyle"></div>' +
    '<h4>Nhân vật khoá cứng <small id="msCastCount">0/6</small></h4><div class="studio-actions">' +
    btn("Từ thư viện", "cast") +
    btn("Từ ảnh", "portrait") +
    '</div><div id="msPortraits" class="studio-cast"></div>' +
    '<label class="studio-field" style="display:flex;align-items:center;gap:8px;cursor:pointer;margin:8px 0;"><input type="checkbox" name="dialogue_only" value="1" checked style="width:auto;margin:0;"><span><strong>Thuần thoại nhân vật</strong> (AI nói trực tiếp · không lời kể · không phụ đề)</span></label>' +
    '</details><p id="msEstimate"></p><small>Viết, chấm hình và tạo giọng có thể tính phí riêng. Phim dừng để kiểm tra nếu có cảnh chưa đạt.</small>' +
    '<div class="studio-actions"><button type="submit" class="btn">Chỉ viết kịch bản</button>' +
    '<button id="msProduce" disabled type="submit" class="btn btn-primary">Tự dựng MP4 và ảnh bìa</button></div><p role="status"></p></form></div>';
  let director;
  let chosen = "",
    cast = [];
  const refreshSkills = async () => {
    const skills = await editorApi("/api/muse-studio/skills");
    const list = el("msSkills");
    list.innerHTML =
      '<label class="studio-field">Skill cho phim<select><option value="">Theo thiết lập đạo diễn</option>' +
      skills
        .map((s) => '<option value="' + s.id + '">' + esc(s.name) + "</option>")
        .join("") +
      "</select></label>";
    const select = list.querySelector("select");
    select.value = chosen;
    director?.update();
    select.onchange = () => {
      chosen = select.value;
    };
  };
  const file = el("msSkillFile");
  box.querySelector("[data-do=import]").onclick = () => file.click();
  file.onchange = async () => {
    if (!file.files[0]) return;
    const data = new FormData();
    data.append("file", file.files[0]);
    try {
      const skill = await editorApi(
        "/api/muse-studio/skills/import",
        "POST",
        data,
      );
      chosen = skill.id;
      await refreshSkills();
    } catch (e) {
      reportFailure(e);
    } finally {
      file.value = "";
    }
  };
  box.querySelector("[data-do=paste]").onclick = () =>
    dialog(
      "Nạp skill",
      '<label>Tên skill<input name="name" maxlength="120" required></label><label>Nội dung hướng dẫn<textarea name="text" maxlength="40000" required rows="8"></textarea></label>',
      async (data) => {
        const skill = await editorApi(
          "/api/muse-studio/skills",
          "POST",
          Object.fromEntries(data),
        );
        chosen = skill.id;
        await refreshSkills();
      },
    );
  const form = el("msBrief");
  const showCast = () => {
    el("msCastCount").textContent = cast.length + "/6";
    const container = el("msPortraits");
    container.replaceChildren();
    cast.forEach((r, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn btn-ghost btn-sm";
      b.textContent = r.name + " ×";
      b.onclick = () => {
        cast.splice(i, 1);
        showCast();
      };
      container.append(b);
    });
  };
  form.querySelector("[data-do=portrait]").onclick = () => {
    if (cast.length >= 6) return showToast("Đã chọn sáu nhân vật.", "error");
    dialog("Khoá nhân vật từ ảnh", refFields({}, true), async (data) => {
      cast.push(await readReference(data));
      showCast();
    });
  };
  form.querySelector("[data-do=cast]").onclick = async () => {
    try {
      const chars = await editorApi("/api/characters");
      dialog(
        "Chọn nhân vật từ thư viện",
        chars
          .map(
            (c) =>
              '<label><span><input type="checkbox" name="id" value="' +
              esc(c.id) +
              '" ' +
              (cast.some((r) => r.id === c.id) ? "checked" : "") +
              "> " +
              esc(c.name) +
              "</span></label>",
          )
          .join("") || "<p>Thêm hồ sơ trong tab Nhân vật.</p>",
        (data) => {
          const picks = chars.filter((c) => data.getAll("id").includes(c.id));
          const next = [...cast.filter((c) => !c.id), ...picks];
          if (next.length > 6) throw Error("Chọn tối đa sáu nhân vật.");
          cast = next;
          showCast();
        },
      );
    } catch (e) {
      reportFailure(e);
    }
  };
  const estimate = () => {
    const n = Math.ceil((form.minutes.value * 60) / form.seconds.value);
    el("msMinutes").value = form.minutes.value + " phút";
    el("msEstimate").textContent =
      n + " cảnh · Tự dựng dùng tối đa " + (2 * n + 6) + " lượt gồm " + n + " ảnh, " + n + " clip và tối đa 6 chân dung";
  };
  form.minutes.oninput = estimate;
  form.seconds.onchange = estimate;
  estimate();
  let busy = false;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    const produce = e.submitter?.id === "msProduce";
    form.querySelectorAll("[type=submit]").forEach(b => b.disabled = true);
    try {
      const v = await editorApi("/api/muse-studio/workshop", "POST", {
        ...Object.fromEntries(new FormData(form)),
        ...director?.options(produce),
        minutes: Number(form.minutes.value),
        seconds: Number(form.seconds.value),
        dialogue_only: Boolean(form.dialogue_only?.checked),
        skill_id: chosen,
        cast_ids: cast.filter((r) => r.id).map((r) => r.id),
        portraits: cast.filter((r) => !r.id),
      });
      studioState.selected = v.id;
      if (v.warning) showToast("Đã lưu bản nháp. " + v.warning, "error");
      if (v.queued && form.dialogue_only.checked && !v.speech_check)
        showToast("Máy chưa có nhận dạng giọng để đối chiếu lời thoại.", "info");
      studioState.filter = "all";
      switchEditorView("films");
      await refreshMuseBoard();
    } catch (error) {
      form.querySelector("[role=status]").textContent = error.message;
    } finally {
      busy = false;
      form.querySelector("[type=submit]").disabled = false;
      director?.update();
    }
  };
  await loadStudioCatalog();
  await refreshSkills();
  try {
    director = studioDirector.setup(form, await editorApi("/api/muse-studio/director"), el("msSkills"));
  } catch (error) {
    el("msMore").open = true;
    el("msAutoDirect").checked = el("msAutoDirect").disabled = false;
    ["msAutoDirect", "msCopyBrief", "msSample"].forEach(id => el(id).disabled = true);
    form.querySelector("[role=status]").textContent = "Chưa tải được đạo diễn. Vẫn có thể viết kịch bản thủ công.";
  }
}
function reportFailure(error) {
  showToast(error.message || String(error), "error");
}
async function uploadStudioFile(file) {
  const data = new FormData();
  data.append("file", file);
  return (await editorApi("/api/upload-image", "POST", data)).url;
}
function mediaUrl(v, s, kind) {
  return (
    "/api/muse-studio/" +
    encodeURIComponent(v.id) +
    "/scenes/" +
    Number(s.index) +
    "/media/" +
    kind +
    "?v=" +
    encodeURIComponent(s[kind] || "")
  );
}
function switchEditorView(view) {
  editor.view = view;
  el("msWorkshop").hidden = view !== "skill";
  for (const id of ["msProject", "msBoard"]) {
    const node =
      id === "msProject" ? el(id).closest(".studio-toolbar") : el(id);
    node.hidden = view !== "films";
  }
  el("msAssistant").hidden = view !== "assistant";
  el("msDraft").hidden = view !== "create";
  if (view === "create") newStudioDraft();
  if (view === "assistant") {
    loadStudioCast("assistant");
    loadStudioCatalog();
  }
  if (view === "skill") initWorkshop().catch(reportFailure);
  document
    .querySelectorAll("[data-ms-view]")
    .forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.msView === view)),
    );
}
document
  .querySelectorAll("[data-ms-view]")
  .forEach((b) => (b.onclick = () => switchEditorView(b.dataset.msView)));
el("msStoryExample").onclick = async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const item = await editorApi("/api/muse-studio/examples/ben-lau", "POST", {});
    studioState.selected = item.id;
    studioState.filter = "all";
    switchEditorView("films");
    await refreshMuseBoard();
  } catch (err) {
    reportFailure(err);
  } finally {
    button.disabled = false;
  }
};
el("msAssistant").onsubmit = async (e) => {
  e.preventDefault();
  const form = e.currentTarget,
    button = form.querySelector("[type=submit]"),
    status = form.querySelector("[role=status]");
  const fields = Object.fromEntries(new FormData(form));
  button.disabled = true;
  try {
    status.textContent = "Đang tạo bản nháp…";
    const data = await editorApi("/api/muse-studio/assistant", "POST", {
      ...fields,
      count: Number(fields.count),
      seconds: Number(fields.seconds),
      cast_ids: selectedStudioCast("assistant"),
    });
    studioState.selected = data.id;
    studioState.filter = "all";
    switchEditorView("films");
    await refreshMuseBoard();
    status.textContent = "";
  } catch (err) {
    status.textContent = err.message;
  } finally {
    button.disabled = false;
  }
};
async function loadStudioCatalog() {
  try {
    editor.catalog ||= await editorApi("/api/muse-studio/catalog");
    document.querySelectorAll("[data-style-cards]").forEach((box) => {
      if (box.dataset.ready) return;
      const select = el(box.dataset.styleCards);
      if (!select) return;
      const active = select.value || "cinematic";
      editor.catalog.groups.forEach((g) =>
        g.styles.forEach((s) => {
          if (![...select.options].some((o) => o.value === s.id))
            select.add(new Option(s.name, s.id));
        }),
      );
      select.value = active;
      const icons = {
        cinematic: "🎬",
        review_product: "🛍",
        serial: "📖",
        ugc: "📱",
        luxury: "💎",
        stick: "✍",
        miniature: "🔎",
        forest_spirit: "🌿",
        "3d_pixar": "✨",
        anime: "☁",
        clay: "🧱",
        donghua: "⚔",
        cyberpunk: "⚡",
        pet: "🐾",
        asmr: "≈",
        history: "🏛",
        zen: "🪷",
        folk: "🌾",
        horror_dark: "☾",
        food: "🍜",
      };
      box.innerHTML =
        '<details class="studio-details ms-catalog"><summary>Chọn theo bảng phong cách</summary>' +
        editor.catalog.groups
          .map(
            (g) =>
              "<h4>" +
              esc(g.name) +
              '</h4><div class="ms-styles">' +
              g.styles
                .map(
                  (s) =>
                    '<button type="button" data-style="' +
                    esc(s.id) +
                    '"><span aria-hidden="true" class="ms-style-icon">' +
                    icons[s.id] +
                    "</span><strong>" +
                    esc(s.name) +
                    "</strong><small>" +
                    esc(s.description) +
                    "</small></button>",
                )
                .join("") +
              "</div>",
          )
          .join("") +
        "</details>";
      const sync = () =>
        box
          .querySelectorAll("[data-style]")
          .forEach((b) =>
            b.setAttribute(
              "aria-pressed",
              String(b.dataset.style === select.value),
            ),
          );
      box.querySelectorAll("[data-style]").forEach(
        (b) =>
          (b.onclick = () => {
            select.value = b.dataset.style;
            select.dispatchEvent(new Event("change"));
          }),
      );
      select.addEventListener("change", sync);
      box.dataset.ready = "1";
      sync();
    });
  } catch (error) {
    reportFailure(error);
  }
}
function dialog(title, html, save, label = "Lưu") {
  const dlg = document.createElement("dialog");
  dlg.className = "ms-dialog";
  dlg.innerHTML =
    "<form><h3>" +
    esc(title) +
    "</h3>" +
    html +
    '<p class="studio-error" role="alert"></p><footer>' +
    '<button type="button" class="btn btn-ghost" data-close>Đóng</button><button class="btn btn-primary" type="submit">' +
    esc(label) +
    "</button></footer></form>";
  document.body.append(dlg);
  dlg.addEventListener("close", () => dlg.remove());
  dlg.querySelector("[data-close]").onclick = () => dlg.close();
  dlg.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const form = e.currentTarget,
      b = form.querySelector("[type=submit]");
    b.disabled = true;
    try {
      await save(new FormData(form), form);
      dlg.close();
    } catch (error) {
      form.querySelector("[role=alert]").textContent = error.message;
    } finally {
      b.disabled = false;
    }
  };
  dlg.showModal();
  return dlg;
}

function hasMultipleMuseTurns(video, scene) {
  if (video.clip_audio_mode !== "native") return false;
  const speakers = new Map();
  for (const person of video.cast || []) {
    if (person.kind && person.kind !== "character") continue;
    for (const alias of [person.name, person.id, ...(person.aliases || [])].filter(Boolean)) {
      speakers.set(alias.trim().toLowerCase(), person);
    }
  }
  let previous = video.muse_narrator && scene.voiceover?.trim() ? ["", "narrator"] : null;
  for (const line of (scene.dialogue || "").split("\n")) {
    if (!line.trim()) continue;
    const colon = line.indexOf(":");
    const marker = (colon === -1 ? scene.characters?.[0] || "" : line.slice(0, colon)).trim().toLowerCase();
    const source = !speakers.has(marker) && marker.match(/^(.+?)\s*\[([a-z_]+)\]$/);
    const name = source ? source[1] : marker;
    const person = speakers.get(name);
    const current = [person?.name || name, source?.[2] || person?.muse_voice?.delivery || "on_screen"];
    if (previous && (current[0] !== previous[0] || current[1] !== previous[1])) return true;
    previous = current;
  }
  return false;
}

function castLocksDialog(video) {
  const cast = (video.cast || []).filter((person) => (person.kind || "character") === "character");
  const narrator = video.muse_narrator || {};
  const narratorFields =
    '<fieldset class="ms-cinema-section"><legend>Người kể ngôi thứ ba · ngoài hình</legend>' +
    '<p>Chọn Voice ID để Muse đọc nội dung ô Lời kể của mỗi cảnh.</p>' +
    '<label>Voice ID của người kể<input name="narrator_id" list="museVoiceCatalog" maxlength="160" value="' +
    esc(narrator.voice_id || "") + '" placeholder="Chọn hoặc dán avocado_v2:…"></label>' +
    '<div class="form-row cols-2"><label>Ngôn ngữ<input name="narrator_language" maxlength="24" value="' +
    esc(narrator.language || "vi") + '"></label>' +
    '<label>Tốc độ<input name="narrator_speed" type="number" min="0.01" step="any" value="' +
    esc(narrator.speed ?? 1) + '"></label></div>' +
    '<label>Mô tả giọng kể<textarea name="narrator_description" maxlength="600" rows="2" ' +
    'placeholder="Ví dụ: Nam trung niên, giọng Bắc, âm vực trầm, nhịp kể đều.">' +
    esc(narrator.description || "") + "</textarea></label></fieldset>";
  const fields = cast.map((person, index) => {
    const voice = person.muse_voice || {};
    const photo = person.avatar || person.character_sheet?.front || person.character_sheet?.closeup || person.character_sheet?.fullbody;
    return (
      '<fieldset class="ms-cinema-section"><legend>' + esc(person.name) + "</legend>" +
      (photo ? '<img loading="lazy" width="72" src="' + esc(photo) + '" alt="Ảnh đã khóa">' : "<p>Chưa có ảnh tham chiếu.</p>") +
      '<label>Ảnh tham chiếu<input type="file" name="photo_' + index + '" accept="image/png,image/jpeg,image/webp"></label>' +
      '<label>Voice ID của Muse<input name="muse_id_' + index + '" list="museVoiceCatalog" maxlength="160" value="' +
      esc(voice.voice_id || "") + '" placeholder="Chọn hoặc dán avocado_v2:…"></label>' +
      '<div class="form-row cols-2"><label>Ngôn ngữ<input name="lang_' + index + '" maxlength="24" value="' +
      esc(voice.language || "vi") + '"></label>' +
      '<label>Tốc độ<input name="speed_' + index + '" type="number" min="0.01" step="any" value="' +
      esc(voice.speed ?? 1) + '"></label></div>' +
      '<label>Nguồn thoại<select name="delivery_' + index + '">' +
      options(museDialogueSources, voice.delivery || "on_screen") + '</select></label></fieldset>'
    );
  }).join("");
  return dialog("Ảnh & giọng Muse", narratorFields + fields, async (data) => {
    const entries = [];
    for (const [index, person] of cast.entries()) {
      const file = data.get("photo_" + index);
      const upload = file?.size ? await uploadStudioFile(file) : "";
      entries.push({
        name: person.name, upload,
        muse_voice: museVoiceProfile(
          data.get("muse_id_" + index), data.get("lang_" + index), data.get("speed_" + index), data.get("delivery_" + index),
        ),
      });
    }
    const muse_narrator = museVoiceProfile(data.get("narrator_id"), data.get("narrator_language"), data.get("narrator_speed"));
    if (muse_narrator) muse_narrator.description = String(data.get("narrator_description") || "").trim();
    await editorApi("/api/muse-studio/" + encodeURIComponent(video.id) + "/cast-locks", "PUT", {
      version: video.updated_at,
      entries,
      muse_narrator,
    });
    await refreshMuseBoard();
  });
}

function listFilter(s, key) {
  return {
    all: true,
    missing: !s.frame,
    pending: !!s.frame && !s.frame_approved,
    image: !!s.frame_approved,
    video: !!s.clip,
    approved: !!s.approved,
    failed: !!s.error,
  }[key];
}
function timeLabel(seconds) {
  if (!Number.isFinite(seconds)) return "—";
  const n = Math.round(seconds);
  return Math.floor(n / 60) + ":" + String(n % 60).padStart(2, "0");
}
function drawGuidedBoard(board, v) {
  const scenes = v.scenes,
    busy = ["running", "queued"].includes(v.status),
    total = scenes.length;
  const filter = Object.hasOwn(editor.filters, studioState.filter)
    ? studioState.filter
    : "all";
  const rows = scenes.filter((s) => listFilter(s, filter));
  const counts = [
    scenes.filter((s) => s.prompt).length,
    scenes.filter((s) => s.frame).length,
    scenes.filter((s) => s.frame_approved).length,
    scenes.filter((s) => s.clip).length,
    scenes.filter((s) => s.approved).length,
  ];
  const [written, frames, approvedFrames, clips, approvedClips] = counts;
  const done = !!v.final_video_url;
  const chapter = !!v.story_project_id && editor.chapterLayout;
  const progress = [
    ["Trích xuất", written === total],
    [
      v.cast?.length ? "Ảnh tham chiếu" : "Không chọn tham chiếu",
      (v.cast || []).every((c) => !!c.avatar),
    ],
    ["Phân cảnh", written === total],
    ["Lồng tiếng", scenes.every((s) => s.speech)],
    ["Dựng hình", clips === total],
    ["Ghép video", done],
    ["Xuất bản", done],
  ];
  const anchored = scenes.filter((s) => s.frame && s.anchors?.length).length;
  const report = v.inspection || {},
    words = scenes.reduce(
      (n, s) =>
        n + (s.voiceover || "").trim().split(/\s+/).filter(Boolean).length,
      0,
    );
  const duration = scenes.reduce((n, s) => n + (s.duration || 0), 0);
  const prefix = "/api/batch-videos/" + encodeURIComponent(v.id);
  const preserved = new Map(
    [...board.querySelectorAll("audio,video")].map((n) => [
      n.getAttribute("src"),
      n,
    ]),
  );
  const stillMode = scenes.every(
    (s) => s.approved || (s.frame_approved && !s.clip),
  );
  const action = (text, verb, disabled = false, cls) =>
    btn(text, verb, busy || disabled, cls);
  let html =
    '<section class="ms-film"><header><div><h3>' +
    esc(v.title) +
    "</h3><p>" +
    words +
    " từ · " +
    total +
    " cảnh · " +
    esc(v.aspect_ratio) +
    " · " +
    timeLabel(done ? report.duration_s : duration) +
    (done ? "" : " dự kiến") +
    "</p></div>" +
    (v.story_project_id
      ? btn(chapter ? "Dạng bảng" : "Dạng chương", "layout")
      : "") +
    "</header>";
  html +=
    '<div class="ms-counts">' +
    ["Kịch bản", "Ảnh đã vẽ", "Ảnh đã duyệt", "Video đã làm", "Video đã duyệt"]
      .map(
        (t, i) =>
          "<div><small>" +
          t +
          "</small><strong>" +
          counts[i] +
          "/" +
          total +
          "</strong></div>",
      )
      .join("") +
    "</div>";
  const autoCast = (v.cast || []).filter((c) => c.auto_cast);
  const needsPortrait = autoCast.some((c) => !c.avatar);
  if (autoCast.length)
    html +=
      '<div class="studio-cast">' +
      autoCast
        .map(
          (c) =>
            '<label title="' +
            esc(c.description) +
            '">' +
            (c.avatar ? '<img alt="" src="' + esc(c.avatar) + '">' : "") +
            esc(c.name) +
            "</label>",
        )
        .join("") +
      "</div>";
  const arc = v.workshop?.arc;
  if (arc) {
    const fields = {hook:"Hai giây đầu",question:"Điều khán giả muốn biết",stakes:"Điều có thể mất",
      plant:"Chi tiết gieo trước",reversal:"Đảo chiều",choice:"Lựa chọn",payoff:"Hình ảnh kết"};
    html += '<details class="ms-film" open><summary><strong>Mạch truyện</strong></summary>' +
      Object.entries(fields).map(([k,label]) => '<p><strong>' + label + '</strong> · ' + esc(arc[k] || "") + '</p>').join("") +
      '</details>';
  }
  const estSpeechSec = (s) => {
    if (Number.isFinite(Number(s.speech_duration)) && Number(s.speech_duration) > 0)
      return { sec: Number(s.speech_duration), exact: true };
    const vo = String(s.voiceover || "").trim();
    const dlg = String(s.dialogue || "")
      .split(/\r?\n/)
      .map((l) => (l.includes(":") ? l.slice(l.indexOf(":") + 1) : l).trim())
      .filter(Boolean)
      .join(" ");
    const combined = dlg && !vo.toLowerCase().includes(dlg.toLowerCase()) ? (vo + " " + dlg).trim() : vo;
    const words = combined ? combined.split(/\s+/).length : 0;
    return words ? { sec: Math.round((words / 2.6 + 0.4) * 10) / 10, exact: false } : null;
  };
  const needsDurationFit = scenes.some((s) => {
    if (s.clip) return false;
    const info = estSpeechSec(s);
    return info && info.sec > Number(s.duration) + 0.35 && Number(s.duration) < 12;
  });
  html +=
    '<div class="studio-actions">' +
    (v.comic && !done ? action("Tiếp tục dựng truyện tranh", "comic") : "") +
    (needsPortrait ? action("Vẽ ảnh nhân vật", "portraits") : "") +
    (needsDurationFit ? action("⏱️ Khớp giây theo thoại", "fit-durations") : "") +
    (v.status === "draft" && v.studio_source && !v.workshop
      ? action("Sửa bản nháp", "draft")
      : "") +
    (v.workshop && written < total
      ? action("Viết tiếp kịch bản", "write", false, "btn-primary")
      : "") +
    action(
      "Vẽ ảnh còn thiếu",
      "images",
      needsPortrait || !scenes.some((s) => s.prompt && !s.frame),
    ) +
    action("Duyệt ảnh đã xong", "images-ok", frames === approvedFrames) +
    action("👁️ Chấm đồng nhất", "vision-qc-all", !frames) +
    action(
      "Làm video",
      "clips",
      !scenes.some((s) => s.frame_approved && !s.clip),
    ) +
    action("Duyệt video đã xong", "clips-ok", clips === approvedClips) +
    action("Ghép clip · giữ tiếng AI", "compose", approvedClips !== total) +
    action("Dựng phim có lời kể", "narrated", !stillMode, "btn-primary") +
    action("Ảnh & giọng Muse", "cast-locks") +
    (!v.comic ? action("Sản xuất tự động", "produce-film", done) +
      action("Kiểm tra clip", "audit-film", !clips) : "") +
    (done ? action("Chọn ảnh bìa", "film-covers") : "") +
    action("Thiết lập", "settings") +
    action("Dựng lại", "rebuild", written !== total) +
    "</div>";
  if (v.production_report) html += productionSummary(v.production_report);
  if (busy)
    html += '<p role="status">' + esc(v.current_step || "Đang xử lý") + "</p>";
  if (v.continuity_warnings?.length)
    html +=
      '<details open><summary>Lưu ý đồng nhất · ' +
      v.continuity_warnings.length +
      '</summary><div class="ms-warn-head"><span>Cảnh báo nhảy bối cảnh hoặc thời gian giữa các cảnh:</span>' +
      action("✨ Chèn cảnh cầu nối tự động", "bridge", written !== total) +
      "</div>" +
      v.continuity_warnings.map((t) => "<p>" + esc(t) + "</p>").join("") +
      "</details>";
  if (v.error) html += '<p class="studio-error">' + esc(v.error) + "</p>";
  html += "</section>";
  if (chapter)
    html +=
      '<section class="ms-film"><header><h4>Tiến trình dựng</h4>' +
      action("AI nhấn nhá giọng", "emphasis", !written) +
      "</header><p>" +
      progress.filter((x) => x[1]).length +
      '/7 bước hoàn tất</p><div class="ms-progress">' +
      progress
        .map(
          ([t, ok]) =>
            '<span class="' +
            (ok ? "ok" : "") +
            '">' +
            (ok ? "✓ " : "○ ") +
            t +
            "</span>",
        )
        .join("") +
      "</div><p>" +
      anchored +
      "/" +
      total +
      " ảnh cảnh đã dùng ảnh tham chiếu.</p></section>";
  html +=
    '<div class="studio-tabs">' +
    Object.entries(editor.filters)
      .map(
        ([k, t]) =>
          '<button type="button" data-ms-filter="' +
          k +
          '" aria-pressed="' +
          (filter === k) +
          '">' +
          t +
          " " +
          scenes.filter((s) => listFilter(s, k)).length +
          "</button>",
      )
      .join("") +
    "</div>";
  const beatRoleLabels = {
    HOOK:"Biến cố mở màn", STAKES:"Cái giá", ATTEMPT:"Hành động", PRESSURE:"Sức ép",
    REVERSAL:"Đảo chiều", DILEMMA:"Giằng co", CLIMAX:"Cao trào", CONSEQUENCE:"Hệ quả", PAYOFF:"Lời đáp",
    ESTABLISH_HOOK: "Mở màn",
    INCITING_ACTION: "Châm ngòi",
    REACTION: "Phản ứng",
    CONFRONT_COUNTER: "Đối chất",
    ESCALATION: "Đẩy cao trào",
    CLIMAX_TURN: "Đỉnh điểm",
    BRIDGE: "Cầu nối",
    NEW_BLOCK_ENTRY: "Sang đoạn mới",
    PAYOFF_CLIFFHANGER: "Chốt hạ",
  };
  const shot = (s) => {
    const previous = scenes[scenes.indexOf(s) - 1];
    const dialogueLines = String(s.dialogue || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const dialogueHtml = dialogueLines.length
      ? '<div class="ms-shot-dialogue" style="margin:8px 0;padding:8px 10px;border-radius:8px;background:var(--bg1, rgba(15,23,42,0.4));border:1px solid var(--border);font-size:13px;line-height:1.5;">' +
        dialogueLines
          .map((line) => {
            const sep = line.indexOf(":");
            if (sep > 0) {
              const speaker = line.slice(0, sep).trim();
              const text = line.slice(sep + 1).trim();
              return (
                '<div style="margin:2px 0;">💬 <b>' +
                esc(speaker) +
                "</b>: " +
                esc(text) +
                "</div>"
              );
            }
            return '<div style="margin:2px 0;">💬 ' + esc(line) + "</div>";
          })
          .join("") +
        "</div>"
      : "";
    const voiceoverText = String(s.voiceover || "").trim();
    const voiceoverHtml = voiceoverText
      ? '<p class="ms-shot-vo">🎙️ ' + esc(voiceoverText) + "</p>"
      : "";
    const speechHtml =
      dialogueHtml || voiceoverHtml
        ? dialogueHtml + voiceoverHtml
        : s.comic_panel
          ? ""
          : "<p>" +
            esc(s.prompt ? "Cảnh không có lời thoại" : "Đang chờ kịch bản") +
            "</p>";
    const index = Number(s.index),
      state = s.error
        ? "error"
        : s.approved
          ? "approved"
          : s.clip
            ? "clip"
            : s.frame_approved
              ? "image-approved"
              : s.frame
                ? "image"
                : "empty",
      st = s.error
        ? "Có lỗi"
        : s.approved
          ? "Video đã duyệt"
          : s.clip
            ? "Chờ duyệt video"
            : s.frame_approved
              ? "Ảnh đã duyệt"
              : s.frame
                ? "Chờ duyệt ảnh"
                : "Chưa có ảnh";
    return (
      '<article class="ms-shot" data-state="' +
      state +
      '" data-index="' +
      index +
      '"><header><span class="ms-index">' +
      index +
      "</span><div><strong>" +
      esc(s.title || "Cảnh " + index) +
      "</strong><small>" +
      Number(s.duration) +
      " giây" +
      (s.beat_role
        ? " · 🎬 " + esc(beatRoleLabels[s.beat_role] || s.beat_role)
        : "") +
      (() => {
        const sp = estSpeechSec(s);
        if (!sp) return "";
        const over = sp.sec - Number(s.duration);
        const tag = " · 🎙️ " + (sp.exact ? "" : "~") + sp.sec.toFixed(1) + "s";
        return over > 0.35
          ? tag +
              '<span class="ms-dur-warn" title="Lời đọc dài hơn clip; chọn Khóa chặt theo clip trong Thiết lập hoặc bấm Khớp giây theo thoại">⚠️ +' +
              over.toFixed(1) +
              "s</span>"
          : tag;
      })() +
      '</small></div><span class="ms-badge">' +
      st +
      "</span></header>" +
      (s.change ? '<div style="padding:8px 12px"><strong>' + esc(s.change) + '</strong>' +
        '<details><summary>Chỉ đạo cảnh</summary><p>' + esc(s.staging || "") +
        '</p><p>Âm thanh · ' + esc(s.sound || "") + '</p></details></div>' : "") +
      '<div class="ms-pair"><div><div class="ms-media" style="position:relative;">' +
      (s.frame
        ? '<img loading="lazy" src="' +
          mediaUrl(v, s, "frame") +
          '" alt="Ảnh mở đầu cảnh ' +
          index +
          '">'
        : s.comic_panel
          ? '<img loading="lazy" src="' +
            mediaUrl(v, s, "comic_panel") +
            '" alt="Khung truyện gốc cảnh ' +
            index +
            '" style="opacity:0.92;">' +
            '<span style="position:absolute;left:6px;bottom:6px;background:rgba(15,23,42,0.82);color:#fbbf24;font-size:10px;padding:2px 6px;border-radius:6px;pointer-events:none;">Khung gốc · chờ tô màu</span>'
          : "<span>Ảnh mở đầu</span>") +
      "</div>" +
      '<div class="ms-tools">' +
      action(
        s.frame_approved ? "Bỏ duyệt" : "Duyệt ảnh",
        "image-ok",
        !s.frame,
      ) +
      action(
        s.frame ? "Vẽ lại" : "Vẽ ảnh",
        "image",
        needsPortrait || !s.prompt,
      ) +
      "</div></div>" +
      '<div><div class="ms-media">' +
      (s.clip
        ? '<video controls playsinline preload="metadata" src="' +
          mediaUrl(v, s, "clip") +
          '"></video>'
        : "<span>" +
          (s.frame_approved ? "Sẵn sàng tạo clip" : "Duyệt ảnh trước") +
          "</span>") +
      "</div>" +
      '<div class="ms-tools">' +
      (s.clip
        ? action(s.approved ? "Bỏ duyệt" : "Duyệt clip", "clip-ok")
        : "") +
      action(s.clip ? "Tạo lại" : "Làm video", "clip", !s.frame_approved) +
      "</div></div></div>" +
      (s.clip && v.clip_audio_mode === "native"
        ? "<details><summary>Nghe đối chiếu trước khi duyệt</summary><p>" +
          esc(s.dialogue || "Cảnh chỉ có tiếng môi trường và chuyển động.") +
          "</p>" +
          (previous?.clip
            ? '<a target="_blank" rel="noopener" href="' + mediaUrl(v, previous, "clip") + '">Xem và nghe cảnh trước</a>'
            : "") +
          "</details>"
        : "") +
      (s.stale_join
        ? '<p class="studio-error">Khung cuối cảnh trước đã đổi. Xem lại mối nối.</p>'
        : "") +
      (s.qc?.passed === false
        ? '<p class="studio-error">QC · ' +
          esc((s.qc.issues || []).join(" · ")) +
          "</p>"
        : "") +
      (s.visual_qc && Number.isFinite(Number(s.visual_qc.score))
        ? '<div class="ms-vqc-badge ' +
          (s.visual_qc.passed !== false ? "ok" : "warn") +
          '">' +
          (s.visual_qc.passed !== false ? "👁️ Vision QC · " : "⚠️ Vision QC · ") +
          Number(s.visual_qc.score) +
          "/100" +
          (s.visual_qc.issues?.length
            ? " — " + esc(s.visual_qc.issues.join(" · "))
            : "") +
          "</div>"
        : "") +
      (s.comic_panel
        ? '<details><summary>' +
          esc(s.title || "Khung truyện gốc") +
          '</summary><p><a target="_blank" rel="noopener" href="' +
          mediaUrl(v, s, "comic_panel") +
          '">Mở ảnh khung gốc</a>' +
          (s.comic_source_color === false ? " · Khung đen trắng, màu được tô theo hồ sơ" : "") +
          "</p>" +
          (s.comic_lines || []).map((line) =>
            "<p><b>" + esc(line.speaker || "Chưa xác định người nói") +
            "</b> · " + esc(line.text) + "</p>"
          ).join("") +
          "</details>"
        : "") +
      (s.reference_source
        ? "<small>Ảnh đã gửi · " +
          esc(
            {
              anchor: "Ảnh neo gốc",
              last_frame: "Khung cuối cảnh trước",
              fallback_image: "Ảnh neo dự phòng",
              independent: "Tạo từ mô tả",
            }[s.reference_source],
          ) +
          "</small>"
        : "") +
      (s.previous_take?.clip
        ? '<details><summary>' + (s.previous_take.before_voice_split ? "Xem cảnh trước khi tách thoại" : "So sánh với bản trước") +
          '</summary><video controls src="' +
          mediaUrl(v, s, "previous_clip") +
          "&take=" +
          encodeURIComponent(s.previous_take.clip) +
          '"></video>' +
          (s.previous_take.before_voice_split ? "" : action("Khôi phục bản trước", "restore")) +
          action("Bỏ bản trước", "discard_previous") +
          "</details>"
        : "") +
      speechHtml +
      (s.speech
        ? '<audio controls preload="none" src="' +
          mediaUrl(v, s, "speech") +
          '"></audio>'
        : "") +
      '<div class="ms-tools">' +
      action("Sửa", "edit", !s.prompt) +
      (hasMultipleMuseTurns(v, s) ? action("Tách lượt thoại Muse", "split-voice-turns") : "") +
      action(s.speech ? "Đọc lại" : "Đọc thử", "speech", !(s.voiceover || s.dialogue || s.comic_lines?.length)) +
      action("Thay ảnh", "replace", !s.prompt) +
      action("👁️ Chấm đồng nhất", "vision_qc", !s.frame) +
      (s.frame_approved
        ? '<a class="btn btn-ghost btn-sm" download href="/api/muse-studio/' +
          encodeURIComponent(v.id) +
          "/scenes/" +
          index +
          '/handoff">Gói bàn giao cảnh</a>'
        : "") +
      "</div>" +
      (s.error ? '<p class="studio-error">' + esc(s.error) + "</p>" : "") +
      "<details><summary>Prompt của cảnh</summary><p>" +
      esc(s.used_prompt || s.prompt || "") +
      "</p></details></article>"
    );
  };
  const checks = [
    ["Có hình", !!report.width],
    ["Có âm thanh", !!report.has_audio],
    ["Có thời lượng", report.duration_s > 0],
    ["Đúng số cảnh", approvedClips === total || stillMode],
    ...(v.include_subtitles === false ? [] : [["Có phụ đề", !!v.srt_url]]),
    ["Âm lượng lời kể", report.lufs >= -24 && report.lufs <= -10],
    ["Đỉnh âm thanh", Number.isFinite(report.peak) && report.peak <= -1],
  ];
  const output =
    '<aside class="ms-output"><h4>Bản dựng</h4>' +
    (done
      ? '<video controls src="' +
        prefix +
        "/video?v=" +
        v.updated_at +
        '"></video>' +
        '<div class="ms-thumb-box"><img loading="lazy" src="/api/muse-studio/' +
        encodeURIComponent(v.id) +
        "/thumbnail?v=" +
        v.updated_at +
        '" alt="Smart Thumbnail" onerror="this.closest(\'.ms-thumb-box\').hidden=true"></div>' +
        '<div class="studio-actions"><a class="btn btn-ghost" href="' +
        prefix +
        '/video" download>Tải MP4</a>' +
        '<a class="btn btn-ghost" href="/api/muse-studio/' +
        encodeURIComponent(v.id) +
        '/thumbnail" download="' +
        esc(v.id) +
        '_thumbnail.jpg">Tải Thumbnail</a>' +
        (v.srt_url ? '<a class="btn btn-ghost" href="' + prefix + '/subtitles" download>Phụ đề SRT</a>' : "") +
        '<a class="btn btn-ghost" href="/api/factory/publish-pack/' +
        encodeURIComponent(v.id) +
        '" download>Gói đăng bài</a>' +
        action("Sửa trong trình dựng", "timeline") +
        "</div>" +
        "<h4>Kiểm định thành phẩm</h4><p>" +
        checks.filter((x) => x[1]).length +
        "/" + checks.length + " mục đạt</p><dl><dt>Thời lượng</dt><dd>" +
        timeLabel(report.duration_s) +
        "</dd><dt>Khung hình</dt><dd>" +
        esc(report.width || "—") +
        " × " +
        esc(report.height || "—") +
        "</dd><dt>Độ to</dt><dd>" +
        (report.lufs ?? "—") +
        " LUFS</dd><dt>Đỉnh thực</dt><dd>" +
        (report.peak ?? "—") +
        " dBTP</dd></dl><details><summary>Kết quả đo</summary>" +
        checks
          .map(([t, ok]) => "<p>" + (ok ? "✓ " : "○ ") + t + "</p>")
          .join("") +
        "</details>"
      : "<p>Phim xem trước và kết quả kiểm định sẽ hiện sau khi ghép.</p>") +
    "</aside>";
  html +=
    '<div class="' +
    (chapter ? "ms-chapter" : "ms-board-layout") +
    '"><div class="ms-grid">' +
    (rows.map(shot).join("") || "<p>Chưa có cảnh trong bộ lọc này.</p>") +
    "</div>" +
    output +
    "</div>";
  board.innerHTML = html;
  board.querySelectorAll("video,audio").forEach((n) => {
    const old = preserved.get(n.getAttribute("src"));
    if (old) n.replaceWith(old);
  });
  board.querySelectorAll("[data-ms-filter]").forEach(
    (b) =>
      (b.onclick = () => {
        studioState.filter = b.dataset.msFilter;
        drawMuseBoard();
      }),
  );
  board
    .querySelectorAll("[data-do]")
    .forEach(
      (b) => (b.onclick = () => guidedAction(v, b).catch(reportFailure)),
    );
}
async function stage(v, action, indexes = [], extra = {}) {
  try {
    await editorApi(
      "/api/muse-studio/" + encodeURIComponent(v.id) + "/actions",
      "POST",
      {
        action,
        indexes,
        version: v.updated_at,
        ...(action === "image" && {
          max_concurrent: Math.max(1, Math.min(12, parseInt(el("cfgConcurrent").value, 10) || 6)),
        }),
        ...extra,
      },
    );
  } finally {
    await refreshMuseBoard();
  }
}
function productionSummary(r) {
  const rows = Object.entries(r.scenes || {});
  const count = rows.filter(([, s]) => s.passed).length;
  const title = r.finished ? (r.passed ? "Đã kiểm tra" : "Cần xem lại") : "Đang kiểm tra";
  return '<details class="ms-review"' + (r.finished && !r.passed ? ' open' : '') +
    '><summary>' + title + ' · ' + count + '/' + rows.length + ' cảnh đạt</summary>' +
    (r.error ? '<p class="studio-error">' + esc(r.error) + '</p>' : '') +
    (r.cover_error ? '<p>Ảnh bìa · ' + esc(r.cover_error) + '</p>' : '') +
    (r.counts ? '<p>Đã dùng ' + Object.values(r.counts).reduce((a,b) => a+b,0) + '/' +
      Number(r.budget) + ' lượt tạo tư liệu</p>' : '') +
    rows.map(([idx,s]) => '<p><strong>Cảnh ' + esc(idx) + '</strong> · ' +
      (s.passed ? 'Đạt' : esc(s.error || (s.issues || []).join(' · ') || 'Chưa xác minh')) +
      (s.motion ? ' · Hình ' + Number(s.motion.score) + '/100' : '') +
      (s.speech && !s.speech.passed ? '<br>Kịch bản — ' + esc(s.speech.expected) +
        '<br>Nghe được — ' + esc(s.speech.transcript || 'Không rõ') : '') + '</p>').join('') +
    '</details>';
}

async function productionDialog(v, audit) {
  const url = "/api/muse-studio/" + encodeURIComponent(v.id) + "/production";
  const info = await editorApi(url);
  const canImport = !v.scenes.some(s => s.frame || s.clip || s.speech);
  const speech = info.speech && v.clip_audio_mode === "native";
  const remaining = v.scenes.reduce((sum,s) => sum + Number(!s.clip) + Number(!s.frame), 0) +
    (v.scenes.some(s => !s.frame) ? (v.cast || []).filter(c => c.auto_cast && !c.avatar).length : 0);
  const options = audit
    ? '<p>Giữ nguyên phim và trạng thái duyệt. Mặc định chỉ kiểm tra kỹ thuật trên máy.</p>' +
      '<label><input type="checkbox" name="motion"> Gửi các khung hình mẫu tới Muse để so nhân vật, đạo cụ và điểm nối</label>'
    : '<p>Viết phần còn thiếu, dựng và kiểm tra qua Muse, sau đó xuất khi mọi cảnh đạt. Hạn mức tính theo lượt tạo tư liệu, không bao gồm lệnh viết, chấm điểm hay chi phí dịch vụ.</p>' +
      '<label>Giới hạn lượt tạo ảnh và clip<input type="number" min="0" max="600" required name="budget" value="' +
      Math.min(remaining, 600) + '"></label>' +
      '<label>Lượt dựng lại tối đa mỗi cảnh trong hạn mức<input type="number" min="0" max="2" name="retries" value="0" required></label>' +
      '<label>Số luồng tối đa<input type="number" min="1" max="12" name="workers" value="5" required></label>' +
      (canImport && info.sources.length ? '<label>Nhập nhân vật và giọng từ tập<select name="source"><option value="">Giữ hồ sơ hiện tại</option>' +
        info.sources.map(s => '<option value="' + esc(s.id) + '">' + esc(s.title) + '</option>').join('') +
        '</select></label>' : '') +
      '<label>Ghi nhớ xuyên tập<textarea name="notes" maxlength="1200" placeholder="Ánh sáng, trang phục, đạo cụ và hành động cuối tập trước">' +
      esc(info.notes) + '</textarea></label>' +
      '<label><input type="checkbox" name="cover" checked> Chọn ảnh bìa từ 3 phương án, giữ bìa riêng đã có</label>' +
      '<label><input type="checkbox" name="subtitles" checked> Xuất phụ đề</label>' +
      (info.pending.length ? '<p>Mặc định tìm lại lượt cũ bằng mã đã lưu. Nếu thiếu mã hoặc cảnh thay đổi, quy trình sẽ dừng.</p><label><input type="checkbox" name="ack"> Tôi đã kiểm tra lượt chưa xác nhận (' +
        esc(info.pending.join(', ')) + ') và cho phép gửi mới</label>' : '');
  return dialog(audit ? "Kiểm tra clip đã dựng" : "Sản xuất tập phim",
    options + (speech ? '<label><input type="checkbox" name="speech" ' + (audit ? '' : 'checked') + '> Chép lời Việt trên máy và so với kịch bản</label>' +
      (audit ? '' : '<p>Nếu clip quá dài, Studio chỉ cắt khi giữ trọn câu khớp kịch bản rồi kiểm tra lại. Lượt dựng lại dùng hạn mức đã chọn. Sai khác từ ngữ cần nghe duyệt.</p>') :
      '<p>Đối chiếu thoại cần tiếng gốc Muse và mô hình Whisper trên máy.</p>') +
    '<p>Chấm hình mẫu không xác nhận khớp môi từng khung. Phần thoại sai khác cần nghe lại.</p>',
    async data => {
      await editorApi(url, "POST", { version:v.updated_at, mode:audit ? "audit" : "produce",
        budget:Number(data.get("budget") || 0), retries:Number(data.get("retries") || 0),
        workers:Number(data.get("workers") || 2), speech_check:data.has("speech"),
        motion_check:!audit || data.has("motion"), notes:data.get("notes") || "",
        source_episode:data.get("source") || "", cover:data.has("cover"),
        subtitles:data.has("subtitles"), acknowledge_pending:data.has("ack") });
      await refreshMuseBoard();
    }, audit ? "Kiểm tra" : "Bắt đầu sản xuất");
}

async function episodeCovers(v) {
  const url = "/api/muse-studio/" + encodeURIComponent(v.id) + "/covers";
  const { choices, generation } = await editorApi(url, "POST", {version:v.updated_at});
  return dialog("Chọn ảnh bìa",
    '<p>Ảnh được xếp theo độ sáng và độ nét. Khi lưu, ảnh đã chọn sẽ thay bìa cũ và được giữ khi xuất lại.</p>' +
    choices.map((c,i) => '<label><input type="radio" name="cover" value="' + Number(c.index) +
      '"' + (i ? '' : ' checked') + '> Giây ' + Number(c.second) +
      '<img alt="Phương án ' + (i+1) + '" style="width:100%;max-height:200px;object-fit:contain" src="' +
      url + '/' + Number(c.index) + '?v=' + encodeURIComponent(generation) + '"></label>').join(""),
    async data => {
      await editorApi(url, "POST", {version:v.updated_at, generation, selected:Number(data.get("cover"))});
      await refreshMuseBoard();
    }, "Dùng ảnh này");
}

async function guidedAction(v, b) {
  const op = b.dataset.do,
    scenes = v.scenes,
    i = Number(b.closest("[data-index]")?.dataset.index),
    s = scenes.find((x) => x.index === i);
  const targets = (f) => scenes.filter(f).map((x) => x.index);
  if (op === "produce-film" || op === "audit-film") return productionDialog(v, op === "audit-film");
  if (op === "film-covers") return episodeCovers(v);
  if (op === "layout") {
    editor.chapterLayout = !editor.chapterLayout;
    studioState.stamp = "";
    drawMuseBoard();
    return;
  }
  if (op === "draft") return editStudioDraft(v);
  if (op === "rebuild") return copyToReview(v);
  if (op === "timeline") return openCurrentBatchInShotDesk(v.id);
  if (op === "settings") return chapterSettings(v);
  if (op === "cast-locks") return castLocksDialog(v);
  if (op === "split-voice-turns") {
    return dialog("Tách lượt thoại Muse",
      "<p>Studio giữ thứ tự lời, tách góc cận người nói và tạo góc cắt cho giọng ngoài hình. Bạn cần tạo và duyệt ảnh cho góc mới. Tổng thời lượng có thể tăng.</p>",
      async () => {
        await editorApi("/api/muse-studio/" + encodeURIComponent(v.id) + "/scenes/" + i + "/split-voice-turns", "POST", {version: v.updated_at});
        await refreshMuseBoard();
      }, "Tách cảnh");
  }
  if (op === "edit") {
    const cast = (v.cast || []).filter((person) => (person.kind || "character") === "character");
    const dialogNode = dialog(
      "Sửa cảnh " + i,
      '<label>Prompt và góc máy<textarea name="prompt" required maxlength="5000">' +
        esc(s.prompt) +
        "</textarea></label>" +
        '<label>Lời kể<textarea name="voiceover" maxlength="3000">' +
        esc(s.voiceover) +
        '</textarea></label><label>Giọng kể<select name="voice">' +
        (v.cast || [])
          .filter((c) => c.voice)
          .map(
            (c) =>
              '<option value="' +
              esc(c.voice) +
              '">Giọng ' +
              esc(c.name) +
              "</option>",
          )
          .join("") +
        voiceSelectHtml(s.voice || v.voice, false) +
        "</select></label>" +
        (v.workshop?.story_mode === "short" ?
          '<label>Diễn biến mới<textarea name="change" maxlength="300">' + esc(s.change || "") + '</textarea></label>' +
          '<label>Dàn cảnh và điểm cắt<textarea name="staging" maxlength="300">' + esc(s.staging || "") + '</textarea></label>' +
          '<label>Âm thanh<textarea name="sound" maxlength="300">' + esc(s.sound || "") + '</textarea></label>' : '') +
        '<label>Nhân vật xuất hiện (tên trong thư viện, cách nhau bằng dấu phẩy)<input name="characters" value="' +
        esc((s.characters || []).join(", ")) +
        '"></label>' +
        '<label>Bối cảnh và thời điểm<input name="setting" maxlength="500" value="' +
        esc(s.setting || "") +
        '"></label>' +
        (cast.length && v.clip_audio_mode === "native" ? '<label>Nguồn cho lượt thoại mới<select data-speaker-source>' +
          options([["", "Theo hồ sơ nhân vật"], ...museDialogueSources], "") + "</select></label>" : "") +
        (cast.length ? '<label>Thêm người nói<select data-speaker>' +
          options([["", "Chọn nhân vật"], ...cast.map((person) => [
            person.name, person.name + (v.clip_audio_mode === "native"
              ? (person.muse_voice?.voice_id ? " · " + person.muse_voice.voice_id : " · Chưa khóa giọng Muse")
              : ""),
          ])], "") + "</select></label>" : "") +
        '<label>Thoại nhân vật (mỗi dòng ghi tên và lời thoại)<textarea name="dialogue">' +
        esc(s.dialogue || "") +
        "</textarea></label>" +
        '<label><span><input name="new_segment" type="checkbox" ' +
        (s.new_segment ? "checked" : "") +
        "> Bắt đầu phân đoạn mới</span></label>" +
        '<label>Chuyển sang cảnh sau<select name="transition_out"><option value="dissolve">Hòa tan</option><option value="cut" ' +
        (s.transition_out === "cut" ? "selected" : "") +
        ">Cắt thẳng</option></select></label>" +
        '<label>Thời lượng (giây)<input name="duration" type="number" min="1" max="60" required value="' +
        Number(s.duration) +
        '"></label>',
      (data) =>
        stage(v, "edit", [i], {
          ...Object.fromEntries(data),
          characters: String(data.get("characters") || "")
            .split(",")
            .map((n) => n.trim())
            .filter(Boolean),
          new_segment: data.has("new_segment"),
          duration: Number(data.get("duration")),
        }),
    );
    const speaker = dialogNode.querySelector("[data-speaker]");
    if (speaker) speaker.onchange = () => {
      if (!speaker.value) return;
      const dialogue = dialogNode.querySelector('[name="dialogue"]');
      const source = dialogNode.querySelector("[data-speaker-source]")?.value;
      const role = source ? " [" + source + "]" : "";
      dialogue.value = dialogue.value.trimEnd() + (dialogue.value.trim() ? "\n" : "") + speaker.value + role + ": ";
      dialogue.focus();
      speaker.value = "";
    };
    return dialogNode;
  }
  if (
    op === "clip-ok" &&
    !s.approved &&
    (s.stale_join || s.qc?.passed === false)
  )
    return dialog(
      "Duyệt cảnh có cảnh báo QC",
      "<p>" +
        esc(
          [
            ...(s.qc?.issues || []),
            ...(s.stale_join ? ["Khung cuối cảnh trước đã đổi."] : []),
          ].join(" · "),
        ) +
        "</p>",
      () => stage(v, "approve_clip", [i], { approved: true, accept_qc: true }),
      "Đã xem cảnh, chấp nhận",
    );
  if (op === "replace")
    return dialog(
      "Thay ảnh mở đầu",
      '<label>Ảnh của cảnh<input required type="file" name="file" accept="image/png,image/jpeg,image/webp"></label>',
      async (data) =>
        stage(v, "replace", [i], {
          upload: await uploadStudioFile(data.get("file")),
        }),
    );
  if (op === "fit-durations") {
    b.disabled = true;
    try {
      const res = await editorApi(
        "/api/muse-studio/" + encodeURIComponent(v.id) + "/fit-durations",
        "POST",
        { version: v.updated_at },
      );
      await refreshMuseBoard();
      if (res.updated > 0)
        showToast(
          "Đã tự nâng thời lượng cho " +
            res.updated +
            " cảnh chưa dựng clip để khớp lời đọc.",
          "success",
        );
      else showToast("Tất cả cảnh chưa dựng clip đã khớp thời lượng lời đọc.", "info");
    } finally {
      b.disabled = false;
    }
    return;
  }
  if (op === "bridge") {
    b.disabled = true;
    try {
      const res = await editorApi(
        "/api/muse-studio/" + encodeURIComponent(v.id) + "/bridge-shots",
        "POST",
        { version: v.updated_at },
      );
      await refreshMuseBoard();
      if (res.inserted > 0)
        showToast(
          "Đã chèn " +
            res.inserted +
            " cảnh cầu nối tự động (tổng " +
            res.scenes +
            " cảnh).",
          "success",
        );
      else
        showToast("Không còn bước nhảy bối cảnh/thời gian cần chèn cầu nối.", "info");
    } finally {
      b.disabled = false;
    }
    return;
  }
  const voiceTurnNote = (warnings) => warnings.length
    ? "<p>Cảnh " + esc(warnings.join(", ")) +
      " có nhiều lượt thoại. Dùng Tách lượt thoại Muse để dựng riêng từng lượt và giảm lẫn người nói.</p>"
    : "";
  if (op === "clip" && s && hasMultipleMuseTurns(v, s)) {
    return dialog("Làm video AI", voiceTurnNote([i]), () => stage(v, "clip", [i]), "Dựng trong một clip");
  }
  if (op === "clips") {
    const pending = targets((s) => s.frame_approved && !s.clip);
    if (!pending.length) return;
    const voiceWarnings = scenes.filter((s) => pending.includes(s.index) && hasMultipleMuseTurns(v, s)).map((s) => s.index);
    if (pending.length === 1) {
      return voiceWarnings.length
        ? dialog("Làm video AI", voiceTurnNote(voiceWarnings), () => stage(v, "clip", pending), "Dựng trong một clip")
        : stage(v, "clip", pending);
    }
    const defaultMode = v.clip_parallel_mode || "sequential";
    const defaultWorkers = Math.max(
      2,
      Math.min(6, parseInt(el("cfgConcurrent")?.value, 10) || 3),
    );
    return dialog(
      "Làm video AI (" + pending.length + " cảnh)",
      voiceTurnNote(voiceWarnings) +
        '<label>Chế độ dựng video AI (Tính năng #6)<select name="clip_parallel_mode">' +
        Object.entries(clipParallelModeLabels)
          .map(
            ([k, t]) =>
              '<option value="' +
              esc(k) +
              '" ' +
              (k === defaultMode ? "selected" : "") +
              ">" +
              esc(t) +
              "</option>",
          )
          .join("") +
        "</select></label>" +
        clipParallelNoteHtml +
        '<label>Số luồng phân đoạn song song (chỉ áp dụng khi chọn Song song theo phân đoạn)<input name="max_concurrent" type="number" min="1" max="12" value="' +
        defaultWorkers +
        '"></label>',
      (data) =>
        stage(v, "clip", pending, {
          clip_parallel_mode:
            data.get("clip_parallel_mode") || "sequential",
          max_concurrent: Math.max(
            1,
            Math.min(12, Number(data.get("max_concurrent")) || defaultWorkers),
          ),
        }),
      "Bắt đầu làm video",
    );
  }
  const multi = {
    emphasis: ["emphasis", targets((s) => s.voiceover)],
    "vision-qc-all": ["vision_qc", targets((s) => !!s.frame)],
    images: ["image", targets((s) => s.prompt && !s.frame)],
    "images-ok": [
      "approve_image",
      targets((s) => s.frame && !s.frame_approved),
    ],
    clips: ["clip", targets((s) => s.frame_approved && !s.clip)],
    "clips-ok": [
      "approve_clip",
      targets(
        (s) => s.clip && !s.approved && !s.stale_join && s.qc?.passed !== false,
      ),
    ],
  };
  b.disabled = true;
  try {
    if (multi[op]) await stage(v, ...multi[op]);
    else if (op === "image-ok" || op === "clip-ok")
      await stage(
        v,
        op === "image-ok" ? "approve_image" : "approve_clip",
        [i],
        { approved: !(op === "image-ok" ? s.frame_approved : s.approved) },
      );
    else if (op === "compose" || op === "narrated") {
      const narrated = op === "narrated";
      const useStills = narrated && scenes.some((scene) => !scene.approved);
      const noSubs = v.include_subtitles === false;
      const note = useStills
        ? "<p>Các cảnh chưa có clip sẽ dùng ảnh đã duyệt có chuyển động nhẹ.</p>"
        : "";
      return dialog(
        narrated ? "Dựng phim có lời kể" : "Ghép clip · giữ tiếng AI",
        note +
          '<label>Phụ đề<select name="subtitles"><option value="yes"' +
          (noSubs ? "" : " selected") +
          ">" +
          (narrated ? "Gắn phụ đề và xuất SRT" : "Xuất tệp SRT riêng") +
          '</option><option value="no"' +
          (noSubs ? " selected" : "") +
          ">Không phụ đề</option></select></label>",
        (data) => stage(v, op, [], {
          include_subtitles: data.get("subtitles") === "yes",
          allow_stills: useStills,
        }),
        "Xuất phim",
      );
    } else await stage(v, op, s ? [i] : []);
  } finally {
    b.disabled = false;
  }
}

// Local suggestions. The form is sent only when the user submits it.
const studioDirector = (() => {
  function normalize(text) {
    return " " + text.toLowerCase().normalize("NFD").replace(/\p{Mark}/gu, "")
      .replace(/đ/g, "d").replace(/[^a-z0-9]+/g, " ").trim() + " ";
  }

  function suggest(text, recipes) {
    const topic = normalize(text);
    let best = null, score = 0;
    for (const recipe of recipes) {
      let value = 0;
      for (const phrase of recipe.keywords) {
        const key = normalize(phrase);
        const pos = topic.indexOf(key);
        if (pos !== -1) value += 1 + (pos < 48 ? 2 : 0) + key.length / 40;
      }
      if (value > score) { best = recipe; score = value; }
    }
    return best;
  }

  function prompt(template, idea, settings) {
    return template.replace(/\{\{(IDEA|SETTINGS)\}\}/g, (_, key) =>
      key === "IDEA" ? idea.trim() || "[Điền ý tưởng trong một câu]" : settings);
  }

  function setup(form, catalog, skills) {
    const field = name => form.elements.namedItem(name);
    const controls = ["ratio", "style", "dialogue_only"];
    const edited = new Set();
    let applying = false, selected = null;
    const auto = document.getElementById("msAutoDirect");
    const hint = document.getElementById("msProposed");
    const sample = document.getElementById("msSample");
    const result = form.querySelector("[role=status]");
    const details = document.getElementById("msMore");
    const skill = () => skills.querySelector("select");
    const settings = () => [
      skill()?.value ? skill().selectedOptions[0].textContent : selected?.name || "Theo chủ đề",
      field("minutes").value + " phút", field("seconds").value + " giây/cảnh",
      field("ratio").value, field("style").selectedOptions[0]?.textContent,
      field("dialogue_only").checked ? "thuần thoại nhân vật, không lời kể" : "một giọng kể, không thoại nhân vật",
    ].join(" · ");

    function update() {
      const topic = field("topic").value;
      sample.disabled = !!topic.trim();
      const manual = skill()?.value;
      selected = auto.checked && !manual ? suggest(topic, catalog.recipes) : null;
      const preset = manual ? catalog.recipes.find(r => r.name === skill().selectedOptions[0].textContent) : selected;
      applying = true;
      if (auto.checked) {
        for (const key of controls) {
          if (edited.has(key)) continue;
          const input = field(key);
          if (key === "dialogue_only") input.checked = preset?.dialogue_only ?? true;
          else {
            const value = preset?.[key] || (key === "ratio" ? "16:9" : "cinematic");
            if (input.value !== value && [...input.options].some(o => o.value === value)) {
              input.value = value;
              input.dispatchEvent(new Event("change"));
            }
          }
        }
      }
      applying = false;
      field("voice").disabled = field("dialogue_only").checked;
      hint.textContent = settings();
      document.getElementById("msProduce").disabled = !auto.checked;
      if (!auto.checked) details.open = true;
    }

    for (const key of [...controls, "minutes", "seconds"]) {
      field(key).addEventListener(key === "minutes" ? "input" : "change", () => {
        if (applying) return;
        edited.add(key);
        update();
      });
    }
    field("topic").addEventListener("input", update);
    auto.addEventListener("change", update);
    skills.addEventListener("change", update);
    sample.onclick = () => {
      if (!field("topic").value.trim()) field("topic").value = catalog.example;
      update();
    };
    document.getElementById("msCopyBrief").onclick = async () => {
      const text = prompt(catalog.template, field("topic").value, settings());
      const backup = document.getElementById("msCopyText");
      backup.hidden = true;
      try {
        await navigator.clipboard.writeText(text);
        result.textContent = "Đã sao chép. Dán vào AI rồi dán đoạn trả lời vào ô chủ đề.";
      } catch {
        backup.hidden = false;
        backup.value = text;
        backup.select();
        result.textContent = "Nhấn Ctrl+C để sao chép prompt đã chọn.";
      }
    };
    update();
    return { update, options(produce) {
      const preset = selected || catalog.recipes.find(r => r.name === skill()?.selectedOptions[0]?.textContent);
      const n = Math.ceil(field("minutes").value * 60 / field("seconds").value);
      return {
        auto_direct: auto.checked, recipe: selected?.slug || "",
        production_budget: produce ? 2 * n + 6 : 0,
        story_mode: auto.checked && field("story_mode").value === "auto" && preset?.story_mode === "classic"
          ? "classic" : field("story_mode").value,
      };
    }};
  }
  return { setup, suggest, prompt };
})();

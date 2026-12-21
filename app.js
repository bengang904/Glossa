/**
 * Glossa Web — pure frontend, offline-first
 * Bergamot WASM + local models under models/
 * Optional: download more pairs with download_models.py
 */

(() => {
  "use strict";

  const PIVOT = "en";
  const MODELS_BASE = "models/";

  const LANG_NAMES = {
    af: "Afrikaans",
    ar: "العربية",
    az: "Azərbaycan",
    be: "Беларуская",
    bg: "Български",
    bn: "বাংলা",
    bs: "Bosanski",
    ca: "Català",
    cs: "Čeština",
    da: "Dansk",
    de: "Deutsch",
    el: "Ελληνικά",
    en: "English",
    es: "Español",
    et: "Eesti",
    eu: "Euskara",
    fa: "فارسی",
    fi: "Suomi",
    fr: "Français",
    gl: "Galego",
    gu: "ગુજરાતી",
    he: "עברית",
    hi: "हिन्दी",
    hr: "Hrvatski",
    hu: "Magyar",
    id: "Bahasa Indonesia",
    is: "Íslenska",
    it: "Italiano",
    ja: "日本語",
    kn: "ಕನ್ನಡ",
    ko: "한국어",
    lt: "Lietuvių",
    lv: "Latviešu",
    ml: "മലയാളം",
    mr: "मराठी",
    ms: "Bahasa Melayu",
    nb: "Norsk Bokmål",
    nl: "Nederlands",
    nn: "Norsk Nynorsk",
    pl: "Polski",
    pt: "Português",
    ro: "Română",
    ru: "Русский",
    sk: "Slovenčina",
    sl: "Slovenščina",
    sq: "Shqip",
    sr: "Српски",
    sv: "Svenska",
    ta: "தமிழ்",
    te: "తెలుగు",
    th: "ไทย",
    tl: "Tagalog",
    tr: "Türkçe",
    ug: "ئۇيغۇرچە",
    uk: "Українська",
    ur: "اردو",
    vi: "Tiếng Việt",
    "zh-Hans": "中文（简体）",
    "zh-Hant": "中文（繁體）",
  };

  const $ = (id) => document.getElementById(id);
  const sourceLangEl = $("source-lang");
  const targetLangEl = $("target-lang");
  const sourceTextEl = $("source-text");
  const targetTextEl = $("target-text");
  const translateBtn = $("translate-btn");
  const btnLabel = $("btn-label");
  const statusEl = $("status");
  const engineStatus = $("engine-status");
  const progressWrap = $("progress-wrap");
  const progressFill = $("progress-fill");
  const progressText = $("progress-text");
  const sourceCount = $("source-count");
  const targetCount = $("target-count");
  const inferTime = $("infer-time");

  let worker = null;
  let msgId = 0;
  const pending = new Map();
  let localPairs = {};
  let availablePairs = new Set();
  let availableLangs = new Set();
  let ready = false;
  let busy = false;
  const loadedRoutes = new Set();

  function sendWorker(type, payload = {}) {
    return new Promise((resolve, reject) => {
      const id = ++msgId;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, type, ...payload });
    });
  }

  function initWorker() {
    return new Promise(async (resolve, reject) => {
      try {
        worker = new Worker("bergamot-worker.js");
        worker.onmessage = (ev) => {
          const msg = ev.data;
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(new Error(msg.error || "Worker error"));
        };
        worker.onerror = (err) => {
          console.error(err);
          reject(err);
        };

        const wasmResp = await fetch("bergamot-translator.wasm");
        if (!wasmResp.ok) throw new Error("无法加载 bergamot-translator.wasm");
        const wasm = await wasmResp.arrayBuffer();
        await sendWorker("init", { wasm });
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  }

  function pairKey(src, tgt) {
    return src + "->" + tgt;
  }

  async function loadLocalManifest() {
    const resp = await fetch(MODELS_BASE + "manifest.json");
    if (!resp.ok) {
      throw new Error(
        "未找到 models/manifest.json。请先运行: python3 download_models.py en-zh"
      );
    }
    const json = await resp.json();
    localPairs = json.pairs || {};
    availablePairs = new Set(Object.keys(localPairs));
    availableLangs = new Set();
    for (const key of availablePairs) {
      const [s, t] = key.split("->");
      availableLangs.add(s);
      availableLangs.add(t);
    }
    if (availablePairs.size === 0) {
      throw new Error("manifest.json 中没有语言模型，请运行 download_models.py 下载");
    }
  }

  function routeFor(src, tgt) {
    if (src === tgt) return null;
    if (availablePairs.has(pairKey(src, tgt))) {
      return { key: pairKey(src, tgt), models: [pairKey(src, tgt)] };
    }
    if (src !== PIVOT && tgt !== PIVOT) {
      const a = pairKey(src, PIVOT);
      const b = pairKey(PIVOT, tgt);
      if (availablePairs.has(a) && availablePairs.has(b)) {
        return { key: src + "->" + PIVOT + "->" + tgt, models: [a, b] };
      }
    }
    return null;
  }

  async function fetchLocalBuffer(path, compressed) {
    const resp = await fetch(MODELS_BASE + path);
    if (!resp.ok) throw new Error("无法加载本地模型文件: " + path);
    const buf = await resp.arrayBuffer();
    const needDecompress =
      compressed === true ||
      (typeof path === "string" && path.endsWith(".zst"));
    if (!needDecompress) return buf;
    if (typeof fzstd === "undefined" || !fzstd.decompress) {
      throw new Error("缺少 fzstd.js，无法解压 .zst 模型");
    }
    const out = fzstd.decompress(new Uint8Array(buf));
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  }

  async function prepareModelInput(pairK) {
    const meta = localPairs[pairK];
    if (!meta) throw new Error("本地无此模型: " + pairK);

    const fileBuffers = {};
    const entries = Object.entries(meta.files);
    let i = 0;
    for (const [ft, filename] of entries) {
      i++;
      setProgress((i / entries.length) * 80, "加载本地模型 " + pairK + " · " + ft);
      fileBuffers[ft] = await fetchLocalBuffer(filename, meta.compressed);
    }

    return {
      sourceLanguage: meta.sourceLanguage,
      targetLanguage: meta.targetLanguage,
      modelName: meta.modelName,
      files: fileBuffers,
    };
  }

  async function ensureRoute(route) {
    if (loadedRoutes.has(route.key)) return;
    const inputs = [];
    for (const mk of route.models) {
      inputs.push(await prepareModelInput(mk));
    }
    setProgress(90, "装载到翻译引擎…");
    await sendWorker("load-route", { routeKey: route.key, models: inputs });
    loadedRoutes.add(route.key);
    setProgress(100, "就绪");
  }

  function setStatus(text, type) {
    statusEl.textContent = text || "";
    statusEl.className = "status" + (type ? " " + type : "");
  }

  function setProgress(pct, text) {
    progressWrap.hidden = false;
    progressFill.style.width = Math.min(100, Math.max(0, pct)) + "%";
    progressText.textContent = text || "";
  }

  function hideProgress() {
    progressWrap.hidden = true;
    progressFill.style.width = "0%";
  }

  function fillLangSelects() {
    const langs = [...availableLangs].sort((a, b) => {
      const na = LANG_NAMES[a] || a;
      const nb = LANG_NAMES[b] || b;
      return na.localeCompare(nb, "zh");
    });

    const makeOptions = (selected) =>
      langs
        .map((code) => {
          const name = LANG_NAMES[code] || code;
          const sel = code === selected ? " selected" : "";
          return (
            '<option value="' +
            code +
            '"' +
            sel +
            ">" +
            name +
            " (" +
            code +
            ")</option>"
          );
        })
        .join("");

    const preferSrc = availableLangs.has("zh-Hans")
      ? "zh-Hans"
      : availableLangs.has("en")
        ? "en"
        : langs[0];
    const preferTgt =
      preferSrc === "zh-Hans" && availableLangs.has("en")
        ? "en"
        : preferSrc === "en" && availableLangs.has("zh-Hans")
          ? "zh-Hans"
          : langs.find((l) => l !== preferSrc) || langs[0];

    sourceLangEl.innerHTML = makeOptions(preferSrc);
    targetLangEl.innerHTML = makeOptions(preferTgt);
  }

  function updateCharCounts() {
    sourceCount.textContent = sourceTextEl.value.length;
    targetCount.textContent = targetTextEl.value.length;
  }

  async function doTranslate() {
    if (busy || !ready) return;
    const src = sourceLangEl.value;
    const tgt = targetLangEl.value;
    const text = sourceTextEl.value;
    if (!text.trim()) {
      setStatus("请输入要翻译的文本", "error");
      return;
    }
    if (src === tgt) {
      targetTextEl.value = text;
      updateCharCounts();
      setStatus("源语言与目标语言相同", "success");
      return;
    }

    const route = routeFor(src, tgt);
    if (!route) {
      setStatus(
        "本地未打包该语言对。运行: python3 download_models.py " +
          src +
          "->" +
          tgt,
        "error"
      );
      return;
    }

    busy = true;
    translateBtn.disabled = true;
    btnLabel.textContent = "翻译中…";
    setStatus("");
    targetTextEl.value = "";
    inferTime.textContent = "—";

    try {
      setProgress(5, "读取本地模型…");
      await ensureRoute(route);

      const htmlMode =
        document.querySelector('input[name="mode"]:checked')?.value === "html";
      const fragments = text.split("\n");

      setProgress(95, "正在翻译…");
      const result = await sendWorker("translate", {
        routeKey: route.key,
        fragments,
        html: htmlMode,
      });

      targetTextEl.value = result.fragments.join("\n");
      updateCharCounts();
      inferTime.textContent = Math.round(result.inferenceMs) + " ms";
      setStatus("翻译完成（完全本地）", "success");
    } catch (err) {
      console.error(err);
      setStatus("翻译失败: " + err.message, "error");
    } finally {
      busy = false;
      translateBtn.disabled = false;
      btnLabel.textContent = "翻译";
      hideProgress();
    }
  }

  function bindEvents() {
    translateBtn.addEventListener("click", doTranslate);
    sourceTextEl.addEventListener("input", updateCharCounts);

    $("clear-source").addEventListener("click", () => {
      sourceTextEl.value = "";
      targetTextEl.value = "";
      updateCharCounts();
      setStatus("");
    });

    $("paste-source").addEventListener("click", async () => {
      try {
        const t = await navigator.clipboard.readText();
        sourceTextEl.value = t;
        updateCharCounts();
      } catch {
        setStatus("无法读取剪贴板，请手动粘贴", "error");
      }
    });

    $("copy-target").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(targetTextEl.value);
        setStatus("已复制到剪贴板", "success");
      } catch {
        setStatus("复制失败", "error");
      }
    });

    $("swap-langs").addEventListener("click", () => {
      const s = sourceLangEl.value;
      const t = targetLangEl.value;
      sourceLangEl.value = t;
      targetLangEl.value = s;
      if (targetTextEl.value) {
        const tmp = sourceTextEl.value;
        sourceTextEl.value = targetTextEl.value;
        targetTextEl.value = tmp;
        updateCharCounts();
      }
    });

    sourceTextEl.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        doTranslate();
      }
    });
  }

  async function main() {
    bindEvents();
    engineStatus.textContent = "正在初始化…";
    engineStatus.className = "badge loading";
    setStatus("正在加载本地引擎与模型清单…");

    try {
      await Promise.all([initWorker(), loadLocalManifest()]);
      fillLangSelects();
      ready = true;
      translateBtn.disabled = false;
      engineStatus.textContent = "离线就绪";
      engineStatus.className = "badge ready";
      const langLabel = [...availableLangs]
        .map((c) => LANG_NAMES[c] || c)
        .join(" / ");
      setStatus(
        "完全离线 · 已打包 " +
          availablePairs.size +
          " 个语言对（" +
          langLabel +
          "）"
      );
    } catch (err) {
      console.error(err);
      engineStatus.textContent = "初始化失败";
      engineStatus.className = "badge";
      setStatus("初始化失败: " + err.message, "error");
    }
  }

  main();
})();

/**
 * Glossa Web — pure frontend, offline-first
 * Bergamot WASM + local models under models/
 * Optional: download more pairs with download_models.py
 */

(() => {
  "use strict";

  const PIVOT = "en";
  const MODELS_BASE = "models/";
  const MODEL_CACHE_NAME = "glossa-model-files-v1";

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
  let persistentStorageRequest = null;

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

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
    if (bytes < 1024) return bytes + " B";
    const units = ["KB", "MB", "GB", "TB"];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    return value.toFixed(2) + " " + units[unit];
  }

  async function readModelResponse(resp, onProgress, sourceLabel) {
    const totalHeader = resp.headers.get("content-length");
    const total = totalHeader ? Number(totalHeader) : 0;
    let received = 0;
    let buf;

    if (resp.body && resp.body.getReader) {
      const reader = resp.body.getReader();
      const chunks = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        onProgress?.(received, total, false, sourceLabel);
      }
      const bytes = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      buf = bytes.buffer;
    } else {
      buf = await resp.arrayBuffer();
      received = buf.byteLength;
      onProgress?.(received, total, false, sourceLabel);
    }

    onProgress?.(received, total, true, sourceLabel);
    return buf;
  }

  async function fetchLocalBuffer(path, compressed, onProgress) {
    const url = new URL(MODELS_BASE + path, document.baseURI).href;
    let buf;
    let cache = null;

    if ("caches" in window) {
      try {
        if (navigator.storage && navigator.storage.persist && !persistentStorageRequest) {
          persistentStorageRequest = navigator.storage.persist().catch(() => false);
        }
        if (persistentStorageRequest) await persistentStorageRequest;
        cache = await caches.open(MODEL_CACHE_NAME);
        const cached = await cache.match(url);
        if (cached) {
          buf = await readModelResponse(cached, onProgress, "浏览器缓存");
        }
      } catch (error) {
        console.warn("模型缓存读取失败，将尝试网络获取:", error);
        cache = null;
      }
    }

    if (!buf) {
      const resp = await fetch(url, { cache: "no-cache" });
      if (!resp.ok) throw new Error("无法加载本地模型文件: " + path);
      buf = await readModelResponse(resp, onProgress, "网络");

      if (cache) {
        try {
          const cacheHeaders = new Headers(resp.headers);
          cacheHeaders.delete("content-length");
          cacheHeaders.set("content-length", String(buf.byteLength));
          await cache.put(url, new Response(buf.slice(0), {
            status: 200,
            headers: cacheHeaders
          }));
        } catch (error) {
          console.warn("模型已加载，但写入浏览器缓存失败:", error);
        }
      }
    }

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
    for (const [ft, filename] of entries) {
      fileBuffers[ft] = await fetchLocalBuffer(filename, meta.compressed, (received, total, done, sourceLabel) => {
        const pct = total > 0 ? Math.min(100, received / total * 100) : null;
        const detail = total > 0
          ? `${formatBytes(received)} / ${formatBytes(total)} · ${pct.toFixed(1)}%`
          : `${formatBytes(received)} · 总大小未知`;
        const action = sourceLabel === "浏览器缓存" ? "读取缓存" : "下载模型";
        setProgress(pct === null ? 0 : pct, `${action} ${pairK} · ${ft} · ${detail}`, pct === null);
        if (done) setProgress(100, `${sourceLabel === "浏览器缓存" ? "缓存读取完成" : "文件接收完成"} ${pairK} · ${ft} · ${detail}`);
      });
    }

    return {
      sourceLanguage: meta.sourceLanguage,
      targetLanguage: meta.targetLanguage,
      modelName: meta.modelName,
      files: fileBuffers,
    };
  }

  async function ensureRoute(route) {
    const status = await sendWorker("status");
    if (status.loaded.includes(route.key)) {
      loadedRoutes.add(route.key);
      return;
    }

    loadedRoutes.delete(route.key);
    const inputs = [];
    for (const mk of route.models) {
      inputs.push(await prepareModelInput(mk));
    }

    setProgress(90, "装载到翻译引擎…");
    const result = await sendWorker("load-route", {
      routeKey: route.key,
      models: inputs
    });

    if (!result.loaded.includes(route.key)) {
      throw new Error("翻译路线加载失败: " + route.key);
    }

    loadedRoutes.add(route.key);
    setProgress(100, "就绪");
  }

  function setStatus(text, type) {
    statusEl.textContent = text || "";
    statusEl.className = "status" + (type ? " " + type : "");
  }

  function setProgress(pct, text, indeterminate = false) {
    progressWrap.hidden = false;
    progressFill.classList.toggle("indeterminate", indeterminate);
    progressFill.style.width = indeterminate ? "35%" : Math.min(100, Math.max(0, pct)) + "%";
    progressText.textContent = text || "";
  }

  function hideProgress() {
    progressWrap.hidden = true;
    progressFill.style.width = "0%";
    progressFill.classList.remove("indeterminate");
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

      const fragments = text.split("\n");

      setProgress(95, "正在翻译…");
      const result = await sendWorker("translate", {
        routeKey: route.key,
        fragments,
        html: false,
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

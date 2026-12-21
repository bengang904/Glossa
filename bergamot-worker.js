"use strict";
(() => {
  // src/engine/bergamot.worker.ts
  var workerSelf = self;
  var FILE_ALIGNMENTS = {
    model: 256,
    lex: 64,
    vocab: 64,
    srcvocab: 64,
    trgvocab: 64
  };
  var MAX_LOADED_MODELS = 3;
  var bergamot = null;
  var service = null;
  var models = /* @__PURE__ */ new Map();
  var routes = /* @__PURE__ */ new Map();
  var clock = 0;
  workerSelf.importScripts("bergamot-translator.js");
  workerSelf.onmessage = async (event) => {
    const message = event.data;
    try {
      const result = await handle(message);
      const response = { id: message.id, ok: true, result };
      workerSelf.postMessage(response);
    } catch (error) {
      const response = {
        id: message.id,
        ok: false,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      };
      workerSelf.postMessage(response);
    }
  };
  async function handle(message) {
    switch (message.type) {
      case "init":
        await initialize(message.wasm);
        return { loaded: true };
      case "load-route":
        loadRoute(message.routeKey, message.models);
        return { routeKey: message.routeKey, loaded: [...routes.keys()] };
      case "translate":
        return translate(message.routeKey, message.fragments, message.html);
      case "unload-route":
        unloadRoute(message.routeKey);
        return { loaded: [...routes.keys()] };
      case "status":
        return {
          engine: Boolean(bergamot),
          loaded: [...routes.keys()],
          models: [...models.keys()],
          heapBytes: bergamot?.HEAP8?.buffer.byteLength ?? 0
        };
    }
  }
  function initialize(wasm) {
    if (bergamot) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const module = loadBergamot({
        // Start small and let the heap grow; Mozilla measured lower peak memory this way.
        INITIAL_MEMORY: 40 * 1024 * 1024,
        wasmBinary: wasm,
        print: () => {
        },
        printErr: (line) => console.warn("[glossa engine]", line),
        onAbort(reason) {
          if (settled) return;
          settled = true;
          reject(new Error(`Bergamot aborted: ${String(reason)}`));
        },
        onRuntimeInitialized() {
          queueMicrotask(() => {
            if (settled) return;
            settled = true;
            bergamot = module;
            service = new module.BlockingService({ cacheSize: 0 });
            resolve();
          });
        }
      });
    });
  }
  function requireEngine() {
    if (!bergamot || !service) {
      throw new Error("Engine is not initialised");
    }
    return bergamot;
  }
  var modelKey = (input) => `${input.sourceLanguage}->${input.targetLanguage}`;
  function loadRoute(routeKey, inputs) {
    const engine = requireEngine();
    if (inputs.length === 0 || inputs.length > 2) {
      throw new Error(`A route needs one or two models, got ${inputs.length}`);
    }
    const keys = inputs.map(modelKey);
    const missing = inputs.filter((input) => !models.has(modelKey(input)));
    evictFor(missing.length, new Set(keys));
    const built = [];
    try {
      for (const input of missing) {
        const memory = [];
        let model;
        try {
          model = constructModel(engine, input, memory);
        } catch (error) {
          for (const block of memory) block.delete();
          throw error;
        }
        models.set(modelKey(input), { model, memory, lastUsed: ++clock });
        built.push(modelKey(input));
      }
    } catch (error) {
      const inUse = new Set([...routes.values()].flat());
      for (const key of built) if (!inUse.has(key)) dropModel(key);
      throw error;
    }
    const now = ++clock;
    for (const key of keys) models.get(key).lastUsed = now;
    routes.set(routeKey, keys);
  }
  function constructModel(engine, input, memoryOut) {
    const aligned = {};
    for (const [fileType, buffer] of Object.entries(input.files)) {
      const block = new engine.AlignedMemory(buffer.byteLength, FILE_ALIGNMENTS[fileType]);
      block.getByteArrayView().set(new Uint8Array(buffer));
      aligned[fileType] = block;
      memoryOut.push(block);
    }
    if (!aligned.model) {
      throw new Error(`Model ${input.modelName} has no model file`);
    }
    const vocabs = new engine.AlignedMemoryList();
    if (aligned.vocab) {
      vocabs.push_back(aligned.vocab);
    } else if (aligned.srcvocab && aligned.trgvocab) {
      vocabs.push_back(aligned.srcvocab);
      vocabs.push_back(aligned.trgvocab);
    } else {
      throw new Error(`Model ${input.modelName} has no vocabulary`);
    }
    const config = marianConfig({
      "beam-size": "1",
      normalize: "1.0",
      "word-penalty": "0",
      "max-length-break": "128",
      "mini-batch-words": "1024",
      workspace: "128",
      "max-length-factor": "2.0",
      "skip-cost": "true",
      "cpu-threads": "0",
      quiet: "true",
      "quiet-translation": "true",
      "gemm-precision": input.modelName.endsWith("intgemm8.bin") ? "int8shiftAll" : "int8shiftAlphaAll",
      alignment: "soft"
    });
    return new engine.TranslationModel(
      input.sourceLanguage,
      input.targetLanguage,
      config,
      aligned.model,
      aligned.lex ?? null,
      vocabs,
      null
    );
  }
  function marianConfig(values) {
    const indent = "            ";
    let out = "\n";
    for (const [key, value] of Object.entries(values)) {
      out += `${indent}${key}: ${value}
`;
    }
    return out + indent;
  }
  function evictFor(incoming, keep) {
    while (models.size + incoming > MAX_LOADED_MODELS) {
      let oldestKey = null;
      let oldest = Number.POSITIVE_INFINITY;
      for (const [key, entry] of models) {
        if (!keep.has(key) && entry.lastUsed < oldest) {
          oldest = entry.lastUsed;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
      dropModel(oldestKey);
    }
  }
  function dropModel(key) {
    const entry = models.get(key);
    if (!entry) return;
    entry.model.delete();
    for (const block of entry.memory) block.delete();
    models.delete(key);
    for (const [routeKey, keys] of routes) {
      if (keys.includes(key)) routes.delete(routeKey);
    }
  }
  function unloadRoute(routeKey) {
    const keys = routes.get(routeKey);
    if (!keys) return;
    routes.delete(routeKey);
    const inUse = new Set([...routes.values()].flat());
    for (const key of keys) {
      if (!inUse.has(key)) dropModel(key);
    }
  }
  function translate(routeKey, fragments, html) {
    const engine = requireEngine();
    const route = routes.get(routeKey)?.map((key) => models.get(key));
    if (!route || route.some((entry) => !entry)) {
      throw new Error(`Route ${routeKey} is not loaded`);
    }
    const loaded = route;
    const now = ++clock;
    for (const entry of loaded) entry.lastUsed = now;
    const indices = [];
    const messages = new engine.VectorString();
    const options = new engine.VectorResponseOptions();
    const output = new Array(fragments.length).fill("");
    let responses = null;
    const started = performance.now();
    try {
      fragments.forEach((fragment, index) => {
        if (fragment.trim().length === 0) return;
        indices.push(index);
        messages.push_back(fragment);
        options.push_back({ qualityScores: false, alignment: html, html });
      });
      if (messages.size() > 0) {
        responses = loaded.length === 1 ? service.translate(loaded[0].model, messages, options) : service.translateViaPivoting(loaded[0].model, loaded[1].model, messages, options);
        for (let i = 0; i < responses.size(); i++) {
          const target = indices[i];
          if (target !== void 0) {
            output[target] = responses.get(i).getTranslatedText();
          }
        }
      }
    } finally {
      messages.delete();
      options.delete();
      responses?.delete();
    }
    return { fragments: output, inferenceMs: performance.now() - started };
  }
})();

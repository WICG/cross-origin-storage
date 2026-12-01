// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

// Load .env if present — native Node.js 20.12+, no package required.
try { process.loadEnvFile(); } catch {}

import axios from 'axios';
import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  CACHE_DIR,
  cacheLookup,
  cacheStore,
  getSha256,
  loadHashCache,
  mapLimit,
  saveHashCache,
  writeHashCsv,
} from './shared.js';

// Hand-curated AI model source for the Public Hash List's optional model-hub
// section. Unlike the other sources, inclusion here is NOT gated on an objective
// cross-origin popularity signal: model weights are COS's headline use case yet a
// given build may be used on only a handful of sites, so it would never clear a
// popularity threshold. Eligibility is instead "published on a recognized public
// model hub." The hub is currently the Hugging Face Hub because it is today's
// de facto central hub for openly published models; the design is hub-agnostic,
// and additional hubs can be wired up the same way if the ecosystem shifts.
//
// User agents SHOULD include this section but MAY omit it (see README / design
// doc). It is emitted as a separate section in public-hash-list.dat.
//
// SCOPE — web-runnable builds only. COS dedupes bytes that browsers fetch, so a
// hash only earns its place here if some in-browser runtime can actually load
// the file. Server/Python-only artifacts (`.safetensors`, `.pt`, `.npz`,
// PyTorch `.bin`) are therefore excluded, which is most of the Hub by volume.
// Scoping happens on two axes at once, because either alone leaks the other's
// noise: a runtime TAG on the model (does a web runtime claim this model?) and
// a FILE FORMAT that that runtime loads (are these the bytes it loads?). A
// `transformers.js` model still ships `.safetensors` siblings for its Python
// users, and a stray `.onnx` file sits in plenty of server-only repos.
//
// ONNX models past the 2 GB protobuf limit (and many smaller quantizations)
// keep their weights outside the graph, in external-data files next to it, so
// for the ONNX runtimes the graph alone is often a few hundred kilobytes and
// almost all of the bytes live in those siblings (see `ONNX` below).
//
// Weights are not the only bytes a runtime fetches, so eligible repos also
// contribute their `tokenizer.json` sidecar — see SIDECAR below.
//
// API: https://huggingface.co/api
//   /models?filter=<tag>&sort=downloads&limit=1000  — paginated (cursor via Link
//     header). NOTE: `?library=<tag>` is silently IGNORED by the API — it returns
//     the unfiltered list. `filter=` (alias `other=`) is the working parameter,
//     and repeated `filter=` params compose as AND, so the union across runtimes
//     is built with one query per tag and merged here.
//   /models/:id/tree/:rev?recursive=true — every file in the repo with its
//     `size` and, for Git-LFS-backed files, `lfs.oid`, which IS the SHA-256 of
//     the real bytes. One request per model, no model weights downloaded.
//     Files below the Hub's LFS threshold are stored inline in git instead, so
//     they carry no `lfs.oid` (the bare `oid` is a git blob SHA-1, not a
//     SHA-256); those few are hashed by actually fetching the bytes.
// Download URL: https://huggingface.co/:id/resolve/:rev/:file

export const OUTPUT_CSV = 'data/huggingface-hashes.csv';
const HF_API = 'https://huggingface.co/api';
const HF_HOST = 'https://huggingface.co';
const PAGE_SIZE = 1_000;         // models per paginated request (HF API max)
const PER_TAG_MODELS = 2_000;    // top-N by downloads WITHIN each runtime tag
const MAX_MODELS = 10_000;       // overall cap after the union, by downloads
const REVISION = 'main';
const UA =
  'public-hash-list (https://github.com/WICG/cross-origin-storage/tree/main/public-hash-list/implementation)';

// The Hub rate-limits anonymous traffic by IP, and this source makes one request
// per model. An optional read token (free, from huggingface.co/settings/tokens)
// raises that ceiling substantially, so the fetch concurrency is chosen to match
// whichever budget is actually available. Without a token the source still runs
// to completion, just more slowly.
const HF_TOKEN = process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN || '';
const TREE_CONCURRENCY = HF_TOKEN ? 12 : 6; // parallel repo-tree fetches
const RETRY_CONCURRENCY = 3;                // second pass, for models lost to 429s
const MAX_RETRIES = 6;

// Per-file ceiling for GGUF. GGUF is the one format here that is not
// web-exclusive: it is overwhelmingly a desktop llama.cpp / Ollama format, and
// the `gguf` tag alone spans ~200K models — but wllama and the other
// llama.cpp-WASM builds do run it in a browser, so it belongs in scope. The
// ceiling keeps the section to shards a browser could plausibly fetch and cache
// rather than the datacenter-scale quantizations that share the same tag.
// Applied per file, not per model: large GGUF models ship as numbered shards.
const GGUF_MAX_BYTES = 20 * 1024 ** 3; // 20 GiB

// Files stored inline in git rather than LFS carry no SHA-256 in the tree
// listing, so they are hashed by download. The Hub's LFS threshold keeps these
// small; the cap is a belt-and-braces guard against a mis-configured repo.
const INLINE_MAX_BYTES = 25 * 1024 ** 2; // 25 MiB

// Those downloads are the only bytes this source pulls, and they repeat: a
// weekly run re-fetches the same tokenizers from the same unchanged repos. So
// they go through the shared hash cache (see shared.js), which every
// downloading source uses. The other sources key theirs on the URL, which this
// one cannot: `/resolve/main/` is a moving ref, and the same URL returns
// different bytes as a repo is updated. The tree listing hands over a better
// key anyway — `oid` is the git blob SHA-1, a pure function of the bytes — so a
// digest learned once stays valid until the file actually changes, and a
// changed file misses by construction rather than by expiry. `size` rides along
// as the cache's tag and is checked on read. LFS-backed files never reach the
// cache; their SHA-256 is already in the listing.
const CACHE_SOURCE = 'huggingface';

// In-browser model runtimes: the Hub tag that marks a model as targeting that
// runtime, and the file formats that runtime actually loads.
// A note on the two narrow patterns: `.bin` is far too generic to allow on its
// own. WebLLM's weights are always `params_shard_<n>.bin`, so that exact shape is
// matched instead; and in LiteRT/TFLite repos a bare `.bin` is overwhelmingly
// CoreML (`coremldata.bin`), ncnn, PyTorch (`pytorch_model.bin`), or training
// leftovers, so `.bin` is not accepted for those runtimes at all.

// Sidecar files a runtime fetches from the Hub alongside the weights. Only
// `tokenizer.json` earns a place: Transformers.js, the ONNX Runtime Web model
// wrappers, and WebLLM all fetch it at load time, and it is routinely megabytes
// (a 2.4 MiB median across the ONNX repos already in this list, with a long
// tail past 16 MiB), so deduping it saves real bytes. The rest of the JSON
// sidecar swarm — `config.json`, `tokenizer_config.json`,
// `preprocessor_config.json`, `generation_config.json` — is a couple of
// kilobytes apiece, where a cache hit saves nothing and every digest still
// costs list size, so those stay out. GGUF and LiteRT `.task` files embed their
// tokenizer in the container, so those runtimes declare no sidecar at all.
const SIDECAR = /(^|\/)tokenizer\.json$/i;

// ONNX graphs plus their external data. Transformers.js (v3 and later) names
// the external data after the graph it belongs to, in `getExternalDataChunkNames()`
// in `src/utils/model-loader.js`: `<graph>.onnx_data` for the first chunk, then
// `<graph>.onnx_data_1`, `<graph>.onnx_data_2`, ... for models split into
// several (up to 100). ONNX Runtime Web fetches no external data of its own: the
// page passes it in `externalData` under whatever name the graph records, and
// the Hub's ONNX repos follow the same Optimum/Transformers.js convention, so
// one pattern covers both runtimes. The pattern is only half the check: an
// external-data file is emitted only next to an `.onnx` graph of the same name
// (see `externalDataGraph()`), so a renamed or orphaned blob stays out.
const ONNX = /\.onnx(_data(_[1-9]\d*)?)?$/i;
const ONNX_EXTERNAL_DATA = /^(.*\.onnx)_data(?:_[1-9]\d*)?$/i;

// The graph an external-data file belongs to, or undefined for any other file.
function externalDataGraph(path) {
  return path.match(ONNX_EXTERNAL_DATA)?.[1];
}

// The Edge TPU compiler writes `<model>_edgetpu.tflite`, a graph whose
// operators run only on Google's Edge TPU accelerator through a custom operator
// that no browser runtime implements.
const EDGE_TPU = /_edgetpu\.tflite$/i;

const WEB_RUNTIMES = [
  { tag: 'transformers.js', ext: ONNX, sidecar: SIDECAR },          // Transformers.js
  { tag: 'onnx', ext: ONNX, sidecar: SIDECAR },                     // ONNX Runtime Web
  { tag: 'onnxruntime-web', ext: ONNX, sidecar: SIDECAR },          // ONNX Runtime Web
  { tag: 'mlc-llm', ext: /(^|\/)params_shard_\d+\.bin$/i,           // WebLLM (MLC shards)
    sidecar: SIDECAR },
  { tag: 'litert', ext: /\.(tflite|task|litertlm)$/i,               // LiteRT.js / MediaPipe
    exclude: EDGE_TPU },
  { tag: 'tflite', ext: /\.(tflite|task|litertlm)$/i,               // TensorFlow Lite / MediaPipe
    exclude: EDGE_TPU },
  { tag: 'mediapipe', ext: /\.(tflite|task|litertlm)$/i,            // MediaPipe Tasks for Web
    exclude: EDGE_TPU },
  { tag: 'gguf', ext: /\.gguf$/i, maxBytes: GGUF_MAX_BYTES },       // wllama / llama.cpp-WASM
];

// Models the in-browser runtimes themselves name as supported. Hub tags miss
// some of them: WebLLM's own `mlc-ai` builds of Phi-4-mini, Qwen3.5, OLMo-2,
// and Ministral-3 carry no `mlc-llm` tag, so the tag listing never finds them.
// Each list is read on every run, and the models it names join the union
// whatever their tags or downloads, under the runtime that published the list.
// They still go through the format filter and every check below.
// - WebLLM: `prebuiltAppConfig` in `src/config.ts`, the models WebLLM loads by
//   ID out of the box.
// - Transformers.js: the default model of each pipeline task, which
//   `pipeline(task)` downloads when the caller names no model.
// - LiteRT: the "Web LLM Models" collection, which the LiteRT-LM JS API
//   documents as the models it supports, and the "Web Classical Models"
//   collection for LiteRT.js (with the collections it nests).
// - wllama: the models its demo app recommends
//   (https://huggingface.co/spaces/ngxson/wllama), which the app reads from
//   `examples/main/overlay/src/lib/wllama/models.generated.json`.
// - ONNX Runtime Web: the project publishes no model list of its own. The
//   closest is Microsoft's WebNN Developer Preview, whose `fetch_models.js`
//   downloads the models its ONNX Runtime Web demos run.
const RUNTIME_LISTS = [
  {
    name: 'WebLLM prebuilt models', tag: 'mlc-llm',
    url: 'https://raw.githubusercontent.com/mlc-ai/web-llm/main/src/config.ts',
    pattern: /model:\s*"https:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)/g,
  },
  {
    name: 'Transformers.js pipeline defaults', tag: 'transformers.js',
    url: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers/src/pipelines/index.js',
    pattern: /default:\s*\{[^}]*?model:\s*['"]([\w.-]+\/[\w.-]+)['"]/g,
  },
  {
    name: 'wllama demo models', tag: 'gguf',
    url: 'https://raw.githubusercontent.com/ngxson/wllama/master/examples/main/overlay/src/lib/wllama/models.generated.json',
    pattern: /"repo":\s*"([\w.-]+\/[\w.-]+)"/g,
  },
  {
    name: 'WebNN Developer Preview models', tag: 'onnxruntime-web',
    url: 'https://raw.githubusercontent.com/microsoft/webnn-developer-preview/main/fetch_models.js',
    pattern: /url:\s*"([\w.-]+\/[\w.-]+)\/resolve\//g,
  },
  {
    name: 'LiteRT web collections', tag: 'litert',
    collections: [
      'litert-community/web-llm-models-68c1d5e66b5461ef41bc4943',
      'litert-community/web-classical-models-6a1fc1ba70a35860474350ad',
    ],
  },
];

// The model IDs one runtime list names, or none if it is unavailable. Fails
// open like the checks: the tag listing still covers most of these models.
async function fetchRuntimeList(list) {
  try {
    if (list.collections) {
      const ids = new Set();
      const queue = [...list.collections];
      const seen = new Set();
      while (queue.length) {
        const slug = queue.shift();
        if (seen.has(slug)) continue;
        seen.add(slug);
        const { data } = await hfGet(`${HF_API}/collections/${slug}`);
        for (const item of data.items ?? []) {
          if (item.type === 'model') ids.add(item.id);
          else if (item.type === 'collection' && item.slug) queue.push(item.slug);
        }
      }
      return [...ids];
    }
    const { data } = await axios.get(list.url, {
      headers: { 'User-Agent': UA }, responseType: 'text', timeout: 30000,
    });
    const ids = [...new Set([...data.matchAll(list.pattern)].map((m) => m[1]))];
    if (!ids.length) throw new Error('no models parsed');
    return ids;
  } catch (err) {
    console.log(`[huggingface] WARNING: ${list.name} unavailable (${err.message}).`);
    return [];
  }
}

// A tag and a file format together still admit files no browser runs: the
// `tflite`, `onnx`, and `gguf` tags mark a file format and say nothing about
// the target device, and MLC's weight shards are the same for its native and
// WebGPU builds. The checks
// below close the gaps that showed up in the list itself. Each rejected file is
// counted under the rule that removed it, so a run's summary shows what each
// rule costs; set `HF_REJECTED_CSV` to a path to also write every rejected file
// out for review.

// wllama runs whatever its bundled llama.cpp can load, and the `gguf` tag also
// covers diffusion, video, speech, and control-vector files that llama.cpp
// cannot. The Hub reports each repo's GGUF architecture, so a repo is accepted
// only when llama.cpp lists that architecture in `src/llama-arch.cpp`, read from
// its default branch on each run so new architectures arrive without a code
// change. The list includes `clip`, the architecture of the multimodal
// projectors (`mmproj`) that wllama loads next to vision and audio models.
// Repos the Hub could not parse report no architecture and are kept.
const LLAMA_ARCH_URL =
  'https://raw.githubusercontent.com/ggml-org/llama.cpp/master/src/llama-arch.cpp';

// WebLLM runs an MLC model only with a model library compiled to WebGPU, and
// most MLC repos on the Hub are native builds (`q4f16_0` and other layouts
// WebLLM has never compiled). MLC publishes every WebGPU library it has built in
// `mlc-ai/binary-mlc-llm-libs`, named `<model>-<quantization>...-webgpu.wasm`
// after the `<model>-<quantization>-MLC` repo it was built for. An MLC repo is
// accepted when one of these holds:
// - a published WebGPU library carries the repo's name;
// - the repo ships its own `.wasm` library;
// - the repo's `mlc-chat-config.json` matches one of those library models in
//   architecture, quantization, and layer shapes, so the library runs its
//   weights (fine-tunes of a supported model). Vocabulary size is left out of
//   the match: it is not compiled into the library, and WebLLM itself runs
//   Hermes-2-Pro-Mistral-7B, whose vocabulary differs from Mistral's, on the
//   Mistral library.
const MLC_LIBS_URL =
  'https://api.github.com/repos/mlc-ai/binary-mlc-llm-libs/git/trees/main?recursive=1';
const MLC_SHAPE_KEYS = [
  'hidden_size', 'num_hidden_layers', 'num_attention_heads', 'num_key_value_heads',
  'intermediate_size', 'head_dim',
];

// Per-variant ceiling on the bytes a browser must hold to run one model: a GGUF
// file with its numbered shards, an ONNX graph with its external data, a folder
// of MLC shards, or a single LiteRT file. The ceiling sits just above the
// largest model WebLLM ships (Llama 3.1 70B at 3 bits, 31,153 MB of GPU memory),
// so it removes only models no browser runtime targets, such as 235B and 405B
// builds. Variants over it are dropped whole: half a model is no use to anyone.
const VARIANT_MAX_BYTES = 32 * 1024 ** 3; // 32 GiB

// Per-repo ceiling on weight files. The largest real model repos here hold a
// few hundred files (MLC shards of a 235B model, about 570). Repos past the
// ceiling are machine-generated collections, such as tens of thousands of
// auto-generated research classifiers, where no single file is fetched by
// enough sites for a shared cache to help. Such repos are dropped whole. The
// cap also drops `programasweights/paw-programs`, a collection of about 2,800
// LoRA adapters; roughly 700 of them are the small GPT-2 adapters that project
// runs in the browser through llama.cpp compiled to WebAssembly.
const REPO_MAX_FILES = 1_000;

// Turn a GGUF shard (`<name>-00001-of-00003.gguf`), an ONNX external-data file,
// or an MLC shard into the key of the variant it belongs to, so that sizes add
// up per model and the cap above drops whole models.
function variantKey(path) {
  const graph = externalDataGraph(path);
  if (graph) return graph;
  const shard = path.match(/^(.*)-\d{5}-of-\d{5}\.gguf$/i);
  if (shard) return `${shard[1]}.gguf`;
  if (/(^|\/)params_shard_\d+\.bin$/i.test(path)) return path.replace(/[^/]*$/, '');
  return path;
}

// The architecture names llama.cpp loads, or null if the list is unavailable.
// Fails open: a run that cannot read the list keeps every GGUF repo, as it did
// before this check, so a GitHub outage cannot empty the GGUF part of the list.
async function fetchLlamaArchitectures() {
  try {
    const { data } = await axios.get(LLAMA_ARCH_URL, { headers: { 'User-Agent': UA }, timeout: 30000 });
    const names = [...data.matchAll(/\{\s*LLM_ARCH_\w+\s*,\s*"([^"]+)"\s*\}/g)].map((m) => m[1]);
    if (names.length < 50) throw new Error(`only ${names.length} architectures parsed`);
    return new Set(names);
  } catch (err) {
    console.log(`[huggingface] WARNING: llama.cpp architectures unavailable (${err.message}); GGUF architecture check skipped.`);
    return null;
  }
}

// The WebGPU library names (`<model>-<quantization>`) and the shapes of the
// models they were built for, or null if the library list is unavailable.
// Fails open for the same reason as `fetchLlamaArchitectures()`.
async function fetchMlcWebLibraries() {
  try {
    const headers = {
      'User-Agent': UA,
      ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
    };
    const { data } = await axios.get(MLC_LIBS_URL, { headers, timeout: 30000 });
    const names = new Set();
    for (const { path } of data.tree) {
      // Build options follow the name: `-ctx4k_cs1k`, `_cs512`, `-sw4k_cs1k`,
      // `-ctx512_cs512_batch32`, or nothing at all.
      const m = path.match(/([^/]+)-webgpu\.wasm$/i);
      if (m) names.add(m[1].replace(/[-_](ctx|cs|sw|batch)\d.*$/i, ''));
    }
    if (!names.size) throw new Error('no WebGPU libraries listed');
    const shapes = new Set();
    await mapLimit([...names], TREE_CONCURRENCY, async (name) => {
      const shape = mlcShape(await fetchMlcConfig(`mlc-ai/${name}-MLC`));
      if (shape) shapes.add(shape);
    });
    return { names, shapes };
  } catch (err) {
    console.log(`[huggingface] WARNING: MLC WebGPU libraries unavailable (${err.message}); MLC check skipped.`);
    return null;
  }
}

async function fetchMlcConfig(id) {
  try {
    const { data } = await hfGet(`${HF_HOST}/${id}/resolve/${REVISION}/mlc-chat-config.json`);
    return typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

// What an MLC model library is specialized for: architecture, quantization,
// and tensor shapes. Two repos with the same shape run on the same library.
function mlcShape(config) {
  if (!config?.model_type || !config.quantization) return null;
  const mc = config.model_config ?? {};
  const dims = MLC_SHAPE_KEYS.map((k) => mc[k] ?? mc.text_config?.[k] ?? null);
  return JSON.stringify([config.model_type, config.quantization, ...dims]);
}

// Whether WebLLM can run this MLC repo (see `MLC_LIBS_URL`).
async function mlcRunsOnWeb(model, files, libs) {
  if (!libs) return true;
  if (libs.names.has(model.id.split('/').pop().replace(/-MLC$/i, ''))) return true;
  if ([...files].some((p) => /\.wasm$/i.test(p))) return true;
  return libs.shapes.has(mlcShape(await fetchMlcConfig(model.id)));
}

// Reference data the checks read once per run (set in `run()`).
let refs = { llamaArchs: null, mlcLibs: null };

// Every file a check removed, for `HF_REJECTED_CSV`.
const rejected = [];
function reject(stats, rule, model, path, size) {
  stats.rejected[rule] = (stats.rejected[rule] || 0) + 1;
  rejected.push({ rule, id: model.id, path, size });
}

// Percent-encode a repo-relative path for use in a URL. Hub filenames are
// user-chosen and routinely contain spaces, commas, and `+` (quantization
// recipes baked into the filename, `it,en/` locale directories), none of which
// belong raw in a URL — and a raw comma additionally splits the `sha256,url`
// CSV row this source emits. Segments are encoded individually so the path
// separators survive.
function encodePath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

// GET with a bounded retry on rate limiting and transient upstream errors.
// A 429 carries the Hub's own `Retry-After` when it sets one; otherwise back off
// exponentially. Failures that survive the retries are re-thrown so the caller
// can count them rather than silently thinning the list.
async function hfGet(url, params) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await axios.get(url, {
        params,
        headers: {
          'User-Agent': UA,
          ...(HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {}),
        },
        timeout: 30000,
      });
    } catch (err) {
      const status = err.response?.status;
      const retryable = status === 429 || (status >= 500 && status < 600) || !status;
      if (!retryable || attempt >= MAX_RETRIES) throw err;
      const retryAfter = Number(err.response?.headers?.['retry-after']);
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : Math.min(1000 * 2 ** attempt, 60_000);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

// Follow the API's `Link: <url>; rel="next"` cursor until `max` items or the
// listing runs out. The cursor URL already encodes every parameter, so params
// are sent on the first request only.
async function fetchPaged(url, params, max) {
  const items = [];
  let nextUrl = url;
  let nextParams = params;

  while (items.length < max) {
    const { data, headers } = await hfGet(nextUrl, nextParams);
    if (!Array.isArray(data)) break; // defensive: an error body is not a listing
    items.push(...data);

    // Stop on the absence of a next cursor rather than on a short page: the
    // models and tree endpoints do not share a page size, so "fewer than
    // PAGE_SIZE items" is not a reliable end-of-listing signal for both.
    const cursor = headers.link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    if (!cursor) break;
    nextUrl = cursor;
    nextParams = undefined;
  }

  return items.slice(0, max);
}

// Fetch the top models for each runtime tag and union them by model id.
// Paging *within* each tag rather than filtering a global top-N matters: the
// global most-downloaded list is dominated by server-side models, so filtering
// it after the fact would leave only a few hundred web-runnable models instead
// of the long tail that actually runs in a browser.
async function fetchWebRunnableModels() {
  const byId = new Map();

  for (const runtime of WEB_RUNTIMES) {
    const models = await fetchPaged(
      `${HF_API}/models`,
      {
        filter: runtime.tag, sort: 'downloads', direction: -1, limit: PAGE_SIZE,
        expand: ['downloads', 'gguf'],
      },
      PER_TAG_MODELS,
    );
    let fresh = 0;
    for (const m of models) {
      const id = m.modelId || m.id;
      if (!id) continue;
      let entry = byId.get(id);
      if (!entry) {
        entry = { id, downloads: m.downloads || 0, ggufArch: m.gguf?.architecture, runtimes: [] };
        byId.set(id, entry);
        fresh++;
      }
      if (!entry.runtimes.includes(runtime)) entry.runtimes.push(runtime);
    }
    console.log(
      `[huggingface] tag '${runtime.tag}': ${models.length} models (${fresh} new, ${byId.size} in union)`,
    );
  }

  const models = [...byId.values()]
    .sort((a, b) => b.downloads - a.downloads)
    .slice(0, MAX_MODELS);

  // Models a runtime names as its own are added on top of the download-ranked
  // union and the cap, since a runtime's list is a stronger signal than either.
  const included = new Map(models.map((m) => [m.id, m]));
  for (const list of RUNTIME_LISTS) {
    const runtime = WEB_RUNTIMES.find((r) => r.tag === list.tag);
    const ids = await fetchRuntimeList(list);
    let fresh = 0;
    for (const id of ids) {
      let entry = included.get(id);
      if (!entry) {
        entry = byId.get(id) ?? { id, downloads: 0, runtimes: [] };
        included.set(id, entry);
        models.push(entry);
        fresh++;
      }
      if (!entry.runtimes.includes(runtime)) entry.runtimes.push(runtime);
    }
    console.log(`[huggingface] ${list.name}: ${ids.length} models (${fresh} new).`);
  }
  return models;
}

// List a model repo's files with sizes and LFS digests. One request per model
// (plus cursor pages for repos with thousands of files). A repo can legitimately
// be gone or gated; a repo lost to rate limiting is a different problem, so the
// two are counted apart — a run that quietly drops half its models to 429s
// should look different from one that found a few dead links.
async function fetchTree(id, stats) {
  try {
    return await fetchPaged(
      `${HF_API}/models/${id}/tree/${REVISION}`,
      { recursive: true },
      Number.MAX_SAFE_INTEGER,
    );
  } catch (err) {
    if (err.response?.status === 429) stats.retry.push(id);
    else stats.unreachable++;
    return null;
  }
}

// Resolve one tree entry to a {url, sha256} record, or null if its bytes could
// not be hashed. Large files are LFS-backed and cost nothing; the rest are
// hashed by download, once, and remembered.
async function entryRecord(model, entry, size, cache, stats) {
  const url = `${HF_HOST}/${model.id}/resolve/${REVISION}/${encodePath(entry.path)}`;
  const lfsOid = entry.lfs?.oid;
  if (lfsOid && /^[0-9a-f]{64}$/.test(lfsOid)) {
    stats.fromLfs++;
    return { url, sha256: lfsOid };
  }

  // No LFS pointer: the bytes live in git directly, so hash them for real —
  // unless an earlier run already hashed these exact bytes.
  if (size > INLINE_MAX_BYTES) {
    stats.omitted++;
    return null;
  }
  // A tree entry without a usable oid has nothing to key on, so it is hashed
  // every run rather than cached against a key that cannot be trusted.
  const oid = /^[0-9a-f]{40}$/.test(entry.oid || '') ? entry.oid : null;
  const cached = oid && cacheLookup(cache, oid, size);
  if (cached) {
    stats.fromCache++;
    return { url, sha256: cached };
  }
  const sha256 = await getSha256(url);
  if (!sha256) {
    stats.omitted++;
    return null;
  }
  if (oid) cacheStore(cache, oid, size, sha256);
  stats.fromDownload++;
  return { url, sha256 };
}

// Resolve one model repo to its web-runnable {url, sha256} records.
async function modelRecords(model, stats, cache) {
  const tree = await fetchTree(model.id, stats);
  if (!tree) return [];

  const files = new Set(
    tree.filter((e) => e.type === 'file' && e.path).map((e) => e.path),
  );
  // Runtimes whose repo-level check this repo fails, with the failing rule.
  const blocked = new Map();
  for (const r of model.runtimes) {
    if (r.tag === 'gguf' && refs.llamaArchs && model.ggufArch &&
        !refs.llamaArchs.has(model.ggufArch)) {
      blocked.set(r, 'gguf-architecture');
    }
    if (r.tag === 'mlc-llm' && [...files].some((p) => r.ext.test(p)) &&
        !(await mlcRunsOnWeb(model, files, refs.mlcLibs))) {
      blocked.set(r, 'mlc-no-webgpu-library');
    }
  }

  let weights = [];
  const sidecars = [];
  for (const entry of tree) {
    if (entry.type !== 'file' || !entry.path) continue;
    const size = entry.size ?? entry.lfs?.size ?? 0;

    // ONNX external data counts only next to the graph that loads it.
    const graph = externalDataGraph(entry.path);
    if (graph && !files.has(graph)) {
      stats.orphaned++;
      continue;
    }

    // Eligible if any runtime claiming this model loads this format, passes
    // that runtime's checks, and fits its size ceiling (currently GGUF only).
    const matches = model.runtimes.filter((r) => r.ext.test(entry.path));
    if (matches.length) {
      const open = matches.filter((r) => !blocked.has(r) && !r.exclude?.test(entry.path));
      if (!open.length) {
        reject(stats, blocked.get(matches[0]) ?? 'edge-tpu', model, entry.path, size);
        continue;
      }
      const fits = open.some((r) => !r.maxBytes || size <= r.maxBytes);
      if (fits) weights.push({ entry, size });
      else stats.oversized++;
    } else if (model.runtimes.some((r) => r.sidecar?.test(entry.path))) {
      sidecars.push({ entry, size });
    }
  }

  // Drop whole model variants too large for any browser to hold.
  const variantBytes = new Map();
  for (const { entry, size } of weights) {
    const key = variantKey(entry.path);
    variantBytes.set(key, (variantBytes.get(key) ?? 0) + size);
  }
  weights = weights.filter(({ entry, size }) => {
    if (variantBytes.get(variantKey(entry.path)) <= VARIANT_MAX_BYTES) return true;
    reject(stats, 'variant-size', model, entry.path, size);
    return false;
  });

  // Drop machine-generated collections whole.
  if (weights.length > REPO_MAX_FILES) {
    for (const { entry, size } of weights) reject(stats, 'repo-file-count', model, entry.path, size);
    weights = [];
  }

  if (!weights.length) return [];

  const records = [];
  for (const { entry, size } of weights) {
    const record = await entryRecord(model, entry, size, cache, stats);
    if (record) records.push(record);
  }

  // A tokenizer is only worth an entry next to weights that actually reached
  // the list, so a repo that yielded none contributes nothing — the same
  // outcome this source had before sidecars existed. Gating on emitted records
  // rather than on candidates matters: a repo whose weights were all lost to
  // the size cap or an unhashable fetch would otherwise contribute a lone
  // tokenizer, and it also keeps `.safetensors`-only repos that carry a web
  // runtime's tag from entering through their sidecar.
  if (!records.length) return [];

  for (const { entry, size } of sidecars) {
    const record = await entryRecord(model, entry, size, cache, stats);
    if (!record) continue;
    records.push(record);
    stats.sidecars++;
  }
  return records;
}

export async function run() {
  console.log(
    `[huggingface] Fetching top ${PER_TAG_MODELS.toLocaleString()} models per web runtime ` +
    `(${WEB_RUNTIMES.map((r) => r.tag).join(', ')})` +
    `${HF_TOKEN ? '' : ' — no HF_TOKEN set, using the anonymous rate limit'}...`,
  );
  let models;
  try {
    models = await fetchWebRunnableModels();
  } catch (err) {
    console.log(`[huggingface] SKIP: hub unreachable (${err.message}).`);
    return [];
  }
  console.log(
    `[huggingface] ${models.length} web-runnable models. Reading repo trees with ` +
    `concurrency=${TREE_CONCURRENCY}...`,
  );

  refs = {
    llamaArchs: await fetchLlamaArchitectures(),
    mlcLibs: await fetchMlcWebLibraries(),
  };
  console.log(
    `[huggingface] Checks: ${refs.llamaArchs?.size ?? 'no'} llama.cpp architectures, ` +
    `${refs.mlcLibs?.names.size ?? 'no'} MLC WebGPU libraries ` +
    `(${refs.mlcLibs?.shapes.size ?? 0} model shapes).`,
  );

  const cache = loadHashCache(CACHE_SOURCE);
  if (cache.size) console.log(`[huggingface] ${cache.size} hashes remembered from earlier runs.`);

  const stats = {
    fromLfs: 0, fromDownload: 0, fromCache: 0, sidecars: 0,
    oversized: 0, orphaned: 0, omitted: 0, unreachable: 0, retry: [], rejected: {},
  };
  const perModel = await mapLimit(models, TREE_CONCURRENCY, async (model, i) => {
    const records = await modelRecords(model, stats, cache);
    if ((i + 1) % 500 === 0 || i + 1 === models.length) {
      console.log(
        `[huggingface]   ${i + 1}/${models.length} models processed ` +
        `(${stats.fromLfs + stats.fromCache + stats.fromDownload} files hashed, ` +
        `${stats.oversized} over size cap)`,
      );
    }
    return records;
  });
  const records = perModel.flat();

  // Even an authenticated run can trip the Hub's limiter on a burst. Those
  // models are not lost causes, just unlucky, so they get one more pass at a
  // gentler concurrency after the burst has drained — the difference between a
  // complete list and one that silently varies run to run.
  if (stats.retry.length) {
    const retrying = models.filter((m) => stats.retry.includes(m.id));
    stats.retry = [];
    console.log(
      `[huggingface] ${retrying.length} models hit the rate limiter; retrying at ` +
      `concurrency=${RETRY_CONCURRENCY} after a pause...`,
    );
    await new Promise((r) => setTimeout(r, 30_000));
    const recovered = await mapLimit(retrying, RETRY_CONCURRENCY, (m) =>
      modelRecords(m, stats, cache),
    );
    const flat = recovered.flat();
    records.push(...flat);
    console.log(
      `[huggingface] Retry pass recovered ${flat.length} files from ` +
      `${retrying.length - stats.retry.length}/${retrying.length} models.`,
    );
  }

  console.log(
    `[huggingface] ${records.length} files hashed (${stats.fromLfs} via LFS pointer, ` +
    `${stats.fromCache} from cache, ${stats.fromDownload} downloaded), including ` +
    `${stats.sidecars} tokenizer sidecars; ${stats.oversized} skipped over the ` +
    `${(GGUF_MAX_BYTES / 1024 ** 3).toFixed(0)} GiB GGUF cap, ${stats.orphaned} ONNX ` +
    `external-data files without their graph, ${stats.omitted} unhashable, ` +
    `${stats.unreachable} repos unreachable.`,
  );
  if (stats.retry.length) {
    console.log(
      `[huggingface] WARNING: ${stats.retry.length} models still dropped to rate ` +
      `limiting after the retry pass${HF_TOKEN ? '' : '. Set HF_TOKEN (free, ' +
      'huggingface.co/settings/tokens) for a complete run'}.`,
    );
  }

  const rules = Object.entries(stats.rejected);
  console.log(
    `[huggingface] Rejected by checks: ` +
    (rules.length ? rules.map(([rule, n]) => `${n} ${rule}`).join(', ') : 'none') + '.',
  );
  if (process.env.HF_REJECTED_CSV) {
    const rows = rejected.map((r) =>
      [r.rule, r.id, encodePath(r.path), r.size].join(','));
    fs.writeFileSync(process.env.HF_REJECTED_CSV, ['rule,model,path,size', ...rows].join('\n') + '\n');
    console.log(`[huggingface] Wrote ${rows.length} rejected files to '${process.env.HF_REJECTED_CSV}'.`);
  }

  console.log(
    `[huggingface] Hash cache: ${saveHashCache(CACHE_SOURCE, cache)} entries in ` +
    `'${CACHE_DIR}/${CACHE_SOURCE}.csv'.`,
  );

  records.sort((a, b) => a.sha256.localeCompare(b.sha256));
  fs.mkdirSync('data', { recursive: true });
  writeHashCsv(OUTPUT_CSV, records);
  console.log(`[huggingface] Saved ${records.length} records to '${OUTPUT_CSV}'.`);
  return records;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

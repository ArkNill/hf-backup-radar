// Hand-written sample for the GUI tests. This is not scanner output.
// The repo ids in rows 1-4 and 7 exist on the Hub, but most field values are illustrative. Rows 5-6 use placeholder ids to exercise every flag.
window.HF_ATRISK_SNAPSHOT = {
  "schema": "hf-atrisk-snapshot/1",
  "generatedAt": "2026-12-14T09:10:00.000Z",
  "generator": "fixture",
  "bill": {
    "name": "TRACE Act",
    "status": "Introduced in the U.S. House on 2026-12-09. Not passed.",
    "textUrl": "https://d12t4t5x3vyizu.cloudfront.net/gottheimer.house.gov/uploads/2026/12/TRACE_Act_xml.pdf",
    "textDate": "2026-12-07",
    "note": "Registration (KYC) duty, not a deletion mandate. Parameter threshold not yet set."
  },
  "scan": { "maxRows": 600, "basesPerSeed": 15, "expandBases": 120, "childrenPerBase": 25, "depth": 2, "intervalMs": 1100, "requests": 0, "anonymous": true },
  "seeds": [
    { "handle": "Qwen", "entity": "Alibaba Cloud (Alibaba Group)", "country": "CN", "hq": "Hangzhou", "keywords": ["qwen", "qwq"], "accountType": "org", "hfFullname": "Qwen", "numModels": 471 },
    { "handle": "ai-sage", "entity": "Sber (GigaChat)", "country": "RU", "hq": "Moscow", "keywords": ["gigachat", "gigaam"], "accountType": "org", "hfFullname": "ai-sage", "numModels": 54 }
  ],
  "stats": {
    "rows": 7,
    "byTier": { "origin": 3, "derived": 3, "name-match": 1 },
    "byRisk": { "high": 1, "elevated": 2, "moderate": 4 },
    "byCountry": { "CN": 6, "RU": 1 },
    "totalBytes": 201423126808,
    "uniqueAuthors": 6
  },
  "rows": [
    {
      "id": "Qwen/Qwen3-4B-Instruct-2507", "author": "Qwen", "authorType": "org",
      "tier": "origin", "relation": "original", "country": "CN", "seed": "Qwen",
      "root": "Qwen/Qwen3-4B-Instruct-2507", "lineage": [],
      "signals": ["origin_seed"], "risk": "moderate",
      "params": 4022468096, "sizeBytes": 8060000000, "nFiles": 13,
      "files": [
        { "path": "model-00001-of-00003.safetensors", "size": 3957900840, "sha256": null },
        { "path": "model-00002-of-00003.safetensors", "size": 3987450520, "sha256": null },
        { "path": "model-00003-of-00003.safetensors", "size": 99630640, "sha256": null }
      ],
      "filesTruncated": false,
      "downloads": 16903175, "downloadsAllTime": null, "likes": 1091,
      "license": "apache-2.0", "gated": false, "pipeline": "text-generation", "library": "transformers",
      "formats": ["safetensors"], "sha": "cdbee75f17c01a7cc42f958dc650907174af0554",
      "createdAt": "2025-08-05T10:58:03.000Z", "lastModified": "2025-09-17T06:56:53.000Z",
      "modelscope": "https://modelscope.cn/models/Qwen/Qwen3-4B-Instruct-2507"
    },
    {
      "id": "Qwen/Qwen3-8B-GGUF", "author": "Qwen", "authorType": "org",
      "tier": "origin", "relation": "quantized", "country": "CN", "seed": "Qwen",
      "root": "Qwen/Qwen3-8B", "lineage": ["Qwen/Qwen3-8B"],
      "signals": ["origin_seed", "card_declares_base"], "risk": "moderate",
      "params": 8190735360, "sizeBytes": 36500000000, "nFiles": 9,
      "files": [
        { "path": "Qwen3-8B-Q8_0.gguf", "size": 8709519264, "sha256": null },
        { "path": "Qwen3-8B-Q4_K_M.gguf", "size": 5027783488, "sha256": null }
      ],
      "filesTruncated": false,
      "downloads": 962959, "downloadsAllTime": 4059408, "likes": 436,
      "license": "apache-2.0", "gated": false, "pipeline": "text-generation", "library": null,
      "formats": ["gguf"], "sha": "7c41481f57cb95916b40956ab2f0b139b296d974",
      "createdAt": "2025-05-09T00:00:00.000Z", "lastModified": "2025-05-21T06:31:50.000Z",
      "modelscope": null
    },
    {
      "id": "unsloth/Qwen3-4B-Instruct-2507-GGUF", "author": "unsloth", "authorType": "org",
      "tier": "derived", "relation": "quantized", "country": "CN", "seed": "Qwen",
      "root": "Qwen/Qwen3-4B-Instruct-2507", "lineage": ["Qwen/Qwen3-4B-Instruct-2507"],
      "signals": ["derived_lineage", "card_declares_base"], "risk": "moderate",
      "params": 4022468096, "sizeBytes": 67833126808, "nFiles": 31,
      "files": [
        { "path": "Qwen3-4B-Instruct-2507-F16.gguf", "size": 8051285344, "sha256": "336228a2810f17724ecd6e9e2e40e8381eee81e886316fee311ade2899c31030" },
        { "path": "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", "size": 2497280256, "sha256": null },
        { "path": "Qwen3-4B-Instruct-2507-IQ4_NL.gguf", "size": 2381343840, "sha256": "89bf2f9ba70b4a5ee8411244ae89dcd012ed59e386124bb096287feb09f4f25e" },
        { "path": "Qwen3-4B-Instruct-2507-IQ4_XS.gguf", "size": 2270751840, "sha256": "cfd15a69e4801abfa16f0263b77ffbf97cbb8af67782a70cc95cf627b3dfa27d" }
      ],
      "filesTruncated": true,
      "downloads": 1452155, "downloadsAllTime": null, "likes": 0,
      "license": "apache-2.0", "gated": false, "pipeline": "text-generation", "library": "transformers",
      "formats": ["gguf"], "sha": null,
      "createdAt": "2025-08-06T00:00:00.000Z", "lastModified": "2025-08-20T00:00:00.000Z",
      "modelscope": null
    },
    {
      "id": "bartowski/Qwen_Qwen3-4B-Instruct-2507-GGUF", "author": "bartowski", "authorType": "user",
      "tier": "derived", "relation": "quantized", "country": "CN", "seed": "Qwen",
      "root": "Qwen/Qwen3-4B-Instruct-2507", "lineage": ["Qwen/Qwen3-4B-Instruct-2507"],
      "signals": ["derived_lineage", "card_declares_base", "user_account"], "risk": "elevated",
      "params": 4022468096, "sizeBytes": 61000000000, "nFiles": 28,
      "files": [
        { "path": "Qwen_Qwen3-4B-Instruct-2507-Q8_0.gguf", "size": 4280000000, "sha256": null },
        { "path": "Qwen_Qwen3-4B-Instruct-2507-Q4_K_M.gguf", "size": 2500000000, "sha256": null }
      ],
      "filesTruncated": true,
      "downloads": 210466, "downloadsAllTime": null, "likes": 0,
      "license": "apache-2.0", "gated": false, "pipeline": "text-generation", "library": null,
      "formats": ["gguf"], "sha": null,
      "createdAt": "2025-08-06T00:00:00.000Z", "lastModified": "2025-08-06T00:00:00.000Z",
      "modelscope": null
    },
    {
      "id": "example-user/Example-Qwen3-8B-abliterated-GGUF", "author": "example-user", "authorType": "user",
      "tier": "derived", "relation": "quantized", "country": "CN", "seed": "Qwen",
      "root": "Qwen/Qwen3-8B", "lineage": ["example-lab/Example-Qwen3-8B-abliterated", "Qwen/Qwen3-8B"],
      "signals": ["derived_lineage", "card_declares_base", "user_account", "safeguard_removed"], "risk": "high",
      "params": 8190735360, "sizeBytes": 5030000000, "nFiles": 3,
      "files": [{ "path": "example-Q4_K_M.gguf", "size": 5027783488, "sha256": null }],
      "filesTruncated": false,
      "downloads": 5107407, "downloadsAllTime": 9000000, "likes": 812,
      "license": "apache-2.0", "gated": false, "pipeline": "text-generation", "library": null,
      "formats": ["gguf"], "sha": "0000000000000000000000000000000000000000",
      "createdAt": "2026-09-01T00:00:00.000Z", "lastModified": "2026-11-20T00:00:00.000Z",
      "modelscope": null
    },
    {
      "id": "example-org/Example-qwen-pentest-lora", "author": "example-org", "authorType": "unknown",
      "tier": "name-match", "relation": "unknown", "country": "CN", "seed": "Qwen",
      "root": null, "lineage": [],
      "signals": ["name_only", "cyber_keyword"], "risk": "elevated",
      "params": null, "sizeBytes": null, "nFiles": null, "files": [], "filesTruncated": false,
      "downloads": 1234, "downloadsAllTime": null, "likes": 3,
      "license": null, "gated": "auto", "pipeline": null, "library": "peft",
      "formats": [], "sha": null, "createdAt": null, "lastModified": null,
      "modelscope": null
    },
    {
      "id": "ai-sage/GigaChat4-37B-A4B-GGUF", "author": "ai-sage", "authorType": "org",
      "tier": "origin", "relation": "original", "country": "RU", "seed": "ai-sage",
      "root": "ai-sage/GigaChat4-37B-A4B-GGUF", "lineage": [],
      "signals": ["origin_seed"], "risk": "moderate",
      "params": null, "sizeBytes": 23000000000, "nFiles": 6,
      "files": [{ "path": "gigachat4-37b-a4b-q4_K_M.gguf", "size": 22500000000, "sha256": null }],
      "filesTruncated": false,
      "downloads": 110150, "downloadsAllTime": null, "likes": 0,
      "license": "mit", "gated": false, "pipeline": "text-generation", "library": null,
      "formats": ["gguf"], "sha": null,
      "createdAt": "2026-10-01T00:00:00.000Z", "lastModified": "2026-10-15T00:00:00.000Z",
      "modelscope": null
    }
  ]
};

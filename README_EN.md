[中文](README.md) | **English**

# Qwen4-35B-A3B Local 8GB VRAM Deployment & Long-Context Tuning

Run `Qwen4-35B-A3B` locally on an **8 GB VRAM laptop GPU (RTX 5050 Laptop GDDR7)** with one-click `32K / 64K / 128K` context switching, powered by `llama.cpp` PR `#33682` (Q8 CUDA sparse flash-attention decode), Clang Zen 4 CPU MoE offload, localized WebUI, and keyless Bing RSS web search MCP.

---

## Benchmark (RTX 5050 Laptop 8GB GDDR7 · beellama v0.5.2 + KVarN5 + PR #33682 + MTP 2)

![Qwen4-35B-A3B Long-Context Benchmark](qwen4-benchmark-table-en.png)

| Context / Fill | Prompt | Cold TTFT | Warm Cache TTFT | Prefill | Decode | Draft Accepted | Needles | Image TTFT | Image Speed | Peak VRAM |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **32K-Vision** (~24K fill) | 24,466 | 57.09 s | **1.73 s** | 428.9 tok/s | **32.88 tok/s** | 66 / 80 | 2/2 | 3.45 s | 125.8 tok/s | 7736 MiB |
| **64K-Vision** (~48K fill) | 48,966 | 83.65 s | **2.26 s** | 586.0 tok/s | **29.35 tok/s** | 53 / 68 | 2/2 | 3.38 s | 128.3 tok/s | 7648 MiB |
| **128K-Vision** (~96K fill) | 97,966 | 216.24 s | **2.62 s** | 453.4 tok/s | **26.20 tok/s** | 66 / 86 | 2/2 | 3.50 s | 124.2 tok/s | 7520 MiB |

> [!NOTE]
> - **Cold Fill vs. Warm Append**: Cold TTFT ingests `24,466` / `48,966` / `97,966` tokens; warm cache follow-ups re-evaluate ~`150–180` tokens per turn due to `KVarN`'s 128-token exact suffix checkpoint boundary.
> - **Vision Test Conditions**: Tested with a `640×640` JPEG image (51.8 KB, 432 tokens including prompt) + GPU-offloaded `mmproj-BF16.gguf`; all three presets accurately described the scene.
> - 8 GB VRAM is an extreme low-VRAM demonstration—you do not need such tight hardware. With 12 GB / 16 GB+ VRAM or higher memory bandwidth, offloading fewer MoE layers to CPU yields even higher throughput and productivity.

---

## Quick Start

### 1. Download GGUF Weights (Not Included in This Repo)
Download Unsloth `Qwen4-35B-A3B-UD-Q3_K_XL` from HuggingFace (2 shards: `00001-of-00002.gguf` and `00002-of-00002.gguf`) into `D:\Downloads` (or update `m = ...` in [qwen4-presets.ini](qwen4-presets.ini)).

### 2. Build the Runtime (Auto-Applies PR #33682)
Requires Visual Studio 2022 BuildTools, CUDA Toolkit (13.3 by default), and Ninja (plus optional LLVM `clang-cl` for the Zen 4 CPU backend):

```powershell
# RTX 50 series (SM 120) by default; pass -CudaArch 89 for RTX 40 or 86 for RTX 30
.\Build-Runtime.ps1 -CudaArch 120
```

### 3. Optional: Enable Web Search (Bing RSS MCP)
Copy [qwen-web-mcp.example.json](qwen-web-mcp.example.json) to `qwen-web-mcp.json` and set `command` to your `python.exe` path (or launch with `-NoWebSearch`).

### 4. Start the WebUI Router (32K / 64K / 128K Switching)
```powershell
# Localhost only: http://127.0.0.1:18240 (add -NoChineseUI for the original English UI)
.\Start-Qwen4Router.ps1

# LAN access with auto-generated Bearer API key
.\Start-Qwen4Router.ps1 -Lan
```
Switch between `Kokona-Qwen4-32K`, `Kokona-Qwen4-64K`, and `Kokona-Qwen4-128K` in the top-left model selector (`--models-max 1` automatically unloads the previous preset to free VRAM).

---

## Licenses

- Scripts and configuration in this repository are licensed under [Apache-2.0](LICENSE).
- Third-party licenses are in [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES) (`llama.cpp` MIT, `LLVM OpenMP`).

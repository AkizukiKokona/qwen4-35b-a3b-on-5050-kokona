[中文](README.md) | **English**

# Qwen4-35B-A3B Local 8GB VRAM Deployment & Long-Context Tuning

Run `Qwen4-35B-A3B` locally on an **8 GB VRAM laptop GPU (RTX 5050 Laptop GDDR7)** with one-click `32K / 64K / 128K` context switching, powered by `llama.cpp` PR `#33682` (Q8 CUDA sparse flash-attention decode), Clang Zen 4 CPU MoE offload, localized WebUI, and keyless Bing RSS web search MCP.

---

## Benchmark (RTX 5050 Laptop 8GB GDDR7 · Clang Zen 4 + PR #33682 + MTP 2)

![Qwen4-35B-A3B Long-Context Benchmark](qwen4-benchmark-table-en.png)

| Context / Fill | Prompt | Cold TTFT | Warm Cache TTFT | Prefill | Decode | Draft Accepted | Needles | Peak VRAM |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **32K** (~24K fill) | 24,592 | 56.69 s | **0.75 s** | 433.9 tok/s | **30.62 tok/s** | 83 / 149 | 2/2 | 7315 MiB |
| **64K** (~48K fill) | 49,148 | 118.62 s | **0.79 s** | 414.5 tok/s | **26.74 tok/s** | 83 / 149 | 2/2 | 7766 MiB |
| **128K** (~96K fill) | 98,299 | 254.28 s | **0.84 s** | 386.7 tok/s | **27.15 tok/s** | 83 / 149 | 2/2 | 7745 MiB |

> [!NOTE]
> 8 GB VRAM is an extreme low-VRAM demonstration—you do not need such tight hardware. With 12 GB / 16 GB+ VRAM or higher memory bandwidth, offloading fewer MoE layers to CPU yields even higher throughput and productivity.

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

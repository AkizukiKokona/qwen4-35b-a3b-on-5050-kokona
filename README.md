**中文** | [English](README_EN.md)

# Qwen4-35B-A3B 本地 8GB 显存部署与长上下文调优

本项目用于在 **8 GB 显存笔记本 GPU（RTX 5050 Laptop GDDR7）** 上本地运行 `Qwen4-35B-A3B`（32K / 64K / 128K 一键切档），集成 `llama.cpp` PR `#33682`（Q8 CUDA 稀疏解码）、Clang Zen 4 CPU MoE 混合推理、汉化 WebUI 与免密钥联网搜索 MCP。

---

## 实测跑分（RTX 5050 Laptop 8GB GDDR7 · beellama v0.5.2 + KVarN5 + PR #33682 + MTP 2）

![Qwen4-35B-A3B 长上下文实测](qwen4-benchmark-table.png)

| 档位 / 实填长度 | 实际输入 | 冷灌首字 | 热缓存首字 | 预填充 | 生成速度 | 草稿接受 | 标签 | 读图首字 | 读图速度 | 整卡峰值 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **32K-Vision**（~24K 实填） | 24,466 | 57.09 s | **1.73 s** | 428.9 tok/s | **32.88 tok/s** | 66 / 80 | 2/2 | 3.45 s | 125.8 tok/s | 7736 MiB |
| **64K-Vision**（~48K 实填） | 48,966 | 83.65 s | **2.26 s** | 586.0 tok/s | **29.35 tok/s** | 53 / 68 | 2/2 | 3.38 s | 128.3 tok/s | 7648 MiB |
| **128K-Vision**（~96K 实填） | 97,966 | 216.24 s | **2.62 s** | 453.4 tok/s | **26.20 tok/s** | 66 / 86 | 2/2 | 3.50 s | 124.2 tok/s | 7520 MiB |

> [!NOTE]
> - **冷灌与热追加说明**：冷灌首字分别一次性灌入 `24,466` / `48,966` / `97,966` tokens；热缓存续聊因 `KVarN` 需保留 128-token 精确尾部并从检查点边界重算，每轮额外灌入约 `150~180` tokens（含重算尾部与本轮新输入）。
> - **读图测试条件**：使用 `640×640` JPEG 测试图（51.8 KB，含提示词共 432 tokens）+ `mmproj-BF16.gguf`（GPU 卸载），三档均准确识别画面内容。
> - 8 GB 显存只是极端条件下的极限验证，实际运行完全不需要这么极限的硬件；如果你有 12 GB / 16 GB+ 显存或更高内存带宽，减少卸载到 CPU 的 MoE 层数即可获得更高的生成速度与生产力。

---

## 快速使用

### 1. 下载模型权重（本仓库不含 GGUF）
前往 HuggingFace 下载 Unsloth 量化权重 `Qwen4-35B-A3B-UD-Q3_K_XL`（共两个分片：`00001-of-00002.gguf` 与 `00002-of-00002.gguf`），默认放到 `D:\Downloads`（或在 [qwen4-presets.ini](qwen4-presets.ini) 中修改 `m = ...` 路径）。

### 2. 一键编译运行时（自动合入 PR #33682）
需先安装 Visual Studio 2022 BuildTools、CUDA Toolkit（默认 13.3）与 Ninja（可选安装 LLVM `clang-cl` 以编译 Zen 4 CPU 后端）：

```powershell
# RTX 50 系列 (SM 120) 默认编译；其他显卡请改 -CudaArch（如 RTX 40 系列为 89，30 系列为 86）
.\Build-Runtime.ps1 -CudaArch 120
```

### 3. 可选：启用联网搜索（Bing RSS MCP）
复制 [qwen-web-mcp.example.json](qwen-web-mcp.example.json) 为 `qwen-web-mcp.json`，把 `command` 改为本机 `python.exe` 路径即可（不需要搜索可启动时加 `-NoWebSearch`）。

### 4. 启动汉化 WebUI 与 32K/64K/128K 选档路由
```powershell
# 仅本机访问 http://127.0.0.1:18240
.\Start-Qwen4Router.ps1

# 局域网访问（自动生成并启用 Bearer API Key）
.\Start-Qwen4Router.ps1 -Lan
```
打开网页后，在左上角模型下拉框切换 `Kokona-Qwen4-32K` / `Kokona-Qwen4-64K` / `Kokona-Qwen4-128K`（`--models-max 1` 会自动卸载旧档释放显存）。

---

## 许可证

- 本仓库脚本与配置采用 [Apache-2.0](LICENSE) 许可证。
- 第三方组件许可证见 [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES)（`llama.cpp` MIT、`LLVM OpenMP`）。

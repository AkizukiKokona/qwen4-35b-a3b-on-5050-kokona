[CmdletBinding()]
param(
    [string]$CudaArch = '120',
    [string]$CudaRoot = 'C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.3',
    [string]$VcVars64 = 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat',
    [string]$ClangCl = 'D:\LLVM\bin\clang-cl.exe',
    [string]$OutDir = 'runtime-b13023-zen4-pr33682',
    [switch]$SkipClangCpu
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$srcDir = Join-Path $root 'src-b13023-pr33682'
$patchPath = Join-Path $root 'patches\pr33682-q8-cuda-sparse-decode.patch'
if (-not (Test-Path -LiteralPath $patchPath -PathType Leaf)) { throw "Missing patch: $patchPath" }
if (-not (Test-Path -LiteralPath $VcVars64 -PathType Leaf)) { throw "Missing vcvars64.bat: $VcVars64" }
if (-not (Test-Path -LiteralPath (Join-Path $CudaRoot 'bin\nvcc.exe') -PathType Leaf)) { throw "Missing nvcc.exe under $CudaRoot" }

if (-not (Test-Path -LiteralPath $srcDir -PathType Container)) {
    Write-Host 'Cloning llama.cpp b13023...' -ForegroundColor Cyan
    git clone --depth 1 --branch b13023 https://github.com/ggml-org/llama.cpp.git $srcDir
    if ($LASTEXITCODE -ne 0) { throw 'git clone failed' }
    git -C $srcDir apply $patchPath
    if ($LASTEXITCODE -ne 0) { throw 'git apply PR #33682 patch failed' }
}

$cudaUnix = $CudaRoot -replace '\\', '/'
$buildDir = Join-Path $srcDir 'build'
$batMain = @"
call "$VcVars64" || exit /b 1
set "PATH=$CudaRoot\bin\x64;$CudaRoot\bin;%PATH%"
set "CUDAToolkit_ROOT=$CudaRoot"
cmake -S "$srcDir" -B "$buildDir" -G Ninja ^
  -DCMAKE_BUILD_TYPE=Release ^
  -DCUDAToolkit_ROOT="$cudaUnix" ^
  -DCMAKE_CUDA_COMPILER="$cudaUnix/bin/nvcc.exe" ^
  -DCMAKE_CUDA_ARCHITECTURES=$CudaArch ^
  -DGGML_CUDA=ON -DGGML_CUDA_FA_ALL_QUANTS=OFF ^
  -DGGML_NATIVE=OFF -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON ^
  -DGGML_AVX512=ON -DGGML_AVX512_VBMI=ON -DGGML_AVX512_VNNI=ON -DGGML_AVX512_BF16=OFF ^
  -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_TOOLS=ON -DLLAMA_BUILD_SERVER=ON || exit /b 1
cmake --build "$buildDir" --target llama-server --parallel || exit /b 1
"@
$batMainPath = Join-Path $srcDir 'build_main.bat'
Set-Content -LiteralPath $batMainPath -Value $batMain -Encoding ascii
cmd.exe /c $batMainPath
if ($LASTEXITCODE -ne 0) { throw 'Main CUDA build failed' }

$dest = Join-Path $root $OutDir
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path (Join-Path $buildDir 'bin\llama-server.exe') -Destination $dest -Force
Copy-Item -Path (Join-Path $buildDir 'bin\*.dll') -Destination $dest -Force

if (-not $SkipClangCpu -and (Test-Path -LiteralPath $ClangCl -PathType Leaf)) {
    Write-Host 'Building Clang Zen 4 ggml-cpu.dll (AVX512_BF16 + OpenMP)...' -ForegroundColor Cyan
    $clangDir = Split-Path -Parent $ClangCl
    $clangUnix = $ClangCl -replace '\\', '/'
    $cpuBuild = Join-Path $srcDir 'build-cpu-zen4'
    $batCpu = @"
call "$VcVars64" || exit /b 1
set "PATH=$clangDir;%PATH%"
cmake -S "$srcDir" -B "$cpuBuild" -G Ninja ^
  -DCMAKE_BUILD_TYPE=Release ^
  -DCMAKE_C_COMPILER="$clangUnix" ^
  -DCMAKE_CXX_COMPILER="$clangUnix" ^
  -DGGML_CUDA=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=ON ^
  -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON ^
  -DGGML_AVX512=ON -DGGML_AVX512_VBMI=ON -DGGML_AVX512_VNNI=ON -DGGML_AVX512_BF16=ON -DGGML_BMI2=ON ^
  -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_TOOLS=OFF || exit /b 1
cmake --build "$cpuBuild" --target ggml-cpu --parallel || exit /b 1
"@
    $batCpuPath = Join-Path $srcDir 'build_cpu_zen4.bat'
    Set-Content -LiteralPath $batCpuPath -Value $batCpu -Encoding ascii
    cmd.exe /c $batCpuPath
    if ($LASTEXITCODE -ne 0) { throw 'Clang Zen 4 CPU build failed' }
    Copy-Item -Path (Join-Path $cpuBuild 'bin\ggml-cpu.dll') -Destination (Join-Path $dest 'ggml-cpu.dll') -Force
    $libomp = Join-Path $clangDir 'libomp.dll'
    if (Test-Path -LiteralPath $libomp -PathType Leaf) { Copy-Item -Path $libomp -Destination $dest -Force }
}

Write-Host "Runtime staged cleanly at: $dest" -ForegroundColor Green

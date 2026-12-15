# Explicit opt-in installation of the Cantonese / mixed-language recognizer.
# Run from PowerShell; model files never enter the repository.
# The streaming zipformer (setup-stream.ps1) stays the fallback: without this model the
# default bilingual path keeps working exactly as before.
$ErrorActionPreference = 'Stop'
$root = Join-Path $HOME '.dsh/translator'
$python = "$root/eval-venv/Scripts/python.exe"
if (!(Test-Path $python)) {
  py -3.11 -m venv "$root/eval-venv"
  if ($LASTEXITCODE) { throw 'Install Python 3.11 x64 (py -3.11), then rerun .\setup-stream.ps1 from the repository root.' }
  & $python -m ensurepip --upgrade
}
& $python -m pip install --only-binary=:all: 'sherpa-onnx==2.0.3' 'numpy==1.26.4' 'PyAudioWPatch==0.2.12.9'
if ($LASTEXITCODE) { throw 'Dependency installation failed' }

# SenseVoice is multilingual per segment (zh/yue/en/ja/ko); 240 MB int8 is the size that
# keeps decode well ahead of real time on a laptop CPU.
$base = if ($env:SENSEVOICE_BASE) { $env:SENSEVOICE_BASE } else {
  'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main'
}
$model = "$root/sensevoice/models"; New-Item -ItemType Directory -Force "$model/sensevoice-onnx" | Out-Null
$hashes = @{
 'sensevoice-onnx/model.int8.onnx'='c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51'
 'sensevoice-onnx/tokens.txt'='f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc'
}
foreach ($name in $hashes.Keys) {
  $dest = "$model/$name"
  if ((Test-Path $dest) -and (Get-FileHash $dest).Hash -eq $hashes[$name]) { continue }
  # 240 MB is slow on a home connection but a partially written file would only fail later.
  curl.exe --fail --location --retry 2 --max-time 3600 "$base/$name" -o "$dest.part"
  if ($LASTEXITCODE -or (Get-FileHash "$dest.part").Hash -ne $hashes[$name]) { throw "Invalid download: $name" }
  Move-Item -Force "$dest.part" $dest
}

# The VAD that splits continuous microphone audio into sentences. Sherpa bundles a silero
# build, but pinning the upstream file keeps the endpointing identical across installs.
$silero = "$model/silero"; New-Item -ItemType Directory -Force $silero | Out-Null
if (!(Test-Path "$silero/silero_vad.onnx") -or
    (Get-FileHash "$silero/silero_vad.onnx").Hash -ne 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28') {
  curl.exe --fail --location --retry 2 --max-time 300 'https://github.com/snakers4/silero-vad/raw/master/src/silero_vad/data/silero_vad.onnx' -o "$silero/silero_vad.onnx.part"
  if ($LASTEXITCODE -or (Get-FileHash "$silero/silero_vad.onnx.part").Hash -ne 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28') { throw 'Invalid download: silero_vad.onnx' }
  Move-Item -Force "$silero/silero_vad.onnx.part" "$silero/silero_vad.onnx"
}
Set-Content "$model/READY" 'sensevoice-zh-en-ja-ko-yue-2024-07-17'
Write-Host 'Installed. Restart the translator; the default bilingual mode now uses SenseVoice.'

# Explicit, local English models setup for Windows x64.
$ErrorActionPreference='Stop'
$root=Join-Path $HOME '.dsh/translator'
$py="$root/eval-venv/Scripts/python.exe"
if (!(Test-Path $py)) { py -3.11 -m venv "$root/eval-venv"; if($LASTEXITCODE){throw 'Python 3.11 x64 required'} }
& $py -m ensurepip
& $py -m pip install 'vosk==0.3.45' 'faster-whisper==1.2.1' 'ctranslate2==4.9.1' 'numpy==1.26.4' 'PyAudioWPatch==0.2.12.9' 'sherpa-onnx==2.0.3'
if($LASTEXITCODE){throw 'Environment setup failed'}
$d="$root/eval-models";New-Item -Type Directory -Force "$d/whisper"|Out-Null
if(!(Test-Path "$d/vosk-model-small-en-us-0.15/am/final.mdl")){
 curl.exe -fsSL --retry 2 https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip -o "$d/vosk.zip"
 if($LASTEXITCODE -or (Get-FileHash "$d/vosk.zip").Hash -ne '30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498'){throw 'Invalid Vosk archive'}
 Expand-Archive -Force "$d/vosk.zip" $d
}
& $py -c "from huggingface_hub import snapshot_download;import sys;snapshot_download('Systran/faster-whisper-small', revision='536b0662742c02347bc0e980a01041f333bce120',allow_patterns=['config.json','model.bin','tokenizer.json','vocabulary.txt'], local_dir=sys.argv[1])" "$d/whisper"
if($LASTEXITCODE){throw 'Whisper download failed'}

param(
  [string]$ModelDir = (Join-Path $env:USERPROFILE ".models\asr"),
  [string]$Model = "nemo-parakeet-tdt-0.6b-v2",
  [string]$Quantization = "int8",
  [string]$VadModel = "silero"
)

$ErrorActionPreference = "Stop"

$venvPython = Join-Path $env:USERPROFILE ".config\herdr-app\data\voice-stt-venv\Scripts\python.exe"
if (!(Test-Path $venvPython)) {
  $venvDir = Split-Path (Split-Path $venvPython -Parent) -Parent
  Write-Host "Creating uv venv at $venvDir ..."
  uv venv --python 3.12 $venvDir
  uv pip install --python $venvPython "onnx-asr[cpu,hub]" sounddevice numpy
}

$asrSlug = ($Model -replace "[^a-zA-Z0-9._-]", "-")
$asrDir = Join-Path $ModelDir $asrSlug
$vadDir = Join-Path $ModelDir "silero-vad"

New-Item -ItemType Directory -Force -Path $asrDir | Out-Null
New-Item -ItemType Directory -Force -Path $vadDir | Out-Null

$code = @'
import sys
from pathlib import Path
from huggingface_hub import snapshot_download
import onnx_asr
from onnx_asr.model_specs import create_asr_resolver, create_vad_resolver

model_name, quant, asr_dir, vad_name, vad_dir = sys.argv[1:6]
asr_dir_p = Path(asr_dir)
vad_dir_p = Path(vad_dir)

asr_res = create_asr_resolver(model_name)
asr_patterns = list(asr_res.model_spec.file_patterns(quant or None).values()) + ["config.json", "nemo*.onnx"]
print(f"Downloading {asr_res.model_spec.repo_id} ({quant}) into {asr_dir_p} ...")
snapshot_download(
    repo_id=asr_res.model_spec.repo_id,
    local_dir=str(asr_dir_p),
    allow_patterns=asr_patterns,
)

vad_res = create_vad_resolver(vad_name)
vad_patterns = list(vad_res.model_spec.file_patterns(None).values()) + ["config.json"]
print(f"Downloading {vad_res.model_spec.repo_id} into {vad_dir_p} ...")
snapshot_download(
    repo_id=vad_res.model_spec.repo_id,
    local_dir=str(vad_dir_p),
    allow_patterns=vad_patterns,
)

# Verify local loading works cleanly.
onnx_asr.load_model(model_name, path=asr_dir_p, quantization=quant or None)
onnx_asr.load_vad(vad_name, path=vad_dir_p)
print(f"MODEL_PATH={asr_dir_p}")
print(f"VAD_PATH={vad_dir_p}")
'@

$code | & $venvPython - $Model $Quantization $asrDir $VadModel $vadDir
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

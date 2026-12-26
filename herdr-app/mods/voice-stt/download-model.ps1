param(
  [string]$ModelDir = (Join-Path $env:USERPROFILE ".models\asr"),
  [string]$Arch = "medium-streaming",
  [string]$Language = "en"
)

$ErrorActionPreference = "Stop"

$venvPython = Join-Path $env:USERPROFILE ".config\herdr-app\data\voice-stt-venv\Scripts\python.exe"
if (!(Test-Path $venvPython)) {
  $venvDir = Split-Path (Split-Path $venvPython -Parent) -Parent
  Write-Host "Creating uv venv at $venvDir ..."
  uv venv --python 3.12 $venvDir
  uv pip install --python $venvPython moonshine-voice
}

New-Item -ItemType Directory -Force -Path $ModelDir | Out-Null

$code = @'
import sys
from pathlib import Path
from moonshine_voice import get_model_for_language, string_to_model_arch

model_dir, arch_name, lang = sys.argv[1], sys.argv[2], sys.argv[3]
arch = string_to_model_arch(arch_name)
root = Path(model_dir)
model_path, resolved_arch = get_model_for_language(lang, arch, cache_root=root)
print(f"MODEL_PATH={model_path}")
print(f"MODEL_ARCH={resolved_arch.name}")
'@

$code | & $venvPython - $ModelDir $Arch $Language
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

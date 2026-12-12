$ErrorActionPreference = 'Stop'
node (Join-Path $PSScriptRoot '../core/doctor.mjs')
exit $LASTEXITCODE

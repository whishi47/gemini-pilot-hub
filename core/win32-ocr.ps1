# Gemini Pilot Hub - Windows 离线 WinRT OCR 文字定位脚本
# SPDX-License-Identifier: AGPL-3.0-only
param(
  [Parameter(Mandatory = $true)][string]$ImagePath,
  [string]$Query = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and
  $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRtResult($AsyncOp, $ReturnType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($ReturnType).Invoke($null, @($AsyncOp))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}

function Resolve-OcrEngine {
  $profileEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($profileEngine) { return $profileEngine }

  foreach ($locale in @("zh-Hans-CN", "en-US")) {
    $langObj = [Windows.Globalization.Language]::new($locale)
    $fallback = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langObj)
    if ($fallback) { return $fallback }
  }
  throw "No usable Windows WinRT OCR language pack is installed."
}

$fullPath = [System.IO.Path]::GetFullPath($ImagePath)
$fileStream = $null
$softBitmap = $null
$imgW = 0
$imgH = 0
$ocrOutput = $null

try {
  $storageFile = Await-WinRtResult ([Windows.Storage.StorageFile]::GetFileFromPathAsync($fullPath)) ([Windows.Storage.StorageFile])
  $fileStream = Await-WinRtResult ($storageFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await-WinRtResult ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($fileStream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $imgW = $decoder.PixelWidth
  $imgH = $decoder.PixelHeight
  $softBitmap = Await-WinRtResult ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $ocrEngine = Resolve-OcrEngine
  $ocrOutput = Await-WinRtResult ($ocrEngine.RecognizeAsync($softBitmap)) ([Windows.Media.Ocr.OcrResult])
} finally {
  if ($softBitmap) { try { $softBitmap.Dispose() } catch {} }
  if ($fileStream) { try { $fileStream.Dispose() } catch {} }
}

$keywords = @()
if ($Query) {
  $keywords = @($Query -split '\|' | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 })
}

$allEntries = New-Object System.Collections.Generic.List[object]
$hitEntries = New-Object System.Collections.Generic.List[object]

foreach ($ocrLine in $ocrOutput.Lines) {
  $left = [double]::PositiveInfinity
  $top = [double]::PositiveInfinity
  $right = 0.0
  $bottom = 0.0

  foreach ($word in $ocrLine.Words) {
    $box = $word.BoundingRect
    if ($box.X -lt $left) { $left = $box.X }
    if ($box.Y -lt $top) { $top = $box.Y }
    if (($box.X + $box.Width) -gt $right) { $right = $box.X + $box.Width }
    if (($box.Y + $box.Height) -gt $bottom) { $bottom = $box.Y + $box.Height }
  }
  if ([double]::IsInfinity($left)) { continue }

  $mergedText = ($ocrLine.Text -replace '(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])', '')
  $record = [ordered]@{
    text   = $mergedText
    x      = [Math]::Round($left)
    y      = [Math]::Round($top)
    width  = [Math]::Round($right - $left)
    height = [Math]::Round($bottom - $top)
    cx     = [Math]::Round(($left + $right) / 2.0)
    cy     = [Math]::Round(($top + $bottom) / 2.0)
  }
  $allEntries.Add($record)

  if ($keywords.Count -gt 0) {
    foreach ($kw in $keywords) {
      $cmp = [System.StringComparison]::OrdinalIgnoreCase
      if ($mergedText.IndexOf($kw, $cmp) -ge 0 -or $ocrLine.Text.IndexOf($kw, $cmp) -ge 0) {
        $hitEntries.Add($record)
        break
      }
    }
  }
}

$cap = if ($keywords.Count -gt 0 -and $hitEntries.Count -gt 0) { 40 } else { 80 }
$takeCount = [Math]::Min($cap, $allEntries.Count)
$trimmedLines = New-Object System.Collections.ArrayList
for ($idx = 0; $idx -lt $takeCount; $idx++) {
  [void]$trimmedLines.Add($allEntries[$idx])
}
$matchedList = New-Object System.Collections.ArrayList
foreach ($entry in $hitEntries) {
  [void]$matchedList.Add($entry)
}

$response = [ordered]@{
  width     = $imgW
  height    = $imgH
  lineCount = $allEntries.Count
  query     = $Query
  matches   = $matchedList
  lines     = $trimmedLines
}
$response | ConvertTo-Json -Depth 5 -Compress

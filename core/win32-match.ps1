# Gemini Pilot Hub - 本地多尺度 NCC 图像模板匹配脚本
# SPDX-License-Identifier: AGPL-3.0-only
param(
  [Parameter(Mandatory = $true)][Alias("ScreenPath")][string]$CapturePath,
  [Parameter(Mandatory = $true)][Alias("TemplatePath")][string]$PatternPath,
  [Alias("Threshold")][double]$ScoreFloor = 0.80,
  [Alias("Scales")][string]$ScaleList = "1.0"
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;

public static class PilotVisionMatcher {
    private struct GrayImage {
        public byte[] Pixels;
        public int Width;
        public int Height;
    }

    private struct Candidate {
        public double Score;
        public int X;
        public int Y;
    }

    private static GrayImage ExtractLuma(Bitmap src) {
        int width = src.Width;
        int height = src.Height;
        var bounds = new Rectangle(0, 0, width, height);
        var locked = src.LockBits(bounds, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        int rowStride = locked.Stride;
        byte[] bgr = new byte[rowStride * height];
        Marshal.Copy(locked.Scan0, bgr, 0, bgr.Length);
        src.UnlockBits(locked);

        byte[] luma = new byte[width * height];
        for (int row = 0; row < height; row++) {
            int srcBase = row * rowStride;
            int dstBase = row * width;
            for (int col = 0; col < width; col++) {
                int idx = srcBase + col * 3;
                int yVal = (bgr[idx + 2] * 77 + bgr[idx + 1] * 150 + bgr[idx] * 29) >> 8;
                luma[dstBase + col] = (byte)yVal;
            }
        }
        return new GrayImage { Pixels = luma, Width = width, Height = height };
    }

    private static void MeasurePattern(GrayImage tpl, int stride, out double avg, out double l2Norm) {
        double total = 0.0;
        int count = 0;
        for (int r = 0; r < tpl.Height; r += stride) {
            int offset = r * tpl.Width;
            for (int c = 0; c < tpl.Width; c += stride) {
                total += tpl.Pixels[offset + c];
                count++;
            }
        }
        avg = total / Math.Max(1, count);

        double sqSum = 0.0;
        for (int r = 0; r < tpl.Height; r += stride) {
            int offset = r * tpl.Width;
            for (int c = 0; c < tpl.Width; c += stride) {
                double diff = tpl.Pixels[offset + c] - avg;
                sqSum += diff * diff;
            }
        }
        l2Norm = Math.Sqrt(sqSum);
    }

    private static double ScorePatch(GrayImage frame, GrayImage tpl, int originX, int originY, int stride, double tplAvg, double tplNorm) {
        double sumS = 0.0;
        double sumSq = 0.0;
        double cross = 0.0;
        int samples = 0;

        for (int r = 0; r < tpl.Height; r += stride) {
            int fRow = (originY + r) * frame.Width + originX;
            int tRow = r * tpl.Width;
            for (int c = 0; c < tpl.Width; c += stride) {
                double fVal = frame.Pixels[fRow + c];
                double tVal = tpl.Pixels[tRow + c];
                sumS += fVal;
                sumSq += fVal * fVal;
                cross += fVal * (tVal - tplAvg);
                samples++;
            }
        }

        double variance = sumSq - (sumS * sumS) / samples;
        if (variance < 1e-6) return 0.0;
        double scaleDenom = Math.Sqrt(variance) * tplNorm;
        return scaleDenom > 1e-6 ? cross / scaleDenom : 0.0;
    }

    private static void InsertTopCandidate(Candidate[] topList, double score, int x, int y) {
        int last = topList.Length - 1;
        if (score <= topList[last].Score) return;
        int idx = last;
        while (idx > 0 && score > topList[idx - 1].Score) {
            topList[idx] = topList[idx - 1];
            idx--;
        }
        topList[idx] = new Candidate { Score = score, X = x, Y = y };
    }

    public static string Locate(string captureFile, string patternFile, double minScore, double[] scaleList) {
        using (var frameBmp = new Bitmap(captureFile))
        using (var basePattern = new Bitmap(patternFile)) {
            GrayImage frame = ExtractLuma(frameBmp);
            double peakScore = -1.0;
            int peakX = 0, peakY = 0, peakW = 0, peakH = 0;
            double peakScale = 1.0;

            foreach (double factor in scaleList) {
                int targetW = Math.Max(4, (int)Math.Round(basePattern.Width * factor));
                int targetH = Math.Max(4, (int)Math.Round(basePattern.Height * factor));
                if (targetW > frame.Width || targetH > frame.Height) continue;

                bool reused = Math.Abs(factor - 1.0) < 1e-3;
                Bitmap scaledBmp = reused ? basePattern : new Bitmap(basePattern, new Size(targetW, targetH));
                try {
                    GrayImage tpl = ExtractLuma(scaledBmp);
                    int coarseStep = (targetW >= 24 && targetH >= 24) ? 4 : 2;
                    double coarseAvg, coarseNorm;
                    MeasurePattern(tpl, coarseStep, out coarseAvg, out coarseNorm);
                    if (coarseNorm < 1e-6) continue;

                    var shortlist = new Candidate[5];
                    for (int k = 0; k < shortlist.Length; k++) shortlist[k].Score = -2.0;

                    int limitX = frame.Width - targetW;
                    int limitY = frame.Height - targetH;
                    for (int row = 0; row <= limitY; row += coarseStep) {
                        for (int col = 0; col <= limitX; col += coarseStep) {
                            double val = ScorePatch(frame, tpl, col, row, coarseStep, coarseAvg, coarseNorm);
                            InsertTopCandidate(shortlist, val, col, row);
                        }
                    }

                    double fineAvg, fineNorm;
                    MeasurePattern(tpl, 1, out fineAvg, out fineNorm);
                    if (fineNorm < 1e-6) continue;

                    foreach (var cand in shortlist) {
                        if (cand.Score < -1.5) break;
                        int startY = Math.Max(0, cand.Y - coarseStep);
                        int endY = Math.Min(limitY, cand.Y + coarseStep);
                        int startX = Math.Max(0, cand.X - coarseStep);
                        int endX = Math.Min(limitX, cand.X + coarseStep);

                        for (int row = startY; row <= endY; row++) {
                            for (int col = startX; col <= endX; col++) {
                                double refined = ScorePatch(frame, tpl, col, row, 1, fineAvg, fineNorm);
                                if (refined > peakScore) {
                                    peakScore = refined;
                                    peakX = col;
                                    peakY = row;
                                    peakW = targetW;
                                    peakH = targetH;
                                    peakScale = factor;
                                }
                            }
                        }
                    }
                } finally {
                    if (!reused) scaledBmp.Dispose();
                }
            }

            bool matched = peakScore >= minScore;
            int centerX = peakX + peakW / 2;
            int centerY = peakY + peakH / 2;
            return string.Format(
                CultureInfo.InvariantCulture,
                "{{\"found\":{0},\"score\":{1:F4},\"threshold\":{2:F4},\"x\":{3},\"y\":{4},\"width\":{5},\"height\":{6},\"cx\":{7},\"cy\":{8},\"scale\":{9:F2},\"screenWidth\":{10},\"screenHeight\":{11}}}",
                matched ? "true" : "false", peakScore, minScore, peakX, peakY, peakW, peakH, centerX, centerY, peakScale, frame.Width, frame.Height
            );
        }
    }
}
"@

$parsedScales = New-Object System.Collections.Generic.List[double]
foreach ($token in ($ScaleList -split ',')) {
  $clean = $token.Trim()
  if ($clean.Length -eq 0) { continue }
  $num = 0.0
  $ok = [double]::TryParse($clean, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$num)
  if ($ok -and $num -gt 0.05 -and $num -le 5.0) {
    $parsedScales.Add($num)
  }
}

if ($parsedScales.Count -eq 0) {
  throw "Invalid scale list; provide comma-separated floats within (0.05, 5.0], e.g. '0.8,1.0,1.2'."
}

[PilotVisionMatcher]::Locate($CapturePath, $PatternPath, $ScoreFloor, $parsedScales.ToArray())

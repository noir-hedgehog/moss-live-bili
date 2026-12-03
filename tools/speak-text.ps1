# 把一段文字用 Windows SAPI 合成成 wav（不联网，免费）。用法：-TextFile 文本(UTF-8) -Out wav路径 [-Voice 名称片段] [-Rate 0]
param([string]$TextFile, [string]$Out, [string]$Voice = '', [int]$Rate = 0)
Add-Type -AssemblyName System.Speech
$text = [IO.File]::ReadAllText($TextFile, [Text.Encoding]::UTF8)
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
if ($Voice) { try { $s.SelectVoice(($s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Name -like "*$Voice*" } | Select-Object -First 1).VoiceInfo.Name) } catch {} }
else {
  $zh = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh*' } | Select-Object -First 1
  if ($zh) { $s.SelectVoice($zh.VoiceInfo.Name) }
}
$s.Rate = $Rate
$s.SetOutputToWaveFile($Out)
$s.Speak($text)
$s.Dispose()
Write-Output 'OK'

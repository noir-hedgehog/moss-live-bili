# 用 Windows 中文 SAPI 生成独白/弹幕触发语音，转成 16kHz 单声道 S16LE PCM。
# 文案写入 UTF-8 临时文件再合成，避免 PowerShell 5 在无 BOM 脚本里把中文默认参数读空（此前会写出只有 46 字节头的空 wav）。
param(
  [string]$IdleText = '',
  [string]$ReplyText = ''
)
$ErrorActionPreference = 'Stop'
if (-not $IdleText) { $IdleText = '接着往下说，讲讲你自己的想法吧。' }
if (-not $ReplyText) { $ReplyText = '有弹幕了，回一下，然后接着刚才的话题继续。' }

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$out = Join-Path $root 'assets'
$speak = Join-Path $PSScriptRoot 'speak-text.ps1'
New-Item -ItemType Directory -Force -Path $out | Out-Null
if (-not (Test-Path $speak)) { throw "找不到 $speak" }

function Get-Ffmpeg {
  $cmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw '找不到 ffmpeg，请先安装并加入 PATH'
}

function Make-Clip([string]$text, [string]$stem) {
  $text = [string]$text
  if (-not $text.Trim()) { throw "$stem 的文案是空的" }
  $tmp = Join-Path $env:TEMP ("moss-clip-" + $stem + "-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $txt = Join-Path $tmp 'in.txt'
    $wav = Join-Path $tmp 'out.wav'
    $pcmTmp = Join-Path $tmp 'out.pcm'
    [IO.File]::WriteAllText($txt, $text, (New-Object System.Text.UTF8Encoding $false))
    $p = Start-Process -FilePath 'powershell' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',$speak,'-TextFile',$txt,'-Out',$wav,'-Voice','Huihui','-Rate','-1') -Wait -PassThru -NoNewWindow
    if ($p.ExitCode -ne 0 -or -not (Test-Path $wav) -or (Get-Item $wav).Length -lt 1000) {
      throw ("语音合成失败：wav 不存在或太小 " + $(if (Test-Path $wav) { (Get-Item $wav).Length } else { 0 }) + " 字节")
    }
    $ff = Get-Ffmpeg
    & $ff -hide_banner -loglevel error -y -i $wav -ac 1 -ar 16000 -f s16le $pcmTmp
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $pcmTmp) -or (Get-Item $pcmTmp).Length -lt 1000) {
      throw ("ffmpeg 转码失败：pcm " + $(if (Test-Path $pcmTmp) { (Get-Item $pcmTmp).Length } else { 0 }) + " 字节")
    }
    $pcm = Join-Path $out ($stem + '.pcm')
    Copy-Item -Force $pcmTmp $pcm
    $n = (Get-Item $pcm).Length
    if ($n % 2 -ne 0) { throw "$stem 字节数不是偶数，不像 s16le" }
    Write-Host ("{0}: {1} ({2} bytes, {3} ms) text={4}" -f $stem, $pcm, $n, [int]($n/32), $text)
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}

Make-Clip $IdleText 'prompt-idle'
Make-Clip $ReplyText 'prompt-danmaku'
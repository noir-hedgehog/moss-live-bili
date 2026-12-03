# Native file picker for the local config UI. stdout is the path or empty.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Filter = 'Video (*.mp4;*.mkv;*.webm;*.mov;*.avi;*.flv;*.ts;*.m4v)|*.mp4;*.mkv;*.webm;*.mov;*.avi;*.flv;*.ts;*.m4v|All (*.*)|*.*'
$d.Title = 'Choose a local video to uplink to MOSS'
$d.Multiselect = $false
$d.CheckFileExists = $true
if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  $d.FileName
}

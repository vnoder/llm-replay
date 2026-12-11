<#
  win-proc-stats.ps1 — 读一个仍在运行的进程的 CPU 与内存峰值，写成 JSON。

  powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File win-proc-stats.ps1 -ProcessId 1234 -Out stats.json

  被测的回放服务器由 bench 脚本自己 spawn，杀之前用这个读一次：Process 对象上的
  TotalProcessorTime / PeakWorkingSet64 / PeakPagedMemorySize64 覆盖该进程整个生命周期，
  进程一退出就读不到了，所以必须"先读后杀"。
#>
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][string]$Out
)

$ErrorActionPreference = 'Stop'
$p = Get-Process -Id $ProcessId
$result = [pscustomobject]@{
  pid               = $ProcessId
  cpu_ms           = [math]::Round($p.TotalProcessorTime.TotalMilliseconds, 1)
  cpu_user_ms      = [math]::Round($p.UserProcessorTime.TotalMilliseconds, 1)
  cpu_kernel_ms    = [math]::Round($p.PrivilegedProcessorTime.TotalMilliseconds, 1)
  peak_ws_bytes    = [int64]$p.PeakWorkingSet64
  peak_commit_bytes = [int64]$p.PeakPagedMemorySize64
  sampled_at       = (Get-Date).ToString('o')
}
[System.IO.File]::WriteAllText($Out, ($result | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))

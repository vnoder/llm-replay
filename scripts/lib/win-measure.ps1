<#
  win-measure.ps1 — 在 Windows Job Object 里启动一个进程树，测量 CPU 与内存。

  由 scripts/bench-pi.mjs 调用：
    powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File win-measure.ps1 -Spec <spec.json>

  spec.json: { exe, args[], cwd, outFile, errFile, resultFile, sampleMs }

  为什么要 Job Object：进程退出的那一刻它的 CPU 时间就从 Process 对象上消失了，
  纯轮询会漏掉短命的 bash / node 子进程。Job 的 accounting 会把**已经退出**的
  子进程时间也算进来（TotalTerminatedProcesses 可佐证）。

  采样器（本脚本所在的 PowerShell 进程）不放进 Job，它的 CPU 单独记录为
  sampler_cpu_ms，不进被测进程树的账。
#>
param(
  [Parameter(Mandatory = $true)][string]$Spec
)

$ErrorActionPreference = 'Stop'

$cs = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class WinMeasure
{
    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime;
        public long TotalKernelTime;
        public long ThisPeriodTotalUserTime;
        public long ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount;
        public uint TotalProcesses;
        public uint ActiveProcesses;
        public uint TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct PROCESSENTRY32W
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_MEMORY_COUNTERS
    {
        public uint cb;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize;
        public UIntPtr WorkingSetSize;
        public UIntPtr QuotaPeakPagedPoolUsage;
        public UIntPtr QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage;
        public UIntPtr QuotaNonPagedPoolUsage;
        public UIntPtr PagefileUsage;
        public UIntPtr PeakPagefileUsage;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len);

    [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "QueryInformationJobObject")]
    static extern bool QueryAccounting(IntPtr job, int infoClass, ref JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, uint len, IntPtr retLen);

    [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "QueryInformationJobObject")]
    static extern bool QueryLimits(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len, IntPtr retLen);

    [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "QueryInformationJobObject")]
    static extern bool QueryPids(IntPtr job, int infoClass, IntPtr info, uint len, IntPtr retLen);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W pe);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W pe);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

    [DllImport("psapi.dll", SetLastError = true)]
    static extern bool GetProcessMemoryInfo(IntPtr h, ref PROCESS_MEMORY_COUNTERS c, uint cb);

    /// <summary>建 Job（KILL_ON_JOB_CLOSE：本脚本若被强杀，被测树一起收尸，不留孤儿）。</summary>
    public static IntPtr CreateJob()
    {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return IntPtr.Zero;
        var ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        ext.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        SetInformationJobObject(job, 9, ref ext, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
        return job;
    }

    public static bool Assign(IntPtr job, IntPtr process) { return AssignProcessToJobObject(job, process); }

    public static void Close(IntPtr job) { if (job != IntPtr.Zero) CloseHandle(job); }

    /// <summary>[userMs, kernelMs, totalProcesses, activeProcesses, terminatedProcesses]</summary>
    public static double[] Accounting(IntPtr job)
    {
        var info = new JOBOBJECT_BASIC_ACCOUNTING_INFORMATION();
        bool ok = QueryAccounting(job, 1, ref info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero);
        if (!ok) return new double[] { 0, 0, 0, 0, 0 };
        return new double[] {
            info.TotalUserTime / 10000.0,
            info.TotalKernelTime / 10000.0,
            info.TotalProcesses,
            info.ActiveProcesses,
            info.TotalTerminatedProcesses
        };
    }

    /// <summary>[peakProcessWorkingSetBytes, peakJobCommittedBytes]</summary>
    public static double[] Limits(IntPtr job)
    {
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        bool ok = QueryLimits(job, 9, ref info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)), IntPtr.Zero);
        if (!ok) return new double[] { 0, 0 };
        return new double[] { info.PeakProcessMemoryUsed.ToUInt64(), info.PeakJobMemoryUsed.ToUInt64() };
    }

    /// <summary>
    /// 以 Job 的进程 ID 列表为准统计 [工作集字节和, 进程数]。
    /// 比"按 ParentProcessId 遍历"可靠：不会因为 PID 复用把无关进程算进来，
    /// 也不会漏掉父进程已经退出的孙进程（Job 里的进程仍然是 Job 的成员）。
    /// </summary>
    public static double[] JobWorkingSet(IntPtr job, int maxPids)
    {
        int headerSize = 8; // uint NumberOfAssignedProcesses; uint NumberOfProcessIdsInList; 之后是 ULONG_PTR[]
        int bufSize = headerSize + maxPids * IntPtr.Size;
        IntPtr buf = Marshal.AllocHGlobal(bufSize);
        try
        {
            for (int i = 0; i < bufSize; i++) Marshal.WriteByte(buf, i, 0);
            if (!QueryPids(job, 3, buf, (uint)bufSize, IntPtr.Zero))
                return new double[] { -1, 0 };
            uint count = (uint)Marshal.ReadInt32(buf, 4);
            if (count > (uint)maxPids) count = (uint)maxPids;
            double ws = 0;
            int n = 0;
            for (uint i = 0; i < count; i++)
            {
                long raw = Marshal.ReadIntPtr(buf, headerSize + (int)i * IntPtr.Size).ToInt64();
                uint pid = (uint)raw;
                double w;
                if (pid != 0 && TryWorkingSet(pid, out w)) { ws += w; n++; }
            }
            return new double[] { ws, n };
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    /// <summary>以 rootPid 为根的子树的 [工作集字节和, 进程数]（Job 查询失败时的兜底）。</summary>
    public static double[] TreeWorkingSet(int rootPid)
    {
        var pids = new List<uint>();
        var ppids = new List<uint>();
        IntPtr snap = CreateToolhelp32Snapshot(0x2, 0); // TH32CS_SNAPPROCESS
        if (snap != (IntPtr)(-1))
        {
            try
            {
                var pe = new PROCESSENTRY32W();
                pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                if (Process32FirstW(snap, ref pe))
                {
                    do { pids.Add(pe.th32ProcessID); ppids.Add(pe.th32ParentProcessID); }
                    while (Process32NextW(snap, ref pe));
                }
            }
            finally { CloseHandle(snap); }
        }

        var children = new Dictionary<uint, List<uint>>();
        for (int i = 0; i < pids.Count; i++)
        {
            if (!children.ContainsKey(ppids[i])) children[ppids[i]] = new List<uint>();
            children[ppids[i]].Add(pids[i]);
        }

        double ws = 0;
        int count = 0;
        var stack = new Stack<uint>();
        var seen = new HashSet<uint>();
        stack.Push((uint)rootPid);
        while (stack.Count > 0)
        {
            uint pid = stack.Pop();
            if (!seen.Add(pid)) continue;
            double w;
            if (TryWorkingSet(pid, out w)) { ws += w; count++; }
            List<uint> kids;
            if (children.TryGetValue(pid, out kids)) foreach (uint k in kids) stack.Push(k);
        }
        return new double[] { ws, count };
    }

    static bool TryWorkingSet(uint pid, out double bytes)
    {
        bytes = 0;
        IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (h == IntPtr.Zero) return false;
        try
        {
            var c = new PROCESS_MEMORY_COUNTERS();
            c.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS));
            if (!GetProcessMemoryInfo(h, ref c, c.cb)) return false;
            bytes = (double)c.WorkingSetSize.ToUInt64();
            return true;
        }
        finally { CloseHandle(h); }
    }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp

# ------------------------------------------------------------------ 命令行拼装
# PS 5.1 的 ProcessStartInfo 没有 ArgumentList，只能自己按 Windows 的引号规则拼。
function Quote-Arg([string]$s) {
  if ($null -eq $s) { $s = '' }
  if ($s.Length -eq 0) { return '""' }
  $needQuote = $false
  foreach ($ch in $s.ToCharArray()) {
    if ($ch -eq ' ' -or $ch -eq "`t" -or $ch -eq '"' -or $ch -eq "`n" -or $ch -eq "`v") { $needQuote = $true; break }
  }
  if (-not $needQuote) { return $s }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $bs = 0
  foreach ($ch in $s.ToCharArray()) {
    if ($ch -eq '\') { $bs++; continue }
    if ($ch -eq '"') { [void]$sb.Append('\' * (($bs * 2) + 1)); [void]$sb.Append('"'); $bs = 0; continue }
    if ($bs -gt 0) { [void]$sb.Append('\' * $bs); $bs = 0 }
    [void]$sb.Append($ch)
  }
  if ($bs -gt 0) { [void]$sb.Append('\' * ($bs * 2)) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

# ------------------------------------------------------------------ 主流程
$specObj = Get-Content -LiteralPath $Spec -Raw -Encoding UTF8 | ConvertFrom-Json
$sampleMs = 100
if ($null -ne $specObj.sampleMs) { $sampleMs = [int]$specObj.sampleMs }

$job = [WinMeasure]::CreateJob()
if ($job -eq [IntPtr]::Zero) { throw 'CreateJobObject 失败' }

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $specObj.exe
$psi.Arguments = (($specObj.args | ForEach-Object { Quote-Arg $_ }) -join ' ')
$psi.WorkingDirectory = $specObj.cwd
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
# 子进程输出是 UTF-8；不显式指定的话 .NET 会按机器 ANSI 代码页(GBK)解码，中文全成乱码
$utf8 = New-Object System.Text.UTF8Encoding($false)
$psi.StandardOutputEncoding = $utf8
$psi.StandardErrorEncoding = $utf8

$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi

$self = [System.Diagnostics.Process]::GetCurrentProcess()
$samplerCpu0 = $self.TotalProcessorTime.TotalMilliseconds
$startedAt = (Get-Date).ToString('o')

$sw = [System.Diagnostics.Stopwatch]::StartNew()
if (-not $proc.Start()) { throw '进程启动失败' }
$startedMs = $sw.Elapsed.TotalMilliseconds
$assigned = [WinMeasure]::Assign($job, $proc.Handle)
$assignMs = $sw.Elapsed.TotalMilliseconds

# --print 模式 pi 等 stdin EOF：立刻关掉输入管道（等同 stdio: 'ignore' 的立即 EOF）
$proc.StandardInput.Close()
$outTask = $proc.StandardOutput.ReadToEndAsync()
$errTask = $proc.StandardError.ReadToEndAsync()

$sampledWs = New-Object System.Collections.Generic.List[double]
$sampledT = New-Object System.Collections.Generic.List[double]
$sampledCpu = New-Object System.Collections.Generic.List[double]
$maxTree = 0
$peakCpuPct = 0.0
$peakWs = 0.0
$peakWsProcCount = 0
$peakWsAtMs = 0.0
$prevCpu = 0.0
$prevT = 0.0

while (-not $proc.HasExited) {
  Start-Sleep -Milliseconds $sampleMs
  $now = $sw.Elapsed.TotalMilliseconds
  $acc = [WinMeasure]::Accounting($job)
  $cpu = $acc[0] + $acc[1]
  $tree = [WinMeasure]::JobWorkingSet($job, 256)
  if ($tree[0] -lt 0) { $tree = [WinMeasure]::TreeWorkingSet($proc.Id) }
  if ($tree[1] -gt $maxTree) { $maxTree = [int]$tree[1] }
  if ($tree[0] -gt $peakWs) { $peakWs = $tree[0]; $peakWsProcCount = [int]$tree[1]; $peakWsAtMs = $now }
  $dt = $now - $prevT
  if ($dt -gt 0) {
    $pct = (($cpu - $prevCpu) / $dt) * 100.0
    if ($pct -gt $peakCpuPct) { $peakCpuPct = $pct }
  }
  $sampledWs.Add($tree[0]); $sampledT.Add($now); $sampledCpu.Add($cpu)
  $prevCpu = $cpu; $prevT = $now
}

$proc.WaitForExit()
$wallMs = $sw.Elapsed.TotalMilliseconds

$stdout = $outTask.Result
$stderr = $errTask.Result
[System.IO.File]::WriteAllText($specObj.outFile, $stdout, (New-Object System.Text.UTF8Encoding($false)))
[System.IO.File]::WriteAllText($specObj.errFile, $stderr, (New-Object System.Text.UTF8Encoding($false)))

$acc = [WinMeasure]::Accounting($job)
$lim = [WinMeasure]::Limits($job)
[WinMeasure]::Close($job)

# 时间加权平均工作集：采样点之间的区间按前一个采样值计
$avgWs = 0.0
if ($sampledWs.Count -gt 0) {
  $weighted = 0.0
  $totalW = 0.0
  for ($i = 0; $i -lt $sampledWs.Count; $i++) {
    $t0 = if ($i -eq 0) { 0.0 } else { $sampledT[$i - 1] }
    $w = $sampledT[$i] - $t0
    $weighted += $sampledWs[$i] * $w
    $totalW += $w
  }
  if ($totalW -gt 0) { $avgWs = $weighted / $totalW }
}

$samplerCpu1 = $self.TotalProcessorTime.TotalMilliseconds

$cpuTotal = $acc[0] + $acc[1]
$avgCpuPct = 0.0
if ($wallMs -gt 0) { $avgCpuPct = [math]::Round(($cpuTotal / $wallMs) * 100.0, 1) }
$sampleMedian = 0.0
if ($sampledT.Count -gt 1) {
  $sampleMedian = [math]::Round((($sampledT[$sampledT.Count - 1] - $sampledT[0]) / ($sampledT.Count - 1)), 1)
}

$result = [pscustomobject]@{
  wall_ms                 = [math]::Round($wallMs, 1)
  exit_code               = $proc.ExitCode
  job_assigned            = $assigned
  job_assign_at_ms        = [math]::Round($assignMs, 2)
  job_start_at_ms         = [math]::Round($startedMs, 2)
  cpu_user_ms             = [math]::Round($acc[0], 1)
  cpu_kernel_ms           = [math]::Round($acc[1], 1)
  cpu_total_ms            = [math]::Round($cpuTotal, 1)
  avg_cpu_pct_single      = $avgCpuPct
  peak_cpu_pct_single     = [math]::Round($peakCpuPct, 1)
  peak_ws_bytes           = [math]::Round($peakWs, 0)
  avg_ws_bytes            = [math]::Round($avgWs, 0)
  peak_ws_proc_count      = $peakWsProcCount
  peak_ws_at_ms           = [math]::Round($peakWsAtMs, 0)
  job_peak_commit_bytes   = [int64]$lim[1]
  job_peak_process_commit_bytes = [int64]$lim[0]
  job_total_processes     = [int]$acc[2]
  job_terminated_procs    = [int]$acc[4]
  job_active_procs_end    = [int]$acc[3]
  max_tree_processes      = $maxTree
  samples                 = $sampledWs.Count
  sample_ms_requested     = $sampleMs
  sample_ms_median        = $sampleMedian
  sampler_cpu_ms          = [math]::Round(($samplerCpu1 - $samplerCpu0), 1)
  stdout_bytes            = [System.Text.Encoding]::UTF8.GetByteCount($stdout)
  stderr_bytes            = [System.Text.Encoding]::UTF8.GetByteCount($stderr)
  started_at              = $startedAt
}

$json = $result | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($specObj.resultFile, $json, (New-Object System.Text.UTF8Encoding($false)))

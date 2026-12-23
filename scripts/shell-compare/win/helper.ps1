# The Windows half of scripts/shell-compare: a line-oriented helper that platform-win.mjs starts
# once and talks to over stdin and stdout, one JSON object per line.
#
# It owns what Node cannot reach: a job object around the app's whole process tree (the caps of a
# profile and the kernel's own accounting of CPU time and peak memory), per-process memory, the
# app's windows, synthesized input and screen captures. Every stop goes through the job, so no
# process outside the tree the helper started is ever touched, and a key or a click is sent only
# while the window in front is the app's.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File helper.ps1
#
# Windows PowerShell 5.1: no parameter is named Db or Profile (both collide with common-parameter
# aliases), and every list is wrapped in @() before .Count is read.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

public static class MrJob {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb; public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct BASIC_LIMIT {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)]
  struct EXTENDED_LIMIT {
    public BASIC_LIMIT Basic; public IO_COUNTERS Io;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct CPU_RATE { public uint ControlFlags; public uint CpuRate; }
  [StructLayout(LayoutKind.Sequential)]
  struct ACCOUNTING {
    public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct MEMORY_COUNTERS_EX2 {
    public uint cb; public uint PageFaultCount;
    public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage,
      QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage, PrivateUsage,
      PrivateWorkingSetSize; public ulong SharedCommitUsage;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, StringBuilder commandLine, IntPtr pa, IntPtr ta, bool inherit,
    uint flags, IntPtr environment, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern void GetSystemTimePreciseAsFileTime(out long fileTime);
  [DllImport("psapi.dll", SetLastError = true)]
  static extern bool GetProcessMemoryInfo(IntPtr process, out MEMORY_COUNTERS_EX2 counters, uint cb);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryProcessCycleTime(IntPtr process, out ulong cycles);

  static IntPtr job = IntPtr.Zero;

  // Unix time in milliseconds, with the system clock's full precision.
  public static double NowMs() { long t; GetSystemTimePreciseAsFileTime(out t); return (t - 116444736000000000L) / 10000.0; }

  static void Fail(string what) { throw new InvalidOperationException(what + ": Win32 error " + Marshal.GetLastWin32Error()); }

  static void Set<T>(int infoClass, T value) where T : struct {
    int size = Marshal.SizeOf(typeof(T)); IntPtr p = Marshal.AllocHGlobal(size);
    try { Marshal.StructureToPtr(value, p, false); if (!SetInformationJobObject(job, infoClass, p, (uint)size)) Fail("SetInformationJobObject " + infoClass); }
    finally { Marshal.FreeHGlobal(p); }
  }
  static T Query<T>(int infoClass) where T : struct {
    int size = Marshal.SizeOf(typeof(T)); IntPtr p = Marshal.AllocHGlobal(size);
    try { if (!QueryInformationJobObject(job, infoClass, p, (uint)size, IntPtr.Zero)) Fail("QueryInformationJobObject " + infoClass); return (T)Marshal.PtrToStructure(p, typeof(T)); }
    finally { Marshal.FreeHGlobal(p); }
  }

  // Start `commandLine` suspended, put it in a new job with the given caps (0 = no cap), and let
  // it run. Every process it starts stays in the job. Returns "pid|startedAtMs|" and `Caps()`.
  //   affinity: a bit per logical processor the tree may run on.
  //   cpuRate: a hard cap in hundredths of a percent of the whole machine's CPU time.
  //   memoryBytes: the most memory the tree may commit, all processes together.
  public static string Start(string commandLine, string cwd, ulong affinity, uint cpuRate, ulong memoryBytes) {
    if (job != IntPtr.Zero) throw new InvalidOperationException("a job is already open");
    job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) Fail("CreateJobObject");
    // 0x2000: the tree ends with the job's last handle, so a helper that dies leaves no app behind.
    var ext = new EXTENDED_LIMIT(); ext.Basic.LimitFlags = 0x2000;
    if (affinity != 0) { ext.Basic.LimitFlags |= 0x10; ext.Basic.Affinity = (UIntPtr)affinity; }
    if (memoryBytes != 0) { ext.Basic.LimitFlags |= 0x200; ext.JobMemoryLimit = (UIntPtr)memoryBytes; }
    Set(9, ext);
    if (cpuRate != 0) { var rate = new CPU_RATE(); rate.ControlFlags = 0x1 | 0x4; rate.CpuRate = cpuRate; Set(15, rate); }
    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    PROCESS_INFORMATION pi;
    double startedAt = NowMs();
    if (!CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false, 0x4, IntPtr.Zero, cwd, ref si, out pi)) Fail("CreateProcess");
    if (!AssignProcessToJobObject(job, pi.hProcess)) Fail("AssignProcessToJobObject");
    ResumeThread(pi.hThread); CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
    return pi.dwProcessId + "|" + startedAt.ToString("F3", System.Globalization.CultureInfo.InvariantCulture) + "|" + Caps();
  }

  // The caps the job holds now, read back from the kernel: "affinity|cpuRate|memoryBytes", each 0
  // where the job has no such cap.
  public static string Caps() {
    var e = Query<EXTENDED_LIMIT>(9); var r = Query<CPU_RATE>(15);
    return ((e.Basic.LimitFlags & 0x10) != 0 ? e.Basic.Affinity.ToUInt64() : 0UL) + "|" +
      ((r.ControlFlags & 0x1) != 0 ? r.CpuRate : 0u) + "|" +
      ((e.Basic.LimitFlags & 0x200) != 0 ? e.JobMemoryLimit.ToUInt64() : 0UL);
  }

  // The ids of the processes in the job now.
  public static int[] Pids() {
    if (job == IntPtr.Zero) return new int[0];
    int size = 8 + 1024 * IntPtr.Size; IntPtr p = Marshal.AllocHGlobal(size);
    try {
      if (!QueryInformationJobObject(job, 3, p, (uint)size, IntPtr.Zero)) Fail("QueryInformationJobObject 3");
      int n = Marshal.ReadInt32(p, 4); var ids = new int[n];
      for (int i = 0; i < n; i++) ids[i] = (int)Marshal.ReadIntPtr(p, 8 + i * IntPtr.Size).ToInt64();
      return ids;
    } finally { Marshal.FreeHGlobal(p); }
  }

  // The kernel's account of the job: "atMs|cpuMs|peakJobMemoryBytes|activeProcesses|totalProcesses".
  // cpuMs is user and kernel time of every process that was ever in the job.
  public static string Account() {
    var a = Query<ACCOUNTING>(1); var e = Query<EXTENDED_LIMIT>(9);
    return NowMs().ToString("F3", System.Globalization.CultureInfo.InvariantCulture) + "|" +
      ((a.TotalUserTime + a.TotalKernelTime) / 10000.0).ToString("F3", System.Globalization.CultureInfo.InvariantCulture) + "|" +
      e.PeakJobMemoryUsed.ToUInt64() + "|" + a.ActiveProcesses + "|" + a.TotalProcesses;
  }

  // One process's memory and the processor cycles its threads have run for:
  // "privateBytes|workingSet|privateWorkingSet|cycles", or "" when it is gone. The cycle count is
  // charged at every context switch, where the job's CPU times are charged a whole clock tick at
  // a time to whichever thread the tick finds running, which misreads work done in short bursts
  // in step with the display.
  public static string Memory(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      MEMORY_COUNTERS_EX2 c; uint cb = (uint)Marshal.SizeOf(typeof(MEMORY_COUNTERS_EX2));
      ulong cycles;
      if (!GetProcessMemoryInfo(h, out c, cb) || !QueryProcessCycleTime(h, out cycles)) return "";
      return c.PrivateUsage.ToUInt64() + "|" + c.WorkingSetSize.ToUInt64() + "|" + c.PrivateWorkingSetSize.ToUInt64() + "|" + cycles;
    } finally { CloseHandle(h); }
  }

  // End every process in the job, and forget it.
  public static void End() {
    if (job == IntPtr.Zero) return;
    TerminateJobObject(job, 1); CloseHandle(job); job = IntPtr.Zero;
  }
}

public static class MrDesk {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);

  static MrDesk() { SetProcessDPIAware(); }

  // Each top-level window of the given processes:
  // "handle|pid|class|title|visible|left,top,width,height|clientLeft,clientTop,clientWidth,clientHeight".
  public static string[] Windows(int[] pids) {
    var wanted = new HashSet<uint>(); foreach (int p in pids) wanted.Add((uint)p);
    var list = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!wanted.Contains(pid)) return true;
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      var t = new StringBuilder(256); GetWindowText(h, t, 256);
      RECT r; GetWindowRect(h, out r); RECT cr; GetClientRect(h, out cr); POINT o = new POINT(); ClientToScreen(h, ref o);
      list.Add(h.ToInt64() + "|" + pid + "|" + c + "|" + t + "|" + IsWindowVisible(h) + "|" +
        r.Left + "," + r.Top + "," + (r.Right - r.Left) + "," + (r.Bottom - r.Top) + "|" +
        o.X + "," + o.Y + "," + (cr.Right - cr.Left) + "," + (cr.Bottom - cr.Top));
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }

  // "cursorX,cursorY|foregroundHandle|foregroundClass": what a person at the desk would change.
  public static string Desk() {
    POINT p; GetCursorPos(out p); IntPtr f = GetForegroundWindow();
    var c = new StringBuilder(256); GetClassName(f, c, 256);
    return p.X + "," + p.Y + "|" + f.ToInt64() + "|" + c;
  }
  public static void MoveCursor(int x, int y) { SetCursorPos(x, y); }

  // The process whose window is in front. Synthesized keys and clicks go to that window whoever
  // owns it, so the helper sends them only while it is one of the app's.
  public static int FrontPid() { uint pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid); return (int)pid; }

  static INPUT Key(ushort vk, bool up) {
    INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = (ushort)MapVirtualKey(vk, 0); i.u.ki.dwFlags = up ? 2u : 0u; return i;
  }
  static uint Send(params INPUT[] inputs) { return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))); }

  // Bring the window forward. A background process may take the foreground only after it has
  // produced input, so an Alt tap goes first unless the window is in front already. Returns
  // whether the window is in front.
  public static bool Focus(IntPtr h) {
    if (GetForegroundWindow() == h) return true;
    ShowWindow(h, 9); Send(Key(0x12, false), Key(0x12, true)); SetForegroundWindow(h);
    System.Threading.Thread.Sleep(300);
    return GetForegroundWindow() == h;
  }

  // Shift down, Tab down, Tab up, Shift up, 60 ms apart, as a person's presses arrive. Returns
  // how many of the four events Windows accepted.
  public static uint ShiftTab() {
    uint n = 0;
    n += Send(Key(0x10, false)); System.Threading.Thread.Sleep(60);
    n += Send(Key(0x09, false)); System.Threading.Thread.Sleep(60);
    n += Send(Key(0x09, true)); System.Threading.Thread.Sleep(60);
    n += Send(Key(0x10, true));
    return n;
  }

  public static uint Click(int x, int y) {
    SetCursorPos(x, y);
    INPUT d = new INPUT(); d.type = 0; d.u.mi.dwFlags = 0x0002;
    INPUT u = new INPUT(); u.type = 0; u.u.mi.dwFlags = 0x0004;
    return Send(d, u);
  }

  public static void Close(IntPtr h) { PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); }

  // What the desktop shows where the window is, saved as a PNG: the whole window scaled to
  // `outWidth` wide, or with `outWidth` 0 the client area alone, pixel for pixel.
  public static void Capture(IntPtr h, string file, int outWidth) {
    RECT r; GetWindowRect(h, out r);
    int left = r.Left, top = r.Top, w = r.Right - r.Left, ht = r.Bottom - r.Top;
    if (outWidth == 0) {
      RECT cr; GetClientRect(h, out cr); POINT o = new POINT(); ClientToScreen(h, ref o);
      left = o.X; top = o.Y; w = cr.Right - cr.Left; ht = cr.Bottom - cr.Top;
    }
    using (Bitmap full = new Bitmap(w, ht, PixelFormat.Format24bppRgb)) {
      using (Graphics g = Graphics.FromImage(full)) g.CopyFromScreen(left, top, 0, 0, new Size(w, ht));
      if (outWidth == 0) { full.Save(file, ImageFormat.Png); return; }
      using (Bitmap small = new Bitmap(full, new Size(outWidth, (int)((long)ht * outWidth / w)))) small.Save(file, ImageFormat.Png);
    }
  }

  // Mean absolute difference per colour channel (0 to 255) between two PNGs, each scaled to 96
  // by 54 pixels.
  public static double Diff(string a, string b) {
    using (Bitmap x = new Bitmap(new Bitmap(a), new Size(96, 54)))
    using (Bitmap y = new Bitmap(new Bitmap(b), new Size(96, 54))) {
      long sum = 0;
      for (int i = 0; i < 96; i++) for (int j = 0; j < 54; j++) {
        Color p = x.GetPixel(i, j), q = y.GetPixel(i, j);
        sum += Math.Abs(p.R - q.R) + Math.Abs(p.G - q.G) + Math.Abs(p.B - q.B);
      }
      return sum / (96.0 * 54 * 3);
    }
  }
}
'@

function Get-JobProcesses {
  $ids = @([MrJob]::Pids())
  if ($ids.Count -eq 0) { return @() }
  $rows = @(Get-CimInstance Win32_Process | Where-Object { $ids -contains [int]$_.ProcessId })
  foreach ($row in $rows) {
    $memory = [MrJob]::Memory([int]$row.ProcessId) -split '\|'
    $role = if ($row.CommandLine -match '--type=([a-z\-]+)') { $Matches[1] } else { 'main' }
    [pscustomobject]@{
      pid = [int]$row.ProcessId; name = "$($row.Name)"; role = $role
      privateBytes = if ($memory.Count -eq 4) { [int64]$memory[0] } else { $null }
      workingSet = if ($memory.Count -eq 4) { [int64]$memory[1] } else { $null }
      privateWorkingSet = if ($memory.Count -eq 4) { [int64]$memory[2] } else { $null }
      # As text: a cycle count passes what a JSON number holds exactly.
      cycles = if ($memory.Count -eq 4) { "$($memory[3])" } else { $null }
    }
  }
}

function Get-Sample {
  $account = [MrJob]::Account() -split '\|'
  $processes = @(Get-JobProcesses)
  [pscustomobject]@{
    atMs = [double]$account[0]; cpuMs = [double]$account[1]; peakJobMemoryBytes = [int64]$account[2]
    activeProcesses = [int]$account[3]; totalProcesses = [int]$account[4]
    # Processes of the job whose memory could not be read: with any, the sums below are short.
    memoryUnread = @($processes | Where-Object { $null -eq $_.privateWorkingSet }).Count
    privateBytes = [int64](($processes | Measure-Object privateBytes -Sum).Sum)
    workingSet = [int64](($processes | Measure-Object workingSet -Sum).Sum)
    privateWorkingSet = [int64](($processes | Measure-Object privateWorkingSet -Sum).Sum)
    processes = $processes
  }
}

# Whether the window in front is one of the app's: the only time a key or a click is sent.
function Test-AppInFront { @([MrJob]::Pids()) -contains [MrDesk]::FrontPid() }

function Get-Windows {
  @([MrDesk]::Windows([MrJob]::Pids()) | ForEach-Object {
      $f = $_ -split '\|'
      [pscustomobject]@{ handle = [int64]$f[0]; pid = [int]$f[1]; class = $f[2]; title = $f[3]; visible = ($f[4] -eq 'True'); rect = $f[5]; client = $f[6] }
    })
}

# Which Steam and graphics libraries each process of the job has loaded.
function Get-Modules {
  @([MrJob]::Pids() | ForEach-Object {
      $id = $_; $names = @()
      try { $names = @((Get-Process -Id $id).Modules | Where-Object { $_.ModuleName -match 'GameOverlayRenderer|steam_api|steamclient|d3d11|d3d12|dxgi|vulkan|libGLES|dcomp' } | ForEach-Object { "$($_.ModuleName)".ToLowerInvariant() }) } catch { }
      [pscustomobject]@{ pid = $id; modules = $names }
    })
}

function Get-Steam {
  $running = [bool](Get-Process steam -ErrorAction SilentlyContinue)
  $active = Get-ItemProperty 'HKCU:\Software\Valve\Steam\ActiveProcess' -ErrorAction SilentlyContinue
  $overlays = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^gameoverlayui' } | ForEach-Object {
      if ($_.CommandLine -match '-pid (\d+)') { [int]$Matches[1] } })
  [pscustomobject]@{ running = $running; signedIn = ($running -and $active -and $active.ActiveUser -ne 0); overlayFor = $overlays }
}

function Get-Machine {
  $cpu = @(Get-CimInstance Win32_Processor)[0]
  $os = Get-CimInstance Win32_OperatingSystem
  [pscustomobject]@{
    cpu = "$($cpu.Name)".Trim(); logicalProcessors = [int]$cpu.NumberOfLogicalProcessors
    # The rate the cycle counter runs at, whatever speed a core is at: cycles over this is time.
    cyclesPerSecond = 1000000 * [int64](Get-ItemProperty 'HKLM:\HARDWARE\DESCRIPTION\System\CentralProcessor\0').'~MHz'
    memoryBytes = [int64](Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory
    os = "$($os.Caption) build $($os.BuildNumber)"
    gpus = @(Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name) (driver $($_.DriverVersion))" })
    displays = @(Get-CimInstance Win32_VideoController | Where-Object { $_.CurrentHorizontalResolution } | ForEach-Object { "$($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)@$($_.CurrentRefreshRate)" })
  }
}

function Invoke-Command1($c) {
  switch ($c.cmd) {
    'machine' { return Get-Machine }
    'steam' { return Get-Steam }
    'desk' { $d = [MrDesk]::Desk() -split '\|'; return [pscustomobject]@{ cursor = $d[0]; foreground = [int64]$d[1]; foregroundClass = $d[2] } }
    'cursor' { [MrDesk]::MoveCursor([int]$c.x, [int]$c.y); return @{} }
    'start' {
      # The app inherits the helper's environment; an empty value removes a variable.
      foreach ($pair in @($c.env.PSObject.Properties)) {
        if ($pair.Name) { [Environment]::SetEnvironmentVariable($pair.Name, $(if ("$($pair.Value)" -eq '') { $null } else { "$($pair.Value)" }), 'Process') }
      }
      $started = [MrJob]::Start("$($c.commandLine)", "$($c.cwd)", [uint64]$c.affinity, [uint32]$c.cpuRate, [uint64]$c.memoryBytes) -split '\|'
      return [pscustomobject]@{ pid = [int]$started[0]; startedAtMs = [double]$started[1]; affinity = "$($started[2])"; cpuRate = [int]$started[3]; memoryBytes = [int64]$started[4] }
    }
    'sample' { return Get-Sample }
    'windows' { return [pscustomobject]@{ windows = @(Get-Windows) } }
    'modules' { return [pscustomobject]@{ processes = @(Get-Modules) } }
    'focus' { return [pscustomobject]@{ inFront = [MrDesk]::Focus([IntPtr][int64]$c.handle) } }
    'shiftTab' { if (-not (Test-AppInFront)) { return [pscustomobject]@{ accepted = 0 } }; return [pscustomobject]@{ accepted = [MrDesk]::ShiftTab() } }
    'click' { if (-not (Test-AppInFront)) { return [pscustomobject]@{ accepted = 0 } }; return [pscustomobject]@{ accepted = [MrDesk]::Click([int]$c.x, [int]$c.y) } }
    'capture' { [MrDesk]::Capture([IntPtr][int64]$c.handle, "$($c.file)", $(if ($c.client) { 0 } else { 960 })); return @{} }
    'diff' { return [pscustomobject]@{ difference = [math]::Round([MrDesk]::Diff("$($c.a)", "$($c.b)"), 2) } }
    'close' { [MrDesk]::Close([IntPtr][int64]$c.handle); return @{} }
    'end' { [MrJob]::End(); return @{} }
    default { throw "no command '$($c.cmd)'" }
  }
}

[Console]::Out.WriteLine('{"ready":true}')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line.Trim() -eq '') { continue }
  $id = $null
  try {
    $command = $line | ConvertFrom-Json
    $id = $command.id
    $answer = Invoke-Command1 $command
    $reply = [ordered]@{ id = $id; ok = $true; value = $answer }
  } catch {
    $reply = [ordered]@{ id = $id; ok = $false; error = "$_" }
  }
  [Console]::Out.WriteLine(($reply | ConvertTo-Json -Depth 8 -Compress))
}
[MrJob]::End()

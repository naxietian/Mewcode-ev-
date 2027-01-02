param(
    [Parameter(Mandatory = $true)][string]$PayloadB64
)

# MewCode Windows sandbox launcher.
# Starts a child process suspended, assigns it to a Job Object that enforces the
# configured process/memory/CPU limits and KILL_ON_JOB_CLOSE, then resumes it.
# Payload format: one "key=value" per line; arguments are base64 encoded UTF-8.
$ErrorActionPreference = 'Stop'

$payloadPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($PayloadB64))
$lines = [System.IO.File]::ReadAllLines($payloadPath, [System.Text.Encoding]::UTF8)

$argv = New-Object System.Collections.Generic.List[string]
$maxProcesses = 0
$memoryLimitMb = 0
$cpuLimitMs = 0
$parentPid = 0
$cwd = $null
foreach ($line in $lines) {
    if ($line.StartsWith('arg=')) {
        $argv.Add([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($line.Substring(4))))
    } elseif ($line.StartsWith('maxProcesses=')) {
        $maxProcesses = [int]$line.Substring(13)
    } elseif ($line.StartsWith('memoryLimitMb=')) {
        $memoryLimitMb = [int]$line.Substring(14)
    } elseif ($line.StartsWith('cpuLimitMs=')) {
        $cpuLimitMs = [int]$line.Substring(11)
    } elseif ($line.StartsWith('parentPid=')) {
        $parentPid = [int]$line.Substring(10)
    } elseif ($line.StartsWith('cwd=')) {
        $cwd = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($line.Substring(4)))
    }
}
if ($argv.Count -lt 1) {
    [Console]::Error.WriteLine('mewcode-sandbox: payload contains no arguments')
    exit 125
}
try { [System.IO.File]::Delete($payloadPath) } catch { }

$source = @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class MewCodeWindowsSandbox
{
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    private const int JobObjectExtendedLimitInformation = 9;

    private const uint JOB_OBJECT_LIMIT_JOB_TIME = 0x00000004;
    private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
    private const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
    private const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x00000400;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    private const uint GENERIC_READ = 0x80000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private const uint INFINITE = 0xFFFFFFFF;
    private const uint SYNCHRONIZE = 0x00100000;

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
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
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int infoClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpInfo,
        uint cbInfo);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreatePipe(
        out IntPtr hReadPipe,
        out IntPtr hWritePipe,
        ref SECURITY_ATTRIBUTES lpPipeAttributes,
        uint nSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        ref SECURITY_ATTRIBUTES lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, int dwProcessId);

    private static string Win32Error()
    {
        int code = Marshal.GetLastWin32Error();
        return new Win32Exception(code).Message + " (win32=" + code + ")";
    }

    private static string QuoteArg(string arg)
    {
        if (arg == null) arg = "";
        if (arg.Length == 0) return "\"\"";
        bool needsQuotes = false;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '\"') { needsQuotes = true; break; }
        }
        if (!needsQuotes) return arg;
        StringBuilder sb = new StringBuilder();
        sb.Append('\"');
        int backslashes = 0;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '\"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('\"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; }
                sb.Append(c);
            }
        }
        if (backslashes > 0) sb.Append('\\', backslashes * 2);
        sb.Append('\"');
        return sb.ToString();
    }

    private static Thread StartPump(IntPtr handle, Stream target)
    {
        SafeFileHandle safe = new SafeFileHandle(handle, true);
        FileStream stream = new FileStream(safe, FileAccess.Read, 4096, false);
        Thread thread = new Thread(delegate()
        {
            try
            {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
                {
                    target.Write(buffer, 0, read);
                    target.Flush();
                }
            }
            catch
            {
            }
            finally
            {
                try { stream.Dispose(); } catch { }
            }
        });
        thread.IsBackground = true;
        thread.Start();
        return thread;
    }

    public static int Run(string[] argv, string cwd, int maxProcesses, long memoryLimitMb, long cpuLimitMs, int parentPid)
    {
        IntPtr hJob = IntPtr.Zero;
        IntPtr hOutRead = IntPtr.Zero, hOutWrite = IntPtr.Zero;
        IntPtr hErrRead = IntPtr.Zero, hErrWrite = IntPtr.Zero;
        IntPtr hNul = IntPtr.Zero;
        IntPtr hParent = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        try
        {
            StringBuilder commandLine = new StringBuilder();
            for (int i = 0; i < argv.Length; i++)
            {
                if (i > 0) commandLine.Append(' ');
                commandLine.Append(QuoteArg(argv[i]));
            }

            hJob = CreateJobObjectW(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero)
            {
                Console.Error.WriteLine("mewcode-sandbox: CreateJobObject failed: " + Win32Error());
                return 125;
            }

            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            uint flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
            if (maxProcesses > 0)
            {
                limits.BasicLimitInformation.ActiveProcessLimit = (uint)maxProcesses;
                flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            }
            if (memoryLimitMb > 0)
            {
                limits.JobMemoryLimit = new UIntPtr((ulong)memoryLimitMb * 1024UL * 1024UL);
                flags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            }
            if (cpuLimitMs > 0)
            {
                limits.BasicLimitInformation.PerJobUserTimeLimit = cpuLimitMs * 10000L;
                flags |= JOB_OBJECT_LIMIT_JOB_TIME;
            }
            limits.BasicLimitInformation.LimitFlags = flags;
            int limitSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref limits, (uint)limitSize))
            {
                Console.Error.WriteLine("mewcode-sandbox: SetInformationJobObject failed: " + Win32Error());
                return 125;
            }

            SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
            sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
            sa.bInheritHandle = true;

            if (!CreatePipe(out hOutRead, out hOutWrite, ref sa, 0) ||
                !CreatePipe(out hErrRead, out hErrWrite, ref sa, 0))
            {
                Console.Error.WriteLine("mewcode-sandbox: CreatePipe failed: " + Win32Error());
                return 125;
            }
            if (!SetHandleInformation(hOutRead, HANDLE_FLAG_INHERIT, 0) ||
                !SetHandleInformation(hErrRead, HANDLE_FLAG_INHERIT, 0))
            {
                Console.Error.WriteLine("mewcode-sandbox: SetHandleInformation failed: " + Win32Error());
                return 125;
            }
            hNul = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);
            if (hNul == IntPtr.Zero || hNul == new IntPtr(-1))
            {
                Console.Error.WriteLine("mewcode-sandbox: CreateFile(NUL) failed: " + Win32Error());
                return 125;
            }

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = unchecked((int)STARTF_USESTDHANDLES);
            si.hStdInput = hNul;
            si.hStdOutput = hOutWrite;
            si.hStdError = hErrWrite;

            bool created = CreateProcessW(
                null,
                commandLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                CREATE_SUSPENDED,
                IntPtr.Zero,
                String.IsNullOrEmpty(cwd) ? null : cwd,
                ref si,
                out pi);
            if (!created)
            {
                Console.Error.WriteLine("mewcode-sandbox: CreateProcess failed: " + Win32Error());
                return 125;
            }

            if (!AssignProcessToJobObject(hJob, pi.hProcess))
            {
                Console.Error.WriteLine("mewcode-sandbox: AssignProcessToJobObject failed: " + Win32Error());
                TerminateJobObject(hJob, 125);
                return 125;
            }
            if (ResumeThread(pi.hThread) == 0xFFFFFFFF)
            {
                Console.Error.WriteLine("mewcode-sandbox: ResumeThread failed: " + Win32Error());
                TerminateJobObject(hJob, 125);
                return 125;
            }
            CloseHandle(pi.hThread);
            pi.hThread = IntPtr.Zero;

            CloseHandle(hOutWrite); hOutWrite = IntPtr.Zero;
            CloseHandle(hErrWrite); hErrWrite = IntPtr.Zero;
            CloseHandle(hNul); hNul = IntPtr.Zero;

            Stream outTarget = Console.OpenStandardOutput();
            Stream errTarget = Console.OpenStandardError();
            Thread outPump = StartPump(hOutRead, outTarget);
            hOutRead = IntPtr.Zero;
            Thread errPump = StartPump(hErrRead, errTarget);
            hErrRead = IntPtr.Zero;

            if (parentPid > 0)
            {
                hParent = OpenProcess(SYNCHRONIZE, false, parentPid);
                if (hParent != IntPtr.Zero)
                {
                    Thread watchdog = new Thread(delegate()
                    {
                        try { WaitForSingleObject(hParent, INFINITE); } catch { }
                        try { TerminateJobObject(hJob, 1); } catch { }
                    });
                    watchdog.IsBackground = true;
                    watchdog.Start();
                }
            }

            uint wait = WaitForSingleObject(pi.hProcess, INFINITE);
            if (wait != 0)
            {
                Console.Error.WriteLine("mewcode-sandbox: WaitForSingleObject failed: " + Win32Error());
            }
            uint exitCode = 1;
            GetExitCodeProcess(pi.hProcess, out exitCode);

            // Give the shell a short drain window, then terminate leftover background
            // processes in the job; otherwise they keep the pipe write ends open.
            outPump.Join(1000);
            errPump.Join(1000);
            if (hJob != IntPtr.Zero)
            {
                TerminateJobObject(hJob, 1);
            }
            outPump.Join(2000);
            errPump.Join(2000);

            if (exitCode == 0xC0000044 && cpuLimitMs > 0)
            {
                Console.Error.WriteLine("mewcode-sandbox: CPU time limit (" + cpuLimitMs + " ms) exceeded; process terminated");
            }
            return unchecked((int)exitCode);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("mewcode-sandbox: unexpected error: " + ex);
            return 125;
        }
        finally
        {
            if (hJob != IntPtr.Zero)
            {
                try { TerminateJobObject(hJob, 125); } catch { }
                // Keep hJob open until helper exit to avoid a CloseHandle/reuse race with
                // the watchdog thread; on exit the kernel closes it and KILL_ON_JOB_CLOSE fires.
            }
            if (hOutWrite != IntPtr.Zero) try { CloseHandle(hOutWrite); } catch { }
            if (hErrWrite != IntPtr.Zero) try { CloseHandle(hErrWrite); } catch { }
            if (hOutRead != IntPtr.Zero) try { CloseHandle(hOutRead); } catch { }
            if (hErrRead != IntPtr.Zero) try { CloseHandle(hErrRead); } catch { }
            if (hNul != IntPtr.Zero) try { CloseHandle(hNul); } catch { }
            if (hParent != IntPtr.Zero) try { CloseHandle(hParent); } catch { }
            if (pi.hThread != IntPtr.Zero) try { CloseHandle(pi.hThread); } catch { }
            if (pi.hProcess != IntPtr.Zero) try { CloseHandle(pi.hProcess); } catch { }
        }
    }
}
'@

Add-Type -TypeDefinition $source -Language CSharp

$argArray = $argv.ToArray()
$exitCode = [MewCodeWindowsSandbox]::Run($argArray, $cwd, $maxProcesses, [long]$memoryLimitMb, [long]$cpuLimitMs, $parentPid)
exit $exitCode

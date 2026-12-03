using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

[assembly: AssemblyTitle("Steam Community Reply Assistant")]
[assembly: AssemblyDescription("Steam Community Reply Assistant")]
[assembly: AssemblyConfiguration("")]
[assembly: AssemblyCompany("SteamAIReplyBot")]
[assembly: AssemblyProduct("Steam AI Reply Bot")]
[assembly: AssemblyCopyright("Copyright © 2026 SteamAIReplyBot")]
[assembly: AssemblyTrademark("")]
[assembly: AssemblyCulture("")]
[assembly: ComVisible(false)]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]

namespace SteamAIReplyBotLauncher
{
    class Program
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AttachConsole(int dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AllocConsole();

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CloseHandle(IntPtr hObject);

        const int ATTACH_PARENT_PROCESS = -1;
        const int JobObjectExtendedLimitInformation = 9;
        const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
        const long MAX_LAUNCHER_LOG_BYTES = 2 * 1024 * 1024;

        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_BASIC_LIMIT_INFORMATION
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
        struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        static IntPtr AttachChildToKillOnCloseJob(Process proc)
        {
            try
            {
                IntPtr job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return IntPtr.Zero;

                JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                uint length = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));

                if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, length))
                {
                    CloseHandle(job);
                    return IntPtr.Zero;
                }

                if (!AssignProcessToJobObject(job, proc.Handle))
                {
                    CloseHandle(job);
                    return IntPtr.Zero;
                }
                return job;
            }
            catch
            {
                return IntPtr.Zero;
            }
        }

        static void RotateLogIfTooLarge(string filePath)
        {
            try
            {
                if (File.Exists(filePath))
                {
                    FileInfo fi = new FileInfo(filePath);
                    if (fi.Length > MAX_LAUNCHER_LOG_BYTES)
                    {
                        string bak = filePath + ".1";
                        if (File.Exists(bak)) File.Delete(bak);
                        File.Move(filePath, bak);
                    }
                }
            }
            catch { }
        }

        static void WriteStartupLog(string logsDir, string evt, string details)
        {
            try
            {
                if (!Directory.Exists(logsDir)) Directory.CreateDirectory(logsDir);
                string logFile = Path.Combine(logsDir, "startup.log");
                RotateLogIfTooLarge(logFile);
                string line = string.Format("[{0:yyyy-MM-ddTHH:mm:ss.fffZ}] [{1}] {2}{3}", DateTime.UtcNow, evt, details, Environment.NewLine);
                File.AppendAllText(logFile, line, Encoding.UTF8);
            }
            catch { }
        }

        static bool EnsureInteractiveConsole()
        {
            try
            {
                if (AttachConsole(ATTACH_PARENT_PROCESS))
                {
                    Console.OutputEncoding = Encoding.UTF8;
                    return true;
                }
                if (AllocConsole())
                {
                    Console.OutputEncoding = Encoding.UTF8;
                    return true;
                }
            }
            catch { }
            return false;
        }

        // Proper Windows CommandLineToArgvW argument escaping
        static string EscapeWindowsArg(string arg)
        {
            if (arg == null) return "\"\"";
            if (arg.Length == 0) return "\"\"";
            bool needsQuotes = false;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\v')
                {
                    needsQuotes = true;
                    break;
                }
            }
            if (!needsQuotes) return arg;

            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0)
            {
                sb.Append('\\', backslashes * 2);
            }
            sb.Append('"');
            return sb.ToString();
        }

        static string ResolveNodeExecutable(string baseDir)
        {
            string binNode = Path.Combine(baseDir, "bin", "node.exe");
            if (File.Exists(binNode)) return binNode;

            string localNode = Path.Combine(baseDir, "node.exe");
            if (File.Exists(localNode)) return localNode;

            string programFilesNode = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            if (File.Exists(programFilesNode)) return programFilesNode;

            return "node";
        }

        static bool IsExplicitInteractiveFlag(string arg)
        {
            return arg.Equals("--login", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--status", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--stats", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--diagnose-send", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--diagnose-network", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--help", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("-h", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--autostart-status", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--autostart-enable", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--autostart-disable", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--install-service", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--uninstall-service", StringComparison.OrdinalIgnoreCase);
        }

        static int Main(string[] args)
        {
            bool hasExplicitBackground = false;
            bool hasHeadless = false;
            bool hasInteractiveFlag = false;

            foreach (string arg in args)
            {
                if (arg.Equals("--background", StringComparison.OrdinalIgnoreCase) ||
                    arg.Equals("-background", StringComparison.OrdinalIgnoreCase))
                {
                    hasExplicitBackground = true;
                }
                else if (arg.Equals("--headless", StringComparison.OrdinalIgnoreCase))
                {
                    hasHeadless = true;
                }
                else if (IsExplicitInteractiveFlag(arg))
                {
                    hasInteractiveFlag = true;
                }
            }

            // WinExe: background mode runs natively windowless.
            // Both `SteamAIReplyBot.exe` (no args) and `--background --headless` (Task Scheduler / VBS) stay strictly windowless!
            bool isBackground = (args.Length == 0) || (hasExplicitBackground && !hasInteractiveFlag) || (hasHeadless && !hasInteractiveFlag);
            bool hasConsole = !isBackground && EnsureInteractiveConsole();

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string nodePath = ResolveNodeExecutable(baseDir);

            string bootstrapPath = Path.Combine(baseDir, "bootstrap.js");
            string scriptPath = bootstrapPath;
            if (!File.Exists(bootstrapPath))
            {
                string distIndex = Path.Combine(baseDir, "dist", "index.js");
                scriptPath = File.Exists(distIndex) ? distIndex : Path.Combine(baseDir, "index.js");
            }

            StringBuilder argBuilder = new StringBuilder();
            argBuilder.Append("--preserve-symlinks --preserve-symlinks-main ");
            argBuilder.Append(EscapeWindowsArg(scriptPath));

            foreach (string arg in args)
            {
                argBuilder.Append(' ');
                argBuilder.Append(EscapeWindowsArg(arg));
            }

            string envDataDir = Environment.GetEnvironmentVariable("STEAM_AI_REPLYBOT_DATA_DIR");
            if (string.IsNullOrEmpty(envDataDir))
            {
                envDataDir = Environment.GetEnvironmentVariable("STEAM_BOT_DATA_DIR");
            }

            string dataDir = string.IsNullOrEmpty(envDataDir) ? Path.Combine(baseDir, "data") : envDataDir;
            string playwrightTempDir = Path.Combine(dataDir, "playwright-temp");
            string cookiesDir = Path.Combine(dataDir, "cookies");
            string logsDir = Path.Combine(dataDir, "logs");
            string configDir = Path.Combine(dataDir, "config");

            try
            {
                if (!Directory.Exists(dataDir)) Directory.CreateDirectory(dataDir);
                if (!Directory.Exists(playwrightTempDir)) Directory.CreateDirectory(playwrightTempDir);
                if (!Directory.Exists(cookiesDir)) Directory.CreateDirectory(cookiesDir);
                if (!Directory.Exists(logsDir)) Directory.CreateDirectory(logsDir);
                if (!Directory.Exists(configDir)) Directory.CreateDirectory(configDir);

                string testFile = Path.Combine(dataDir, ".write_test_" + Process.GetCurrentProcess().Id);
                File.WriteAllText(testFile, "ok", Encoding.UTF8);
                File.Delete(testFile);
            }
            catch (Exception ex)
            {
                if (hasConsole)
                {
                    Console.ForegroundColor = ConsoleColor.Red;
                    Console.WriteLine("[FATAL] Data directory is not writable: " + dataDir);
                    Console.WriteLine("Error: " + ex.Message);
                    Console.ResetColor();
                }
                WriteStartupLog(logsDir, "BOOT_DATA_DIR_NOT_WRITABLE", ex.Message);
                if (hasConsole && !hasExplicitBackground && !hasHeadless && Environment.UserInteractive && !Console.IsInputRedirected)
                {
                    Console.WriteLine("[SteamAIReplyBot] 按任意键关闭窗口...");
                    try { Console.ReadKey(); } catch { }
                }
                return 1;
            }

            if (hasConsole)
            {
                Console.WriteLine("======================================================");
                Console.WriteLine("           Steam AI Reply Bot V2.0 - 启动向导");
                Console.WriteLine("======================================================");
                Console.WriteLine("[Launcher] 运行程序根目录: " + baseDir);
                Console.WriteLine("[Launcher] Node.js 运行时: " + nodePath);
                Console.WriteLine("[Launcher] 运行数据目录:   " + dataDir);
                Console.WriteLine("[Launcher] 启动参数:       " + (args.Length > 0 ? string.Join(" ", args) : "(无参数)"));
                Console.WriteLine("======================================================\n");
            }

            string debugLogFile = Path.Combine(logsDir, "launcher-debug.log");
            try
            {
                RotateLogIfTooLarge(debugLogFile);
                string currentExe = "SteamAIReplyBot.exe";
                try { currentExe = Process.GetCurrentProcess().MainModule.FileName; } catch { }

                StringBuilder sb = new StringBuilder();
                sb.AppendLine("======================================================");
                sb.AppendLine(string.Format("[{0:yyyy-MM-ddTHH:mm:ss.fffZ}] SteamAIReplyBot Launcher Debug Session", DateTime.UtcNow));
                sb.AppendLine("Current EXE:         " + currentExe);
                sb.AppendLine("BaseDir:             " + baseDir);
                sb.AppendLine("Node.exe Path:       " + nodePath);
                sb.AppendLine("Bootstrap Path:      " + scriptPath);
                sb.AppendLine("DataDir:             " + dataDir);
                sb.AppendLine("IsBackground:        " + isBackground);
                File.AppendAllText(debugLogFile, sb.ToString(), Encoding.UTF8);
            }
            catch { }

            WriteStartupLog(logsDir, "BOOT_LAUNCHER_START", string.Format("baseDir={0} dataDir={1} isBackground={2}", baseDir, dataDir, isBackground));

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = nodePath;
            psi.Arguments = argBuilder.ToString().Trim();
            psi.WorkingDirectory = baseDir;
            psi.UseShellExecute = false;

            if (isBackground)
            {
                psi.CreateNoWindow = true;
            }

            psi.EnvironmentVariables["NODE_PATH"] = Path.Combine(baseDir, "node_modules");
            psi.EnvironmentVariables["STEAM_BOT_APP_ROOT"] = baseDir;
            psi.EnvironmentVariables["STEAM_AI_REPLYBOT_DATA_DIR"] = dataDir;
            psi.EnvironmentVariables["STEAM_BOT_DATA_DIR"] = dataDir;
            psi.EnvironmentVariables["TEMP"] = playwrightTempDir;
            psi.EnvironmentVariables["TMP"] = playwrightTempDir;
            psi.EnvironmentVariables["TMPDIR"] = playwrightTempDir;
            psi.EnvironmentVariables["PLAYWRIGHT_ARTIFACTS_PATH"] = playwrightTempDir;
            psi.EnvironmentVariables["PWTEST_SOCKETS_DIR"] = playwrightTempDir;

            IntPtr jobHandle = IntPtr.Zero;
            try
            {
                using (Process proc = Process.Start(psi))
                {
                    if (proc == null)
                    {
                        WriteStartupLog(logsDir, "BOOT_LAUNCHER_NULL_PROCESS", "Process.Start returned null");
                        return 1;
                    }

                    jobHandle = AttachChildToKillOnCloseJob(proc);
                    proc.WaitForExit();
                    int exitCode = proc.ExitCode;

                    WriteStartupLog(logsDir, "BOOT_LAUNCHER_EXIT", string.Format("exitCode={0}", exitCode));
                    if (hasConsole)
                    {
                        Console.WriteLine(string.Format("\n[Launcher] 子进程已退出 (退出码: {0})", exitCode));
                        if (exitCode != 0)
                        {
                            Console.ForegroundColor = ConsoleColor.Red;
                            Console.WriteLine(string.Format("[SteamAIReplyBot] 进程异常退出 (退出码: {0})。详细信息请检查: data/logs/launcher-debug.log", exitCode));
                            Console.ResetColor();
                        }
                        if (!hasExplicitBackground && !hasHeadless && Environment.UserInteractive && !Console.IsInputRedirected)
                        {
                            Console.WriteLine("[SteamAIReplyBot] 按任意键关闭窗口...");
                            try { Console.ReadKey(); } catch { }
                        }
                    }
                    return exitCode;
                }
            }
            catch (Exception ex)
            {
                WriteStartupLog(logsDir, "BOOT_LAUNCHER_EXCEPTION", ex.ToString());
                if (hasConsole)
                {
                    Console.ForegroundColor = ConsoleColor.Red;
                    Console.WriteLine("[Fatal Error] Failed to launch SteamAIReplyBot: " + ex.Message);
                    Console.ResetColor();
                    if (!hasExplicitBackground && !hasHeadless && Environment.UserInteractive && !Console.IsInputRedirected)
                    {
                        Console.WriteLine("[SteamAIReplyBot] 按任意键关闭窗口...");
                        try { Console.ReadKey(); } catch { }
                    }
                }
                return 1;
            }
            finally
            {
                if (jobHandle != IntPtr.Zero)
                {
                    CloseHandle(jobHandle);
                }
            }
        }
    }
}

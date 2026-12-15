// Windows-only ConPTY interactive terminal broker (Phase E9).
// Supports strict-isolated / workspace-write (AppContainer + Job Object + ConPTY)
// and host-unconfined (Job Object + ConPTY). Zero runtime npm dependencies.
using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using Microsoft.Win32.SafeHandles;

partial class Launcher {
  [StructLayout(LayoutKind.Sequential)] struct COORD { public short X; public short Y; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern int CreatePseudoConsole(COORD size, IntPtr hInput, IntPtr hOutput, uint dwFlags, out IntPtr phPC);
  [DllImport("kernel32.dll", SetLastError = true)] static extern int ResizePseudoConsole(IntPtr hPC, COORD size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern void ClosePseudoConsole(IntPtr hPC);

  const int PTY_MIN_COLS = 20;
  const int PTY_MAX_COLS = 300;
  const int PTY_MIN_ROWS = 5;
  const int PTY_MAX_ROWS = 120;
  const int PTY_MAX_FRAME_CHARS = 65536;
  const int PTY_MAX_INPUT_BYTES = 32768;
  static readonly byte[] PtyMagic = Encoding.ASCII.GetBytes("E9PT0001");
  static readonly object PtyEmitLock = new object();

  static void PtyEmit(object value) {
    lock (PtyEmitLock) {
      Console.WriteLine(Json.Serialize(value));
      Console.Out.Flush();
    }
  }

  static void WritePtyProbeFrame(object payload) {
    Stream output = Console.OpenStandardOutput();
    byte[] meta = Encoding.UTF8.GetBytes(Json.Serialize(payload));
    output.Write(PtyMagic, 0, PtyMagic.Length);
    output.Write(BitConverter.GetBytes(meta.Length), 0, 4);
    output.Write(BitConverter.GetBytes(0), 0, 4);
    output.Write(meta, 0, meta.Length);
    output.Flush();
  }

  static bool ProbeConPtyApi(out string detail) {
    detail = "";
    IntPtr inRead = IntPtr.Zero, inWrite = IntPtr.Zero, outRead = IntPtr.Zero, outWrite = IntPtr.Zero, hPC = IntPtr.Zero;
    try {
      SA sa = new SA(); sa.size = Marshal.SizeOf(typeof(SA)); sa.inherit = false;
      Check(CreatePipe(out inRead, out inWrite, ref sa, 0), "probe pty in pipe");
      Check(CreatePipe(out outRead, out outWrite, ref sa, 0), "probe pty out pipe");
      COORD size = new COORD { X = 80, Y = 24 };
      int hr = CreatePseudoConsole(size, inRead, outWrite, 0, out hPC);
      if (hr != 0 || hPC == IntPtr.Zero) { detail = "CreatePseudoConsole HRESULT=0x" + hr.ToString("X8"); return false; }
      return true;
    } catch (Exception e) {
      detail = e.Message;
      return false;
    } finally {
      if (hPC != IntPtr.Zero) ClosePseudoConsole(hPC);
      foreach (IntPtr h in new IntPtr[] { inRead, inWrite, outRead, outWrite }) if (h != IntPtr.Zero && h != new IntPtr(-1)) CloseHandle(h);
    }
  }

  static int ClampInt(IDictionary<string, object> data, string key, int fallback, int min, int max) {
    object raw;
    if (!data.TryGetValue(key, out raw) || raw == null) return fallback;
    int parsed;
    if (!Int32.TryParse(Convert.ToString(raw, System.Globalization.CultureInfo.InvariantCulture), out parsed)) return fallback;
    if (parsed < min) return min;
    if (parsed > max) return max;
    return parsed;
  }

  static IntPtr PtyEnvironmentBlock(IDictionary<string, object> request, string temp, bool isolated) {
    if (isolated) return EnvironmentBlock(request, temp);
    string system = System.Environment.GetFolderPath(System.Environment.SpecialFolder.System);
    string windows = Directory.GetParent(system).FullName;
    var env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    object raw;
    if (request.TryGetValue("env", out raw) && raw != null) {
      var custom = raw as IDictionary<string, object>;
      if (custom == null) throw new Exception("Invalid environment map");
      foreach (var entry in custom) {
        string k = entry.Key;
        if (!System.Text.RegularExpressions.Regex.IsMatch(k, "^[A-Za-z_][A-Za-z0-9_()]{0,127}$")) continue;
        if (System.Text.RegularExpressions.Regex.IsMatch(k, "(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)|^(NODE_OPTIONS|NODE_PATH|PYTHONPATH|LD_PRELOAD|LD_LIBRARY_PATH|BASH_ENV|ENV)$", System.Text.RegularExpressions.RegexOptions.IgnoreCase)) continue;
        string v = Convert.ToString(entry.Value);
        if (v == null || v.IndexOf('\0') >= 0 || v.Length > 16384) continue;
        env[k] = v;
      }
    }
    if (!env.ContainsKey("SystemRoot")) env["SystemRoot"] = windows;
    if (!env.ContainsKey("WINDIR")) env["WINDIR"] = windows;
    if (!env.ContainsKey("SystemDrive")) env["SystemDrive"] = Path.GetPathRoot(windows).TrimEnd('\\');
    if (!env.ContainsKey("ComSpec")) env["ComSpec"] = Path.Combine(system, "cmd.exe");
    if (!env.ContainsKey("PATH")) env["PATH"] = system;
    if (!env.ContainsKey("PATHEXT")) env["PATHEXT"] = ".COM;.EXE;.BAT;.CMD";
    if (!env.ContainsKey("TERM")) env["TERM"] = "xterm-256color";
    var entries = new List<string>();
    foreach (var e in env) entries.Add(e.Key + "=" + e.Value);
    return Marshal.StringToHGlobalUni(String.Join("\0", entries.ToArray()) + "\0\0");
  }

  static void BuildPtyShellCommand(string shell, bool isolated, string root, string cwd, string temp, out string app, out StringBuilder cmdLine) {
    string system = System.Environment.GetFolderPath(System.Environment.SpecialFolder.System);
    if (shell == "cmd") {
      app = Path.Combine(system, "cmd.exe");
      cmdLine = new StringBuilder("\"" + app + "\" /Q /K chcp 65001 >nul");
      return;
    }
    app = Path.Combine(system, "WindowsPowerShell\\v1.0\\powershell.exe");
    string initScript = "[Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false);[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false);$OutputEncoding=[Console]::OutputEncoding;";
    if (isolated) {
      string relative = cwd.Substring(root.Length).TrimStart('\\');
      initScript += "$env:TEMP=" + Q(temp) + ";$env:TMP=" + Q(temp) + ";$env:USERPROFILE=" + Q(temp) + ";$env:APPDATA=" + Q(temp) + ";$env:LOCALAPPDATA=" + Q(temp) + ";"
        + "$null=New-PSDrive -Name CodexWorkspace -PSProvider FileSystem -Root " + Q(root) + " -Scope Global;"
        + "Set-Location -LiteralPath " + Q("CodexWorkspace:\\" + relative) + ";"
        + "[System.IO.Directory]::SetCurrentDirectory(" + Q(cwd) + ");";
    }
    cmdLine = new StringBuilder("\"" + app + "\" -NoLogo -NoProfile -ExecutionPolicy Bypass -NoExit -Command \"" + initScript.Replace("\"", "\\\"") + "\"");
  }

  static int PtyBroker(bool probe) {
    if (probe) {
      string detail;
      bool ok = ProbeConPtyApi(out detail);
      WritePtyProbeFrame(new {
        version = 1,
        mode = "pty",
        probe = true,
        ok = ok,
        backend = "windows-conpty-job",
        supportsIsolation = true,
        shells = new string[] { "powershell", "cmd" },
        minCols = PTY_MIN_COLS,
        maxCols = PTY_MAX_COLS,
        minRows = PTY_MIN_ROWS,
        maxRows = PTY_MAX_ROWS,
        cleanupComplete = true,
        error = detail
      });
      return ok ? 0 : 1;
    }

    Console.InputEncoding = new UTF8Encoding(false);
    Console.OutputEncoding = new UTF8Encoding(false);

    IntPtr sid = IntPtr.Zero, pin = IntPtr.Zero, cwdPin = IntPtr.Zero, job = IntPtr.Zero, list = IntPtr.Zero, lpac = IntPtr.Zero, cap = IntPtr.Zero, env = IntPtr.Zero;
    IntPtr ptyInRead = IntPtr.Zero, ptyInWrite = IntPtr.Zero, ptyOutRead = IntPtr.Zero, ptyOutWrite = IntPtr.Zero, hPC = IntPtr.Zero;
    PI pi = new PI();
    var touched = new List<Grant>();
    FileStream journal = null;
    FileStream ptyInputStream = null;
    string journalPath = "", profile = "", root = "", temp = "", error = "", errorCode = "PTY_NATIVE_PROTOCOL_ERROR";
    bool created = false, isolated = false, cleanup = true, aborted = false, started = false;
    uint exitCode = 125;
    SecurityIdentifier identity = null;
    ManualResetEventSlim flowGate = new ManualResetEventSlim(true);
    ManualResetEventSlim stopEvent = new ManualResetEventSlim(false);
    object writeLock = new object();
    Thread outputThread = null;
    Thread controlThread = null;
    long outputSeq = 0;

    try {
      string initLine = Console.ReadLine();
      if (initLine == null || initLine.Length > PTY_MAX_FRAME_CHARS) throw new Exception("Missing or oversized PTY init frame");
      var request = Json.Deserialize<Dictionary<string, object>>(initLine);
      if (Text(request, "type") != "init") throw new Exception("First PTY frame must be init");

      string executionMode = Text(request, "executionMode");
      if (executionMode != "strict-isolated" && executionMode != "workspace-write" && executionMode != "host-unconfined") {
        errorCode = "PTY_INVALID_PARAMS";
        throw new Exception("Unsupported PTY executionMode");
      }
      isolated = executionMode != "host-unconfined";

      string shell = Text(request, "shell");
      if (shell == "") shell = "powershell";
      if (shell != "powershell" && shell != "cmd") {
        errorCode = "PTY_INVALID_PARAMS";
        throw new Exception("Unsupported PTY shell");
      }

      int cols = ClampInt(request, "cols", 100, PTY_MIN_COLS, PTY_MAX_COLS);
      int rows = ClampInt(request, "rows", 28, PTY_MIN_ROWS, PTY_MAX_ROWS);

      root = Path.GetFullPath(Text(request, "root")).TrimEnd('\\');
      string cwd = Path.GetFullPath(Text(request, "cwd")).TrimEnd('\\');
      if (!Inside(root, cwd)) {
        errorCode = "PTY_INVALID_PARAMS";
        throw new Exception("PTY working directory must stay inside project root");
      }

      if (isolated) {
        temp = Path.GetFullPath(Text(request, "temp"));
        string cache = Path.GetFullPath(Text(request, "cache"));
        if (!Inside(cache, temp) || String.Equals(cache, temp, StringComparison.OrdinalIgnoreCase)) {
          errorCode = "PTY_INVALID_PARAMS";
          throw new Exception("Invalid isolated PTY temp boundary");
        }
        Directory.CreateDirectory(cache);
        Recover(cache);
        pin = Open(root, true, true);
        if (!String.Equals(root, Physical(pin), StringComparison.OrdinalIgnoreCase) || (Information(pin).attrs & 0x400) != 0) throw new Exception("Non-canonical workspace root");
        cwdPin = Open(cwd, true, true);
        if (!String.Equals(cwd, Physical(cwdPin), StringComparison.OrdinalIgnoreCase) || (Information(cwdPin).attrs & 0x400) != 0) throw new Exception("Non-canonical working directory");
        if (ObjectIdentity(pin) != Text(request, "rootObject") || ObjectIdentity(cwdPin) != Text(request, "cwdObject")) throw new Exception("Workspace object identity changed after confirmation");

        profile = "CodexE9Pty." + Guid.NewGuid().ToString("N");
        int hrSid = DeriveAppContainerSidFromAppContainerName(profile, out sid);
        if (hrSid < 0) throw new Exception("DeriveAppContainerSid HRESULT=0x" + hrSid.ToString("X8"));
        identity = new SecurityIdentifier(SidText(sid));
        journalPath = Path.Combine(cache, profile + ".json");
        journal = new FileStream(journalPath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read);
        byte[] record = Encoding.UTF8.GetBytes(Json.Serialize(new { profile = profile, sid = identity.Value, root = root, temp = temp }));
        journal.Write(record, 0, record.Length);
        journal.Flush(true);

        IntPtr actualSid = IntPtr.Zero;
        try {
          int hrProf = CreateAppContainerProfile(profile, profile, "Single-use Codex isolated PTY", IntPtr.Zero, 0, out actualSid);
          if (hrProf < 0) throw new Exception("CreateAppContainerProfile HRESULT=0x" + hrProf.ToString("X8"));
          created = true;
          if (SidText(actualSid) != identity.Value) throw new Exception("Created AppContainer identity mismatch");
        } finally {
          if (actualSid != IntPtr.Zero) FreeSid(actualSid);
        }

        bool writable = executionMode == "workspace-write";
        Walk(root, root, identity, true, writable, touched);
        Directory.CreateDirectory(temp);
        Walk(temp, temp, identity, true, true, touched);
      }

      SA sa = new SA(); sa.size = Marshal.SizeOf(typeof(SA)); sa.inherit = false;
      Check(CreatePipe(out ptyInRead, out ptyInWrite, ref sa, 0), "ConPTY input pipe");
      Check(CreatePipe(out ptyOutRead, out ptyOutWrite, ref sa, 0), "ConPTY output pipe");
      COORD coord = new COORD { X = (short)cols, Y = (short)rows };
      int hrPty = CreatePseudoConsole(coord, ptyInRead, ptyOutWrite, 0, out hPC);
      if (hrPty != 0 || hPC == IntPtr.Zero) throw new Exception("CreatePseudoConsole HRESULT=0x" + hrPty.ToString("X8"));
      // Close child-side pipe ends immediately so EOF propagates when ConPTY closes.
      CloseHandle(ptyInRead); ptyInRead = IntPtr.Zero;
      CloseHandle(ptyOutWrite); ptyOutWrite = IntPtr.Zero;

      int attrCount = isolated ? 3 : 1;
      IntPtr attrSize = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, attrCount, 0, ref attrSize);
      list = Marshal.AllocHGlobal(attrSize);
      Check(InitializeProcThreadAttributeList(list, attrCount, 0, ref attrSize), "PTY proc thread attribute list");
      // PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016; value is HPCON handle itself.
      Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x00020016), hPC, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "attach pseudo console");

      if (isolated) {
        lpac = Marshal.AllocHGlobal(4);
        Marshal.WriteInt32(lpac, 1);
        Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000f), lpac, new IntPtr(4), IntPtr.Zero, IntPtr.Zero), "LPAC opt out");
        CAPS capabilities = RuntimeCapabilities(sid);
        cap = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(CAPS)));
        Marshal.StructureToPtr(capabilities, cap, false);
        Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20009), cap, new IntPtr(Marshal.SizeOf(typeof(CAPS))), IntPtr.Zero, IntPtr.Zero), "zero-network AppContainer");
      }

      job = CreateJobObject(IntPtr.Zero, null);
      Check(job != IntPtr.Zero, "PTY job creation");
      LIMIT limit = new LIMIT();
      if (isolated) {
        limit.basic.flags = 0x2000 | 0x8 | 0x100 | 0x200; // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS | PROCESS_MEMORY | JOB_MEMORY
        limit.basic.active = 32;
        limit.processMemory = new UIntPtr(512u * 1024u * 1024u);
        limit.jobMemory = new UIntPtr(1024u * 1024u * 1024u);
      } else {
        limit.basic.flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      }
      Check(SetInformationJobObject(job, 9, ref limit, (uint)Marshal.SizeOf(typeof(LIMIT))), "PTY job limits");

      SIX six = new SIX();
      six.si.cb = Marshal.SizeOf(typeof(SIX));
      six.si.flags = 0x100; // STARTF_USESTDHANDLES with null handles so child uses ConPTY, not broker JSONL pipes
      six.si.input = IntPtr.Zero;
      six.si.output = IntPtr.Zero;
      six.si.error = IntPtr.Zero;
      six.attrs = list;

      string app;
      StringBuilder cmdLine;
      BuildPtyShellCommand(shell, isolated, root, cwd, temp, out app, out cmdLine);
      env = PtyEnvironmentBlock(request, temp, isolated);

      uint createFlags = 0x00080000 | 0x00000004 | 0x00000400; // EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT
      Check(CreateProcess(app, cmdLine, IntPtr.Zero, IntPtr.Zero, false, createFlags, env, cwd, ref six, out pi), "create PTY shell process");
      Check(AssignProcessToJobObject(job, pi.process), "assign PTY process to job");
      if (isolated) TokenCheck(pi.process);
      Check(ResumeThread(pi.thread) != 0xffffffff, "resume PTY child");
      started = true;

      ptyInputStream = new FileStream(new SafeFileHandle(ptyInWrite, false), FileAccess.Write, 4096, false);

      IntPtr readHandle = ptyOutRead;
      ptyOutRead = IntPtr.Zero;
      outputThread = new Thread(delegate () {
        try {
          using (var stream = new FileStream(new SafeFileHandle(readHandle, true), FileAccess.Read, 4096, false)) {
            byte[] buf = new byte[4096];
            while (true) {
              flowGate.Wait();
              if (stopEvent.IsSet) break;
              int n = stream.Read(buf, 0, buf.Length);
              if (n <= 0) break;
              byte[] copy = new byte[n];
              Buffer.BlockCopy(buf, 0, copy, 0, n);
              long seq = Interlocked.Increment(ref outputSeq);
              PtyEmit(new { type = "output", seq = seq, dataBase64 = Convert.ToBase64String(copy) });
            }
          }
        } catch (IOException) {
        } catch (ObjectDisposedException) {
        }
      });
      outputThread.IsBackground = true;
      outputThread.Start();

      controlThread = new Thread(delegate () {
        try {
          string line;
          while ((line = Console.ReadLine()) != null) {
            if (line.Length == 0) continue;
            if (line.Length > PTY_MAX_FRAME_CHARS) {
              PtyEmit(new { type = "error", code = "PTY_INPUT_TOO_LARGE", message = "Control frame exceeds limit" });
              continue;
            }
            Dictionary<string, object> msg;
            try { msg = Json.Deserialize<Dictionary<string, object>>(line); }
            catch { PtyEmit(new { type = "error", code = "PTY_NATIVE_PROTOCOL_ERROR", message = "Invalid JSON frame" }); continue; }
            if (msg == null) continue;
            string kind = Text(msg, "type");
            if (kind == "input") {
              string b64 = Text(msg, "dataBase64");
              byte[] bytes;
              try { bytes = Convert.FromBase64String(b64); } catch { continue; }
              if (bytes.Length > PTY_MAX_INPUT_BYTES) {
                PtyEmit(new { type = "error", code = "PTY_INPUT_TOO_LARGE", message = "Input chunk exceeds 32 KiB" });
                continue;
              }
              if (bytes.Length > 0) {
                lock (writeLock) {
                  if (ptyInputStream != null && !stopEvent.IsSet) {
                    try { ptyInputStream.Write(bytes, 0, bytes.Length); ptyInputStream.Flush(); } catch { }
                  }
                }
              }
            } else if (kind == "resize") {
              int c = ClampInt(msg, "cols", cols, PTY_MIN_COLS, PTY_MAX_COLS);
              int r = ClampInt(msg, "rows", rows, PTY_MIN_ROWS, PTY_MAX_ROWS);
              if (hPC != IntPtr.Zero && !stopEvent.IsSet) {
                ResizePseudoConsole(hPC, new COORD { X = (short)c, Y = (short)r });
              }
            } else if (kind == "signal") {
              string sig = Text(msg, "name");
              if (sig == "SIGINT") {
                lock (writeLock) {
                  if (ptyInputStream != null && !stopEvent.IsSet) {
                    try { ptyInputStream.WriteByte(0x03); ptyInputStream.Flush(); } catch { }
                  }
                }
              } else if (sig == "KILL") {
                aborted = true;
                stopEvent.Set();
                flowGate.Set();
                if (job != IntPtr.Zero) TerminateJobObject(job, 137);
                break;
              }
            } else if (kind == "flow") {
              string action = Text(msg, "action");
              if (action == "pause") flowGate.Reset();
              else if (action == "resume") flowGate.Set();
            } else if (kind == "close") {
              aborted = true;
              stopEvent.Set();
              flowGate.Set();
              if (job != IntPtr.Zero) TerminateJobObject(job, 0);
              break;
            }
          }
        } catch {
        } finally {
          if (!stopEvent.IsSet) {
            aborted = true;
            stopEvent.Set();
            flowGate.Set();
            if (job != IntPtr.Zero) TerminateJobObject(job, 137);
          }
        }
      });
      controlThread.IsBackground = true;
      controlThread.Start();

      PtyEmit(new {
        type = "started",
        pid = pi.pid,
        helperPid = System.Diagnostics.Process.GetCurrentProcess().Id,
        executionMode = executionMode,
        isolated = isolated,
        backend = "windows-conpty-job",
        profile = profile
      });

      while (true) {
        uint wait = WaitForSingleObject(pi.process, 50);
        if (wait == 0) break;
        if (wait != 258) throw new Exception("PTY process wait failed");
        if (stopEvent.IsSet) {
          if (job != IntPtr.Zero) TerminateJobObject(job, aborted ? 137u : 0u);
          WaitForSingleObject(pi.process, 3000);
          break;
        }
      }
      GetExitCodeProcess(pi.process, out exitCode);
    } catch (Exception e) {
      error = e.Message;
      if (isolated && error.IndexOf("CreatePseudoConsole", StringComparison.OrdinalIgnoreCase) >= 0) errorCode = "PTY_ISOLATION_UNAVAILABLE";
      PtyEmit(new { type = "error", code = errorCode, message = error });
    } finally {
      stopEvent.Set();
      flowGate.Set();
      lock (writeLock) {
        if (ptyInputStream != null) { try { ptyInputStream.Dispose(); } catch { } ptyInputStream = null; }
      }
      if (pi.process != IntPtr.Zero) TerminateProcess(pi.process, exitCode);
      if (job != IntPtr.Zero) {
        TerminateJobObject(job, exitCode);
        if (WaitForSingleObject(job, 5000) != 0) { cleanup = false; error += "; job did not drain"; }
        CloseHandle(job);
      }
      if (hPC != IntPtr.Zero) { ClosePseudoConsole(hPC); hPC = IntPtr.Zero; }
      if (pi.thread != IntPtr.Zero) CloseHandle(pi.thread);
      if (pi.process != IntPtr.Zero) CloseHandle(pi.process);
      foreach (IntPtr h in new IntPtr[] { ptyInRead, ptyInWrite, ptyOutRead, ptyOutWrite }) {
        if (h != IntPtr.Zero && h != new IntPtr(-1)) CloseHandle(h);
      }
      if (outputThread != null && !outputThread.Join(3000)) { cleanup = false; error += "; pty output did not drain"; }
      if (list != IntPtr.Zero) { DeleteProcThreadAttributeList(list); Marshal.FreeHGlobal(list); }
      foreach (IntPtr p in new IntPtr[] { cap, env, lpac }) if (p != IntPtr.Zero) Marshal.FreeHGlobal(p);
      foreach (IntPtr capability in capabilityAllocations) LocalFree(capability);
      if (capabilityEntries != IntPtr.Zero) Marshal.FreeHGlobal(capabilityEntries);
      if (identity != null) {
        foreach (Grant g in touched) try { Acl(g.handle, identity, g.directory, false, false); } catch (Exception e) { cleanup = false; error += "; ACL cleanup: " + e.Message; }
        try {
          if (root != "" && Directory.Exists(root)) RemoveCurrent(root, identity);
          if (temp != "" && Directory.Exists(temp)) RemoveCurrent(temp, identity);
        } catch (Exception e) { cleanup = false; error += "; new-object ACL cleanup: " + e.Message; }
      }
      foreach (Grant g in touched) CloseHandle(g.handle);
      if (cwdPin != IntPtr.Zero) CloseHandle(cwdPin);
      if (pin != IntPtr.Zero) CloseHandle(pin);
      if (sid != IntPtr.Zero) FreeSid(sid);
      if (created) {
        int hrDel = DeleteAppContainerProfile(profile);
        if (hrDel != 0) { cleanup = false; error += "; profile cleanup HRESULT=0x" + hrDel.ToString("X8"); }
      }
      if (journal != null) journal.Dispose();
      if (cleanup && journalPath != "") try { File.Delete(journalPath); } catch (Exception e) { cleanup = false; error += "; journal cleanup: " + e.Message; }
      flowGate.Dispose();
      stopEvent.Dispose();
    }

    PtyEmit(new {
      type = "exit",
      exitCode = (int)exitCode,
      aborted = aborted,
      cleanupComplete = cleanup,
      profileDeleted = !isolated || (created && cleanup),
      error = error
    });
    return started && cleanup && error == "" ? 0 : 1;
  }
}

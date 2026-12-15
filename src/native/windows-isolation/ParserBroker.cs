// E7: Isolated LPAC + Job parser broker and worker dispatch.
// The broker never parses untrusted document/archive/media/OCR payloads.
// Only the suspended/verified zero-network LPAC worker receives payload bytes.
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

partial class Launcher {
 const int E7MaxInputBytes = 25 * 1024 * 1024;
 const int E7MaxOutputBytes = 4 * 1024 * 1024;
 const int E7MaxMetaBytes = 64 * 1024;
 const int E7TimeoutMs = 30000;
 static readonly byte[] E7Magic = Encoding.ASCII.GetBytes("E7PS0001");

 class E7Denied : Exception {
  public string code;
  public E7Denied(string value) { code = value; }
 }
 static void E7Require(bool value, string code = "ATTACHMENT_DOCUMENT_CORRUPT") {
  if (!value) throw new E7Denied(code);
 }
 static byte[] E7Exact(Stream stream, int n) {
  byte[] b = new byte[n];
  int p = 0, k;
  while (p < n) { k = stream.Read(b, p, n - p); E7Require(k > 0, "ATTACHMENT_DOCUMENT_CORRUPT"); p += k; }
  return b;
 }
 static void E7Frame(Stream output, object meta, byte[] bytes) {
  byte[] m = Encoding.UTF8.GetBytes(Json.Serialize(meta));
  byte[] payload = bytes ?? new byte[0];
  E7Require(m.Length > 0 && m.Length <= E7MaxMetaBytes && payload.Length <= E7MaxOutputBytes, "ATTACHMENT_PARSER_UNAVAILABLE");
  output.Write(E7Magic, 0, 8);
  output.Write(BitConverter.GetBytes(m.Length), 0, 4);
  output.Write(BitConverter.GetBytes(payload.Length), 0, 4);
  output.Write(m, 0, m.Length);
  if (payload.Length > 0) output.Write(payload, 0, payload.Length);
  output.Flush();
 }
 static string E7Runtime() { return Path.Combine(Path.GetTempPath(), "codex-e7-parse-runtime"); }
 static void E7PrivateCleanup(string root, string id) {
  E7Require(System.Text.RegularExpressions.Regex.IsMatch(id, "\\A[a-f0-9]{32}\\z"), "ATTACHMENT_PARSER_UNAVAILABLE");
  string directory = Path.Combine(root, id), file = Path.Combine(directory, "worker.exe"), profile = "CodexE7Parse." + id;
  IntPtr sid;
  E7Require(DeriveAppContainerSidFromAppContainerName(profile, out sid) == 0, "ATTACHMENT_PARSER_UNAVAILABLE");
  try {
   var identity = new SecurityIdentifier(SidText(sid));
   if (Directory.Exists(directory)) {
    IntPtr d = Open(directory, true, true);
    try {
     E7Require((Information(d).attrs & 0x400) == 0 && String.Equals(Physical(d), directory, StringComparison.OrdinalIgnoreCase), "ATTACHMENT_PARSER_UNAVAILABLE");
     if (File.Exists(file)) {
      IntPtr f = Open(file, true, true);
      try {
       E7Require((Information(f).attrs & 0x400) == 0 && Information(f).links == 1 && String.Equals(Physical(f), file, StringComparison.OrdinalIgnoreCase), "ATTACHMENT_PARSER_UNAVAILABLE");
       Acl(f, identity, false, false, false);
      } finally { CloseHandle(f); }
     }
     Acl(d, identity, true, false, false);
    } finally { CloseHandle(d); }
    if (File.Exists(file)) File.Delete(file);
    Directory.Delete(directory, false);
   }
   int hr = DeleteAppContainerProfile(profile);
   E7Require(hr == 0 || hr == unchecked((int)0x80070002), "ATTACHMENT_PARSER_UNAVAILABLE");
  } finally { FreeSid(sid); }
 }
 static void E7Recover(string root) {
  int count = 0;
  foreach (string marker in Directory.EnumerateFiles(root, "*.pending")) {
   E7Require(++count <= 128, "ATTACHMENT_PARSER_UNAVAILABLE");
   string id = Path.GetFileNameWithoutExtension(marker);
   using (var locked = new FileStream(marker, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { E7PrivateCleanup(root, id); }
   File.Delete(marker);
  }
 }

 static int E7ParserBroker(bool probe) {
  IntPtr sid = IntPtr.Zero, job = IntPtr.Zero, list = IntPtr.Zero, cap = IntPtr.Zero, handles = IntPtr.Zero, lpac = IntPtr.Zero, env = IntPtr.Zero;
  IntPtr inRead = IntPtr.Zero, inWrite = IntPtr.Zero, outRead = IntPtr.Zero, outWrite = IntPtr.Zero, error = IntPtr.Zero, rootPin = IntPtr.Zero;
  PI pi = new PI(); ImageOutput output = null; Thread writer = null; byte[] input = null, resultBytes = new byte[0];
  SecurityIdentifier identity = null; var grants = new List<Grant>();
  string directory = "", executable = "", code = "", runtimeRoot = "", runId = "", marker = "", diagnostic = "", profile = "";
  FileStream markerStream = null; Mutex gate = null;
  bool verified = false, cleanup = true, gateHeld = false, profileCreated = false;
  object result = null;
  var clock = System.Diagnostics.Stopwatch.StartNew();
  try {
   Stream host = Console.OpenStandardInput();
   var watchdog = new Thread(delegate() { Thread.Sleep(E7TimeoutMs + 6000); System.Environment.Exit(124); });
   watchdog.IsBackground = true; watchdog.Start();
   byte[] frame;
   if (probe) {
    frame = new byte[16];
    Buffer.BlockCopy(E7Magic, 0, frame, 0, 8);
   } else {
    byte[] h = E7Exact(host, 16);
    for (int i = 0; i < 8; i++) E7Require(h[i] == E7Magic[i], "ATTACHMENT_PARSER_UNAVAILABLE");
    int metaLen = BitConverter.ToInt32(h, 8), bodyLen = BitConverter.ToInt32(h, 12);
    E7Require(metaLen > 0 && metaLen <= E7MaxMetaBytes && bodyLen >= 0 && bodyLen <= E7MaxInputBytes, "ATTACHMENT_DOCUMENT_LIMIT");
    byte[] m = E7Exact(host, metaLen);
    input = bodyLen > 0 ? E7Exact(host, bodyLen) : new byte[0];
    frame = new byte[16 + metaLen + bodyLen];
    Buffer.BlockCopy(h, 0, frame, 0, 16);
    Buffer.BlockCopy(m, 0, frame, 16, metaLen);
    if (bodyLen > 0) Buffer.BlockCopy(input, 0, frame, 16 + metaLen, bodyLen);
   }
   gate = new Mutex(false, "Local\\CodexE7Parse-" + WindowsIdentity.GetCurrent().User.Value);
   try { gateHeld = gate.WaitOne(0); } catch (AbandonedMutexException) { gateHeld = true; }
   E7Require(gateHeld, "ATTACHMENT_WORK_BUSY");
   runtimeRoot = E7Runtime(); Directory.CreateDirectory(runtimeRoot);
   rootPin = Open(runtimeRoot, false, true);
   E7Require((Information(rootPin).attrs & 0x400) == 0 && String.Equals(Physical(rootPin), runtimeRoot, StringComparison.OrdinalIgnoreCase), "ATTACHMENT_PARSER_UNAVAILABLE");
   E7Recover(runtimeRoot);
   runId = Guid.NewGuid().ToString("N");
   marker = Path.Combine(runtimeRoot, runId + ".pending");
   markerStream = new FileStream(marker, FileMode.CreateNew, FileAccess.Write, FileShare.None);
   markerStream.Flush(true);
   profile = "CodexE7Parse." + runId;
   int hr = CreateAppContainerProfile(profile, profile, "Isolated E7 parser worker", IntPtr.Zero, 0, out sid);
   E7Require(hr == 0 && sid != IntPtr.Zero, "ATTACHMENT_PARSER_UNAVAILABLE");
   profileCreated = true;
   identity = new SecurityIdentifier(SidText(sid));
   directory = Path.Combine(runtimeRoot, runId); Directory.CreateDirectory(directory);
   executable = Path.Combine(directory, "worker.exe");
   File.Copy(System.Reflection.Assembly.GetExecutingAssembly().Location, executable, false);
   foreach (string p in new string[] { directory, executable }) {
    IntPtr pin = Open(p, true, true);
    grants.Add(new Grant { handle = pin, directory = p == directory });
    INFO info = Information(pin);
    E7Require((info.attrs & 0x400) == 0 && (p == directory || info.links == 1), "ATTACHMENT_PARSER_UNAVAILABLE");
    Acl(pin, identity, p == directory, true, false);
   }
   SA sa = new SA(); sa.size = Marshal.SizeOf(typeof(SA)); sa.inherit = true;
   Check(CreatePipe(out inRead, out inWrite, ref sa, 0), "e7 input pipe");
   Check(SetHandleInformation(inWrite, 1, 0), "e7 private input");
   Check(CreatePipe(out outRead, out outWrite, ref sa, 0), "e7 output pipe");
   Check(SetHandleInformation(outRead, 1, 0), "e7 private output");
   error = CreateFile("NUL", 0x40000000, 3, ref sa, 3, 0, IntPtr.Zero);
   Check(error != new IntPtr(-1), "e7 null stderr");
   IntPtr size = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 3, 0, ref size);
   list = Marshal.AllocHGlobal(size); Check(InitializeProcThreadAttributeList(list, 3, 0, ref size), "e7 attributes");
   lpac = Marshal.AllocHGlobal(4); Marshal.WriteInt32(lpac, 1);
   Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000f), lpac, new IntPtr(4), IntPtr.Zero, IntPtr.Zero), "e7 LPAC");
   CAPS capabilities = RuntimeCapabilities(sid);
   cap = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(CAPS))); Marshal.StructureToPtr(capabilities, cap, false);
   Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20009), cap, new IntPtr(Marshal.SizeOf(typeof(CAPS))), IntPtr.Zero, IntPtr.Zero), "e7 no-network token");
   handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
   Marshal.WriteIntPtr(handles, 0, inRead);
   Marshal.WriteIntPtr(handles, IntPtr.Size, outWrite);
   Marshal.WriteIntPtr(handles, IntPtr.Size * 2, error);
   Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002), handles, new IntPtr(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero), "e7 handle whitelist");
   job = CreateJobObject(IntPtr.Zero, null); Check(job != IntPtr.Zero, "e7 job");
   LIMIT limit = new LIMIT(); limit.basic.flags = 0x2000 | 0x8 | 0x100 | 0x200; limit.basic.active = 1;
   limit.processMemory = new UIntPtr(256u * 1024u * 1024u); limit.jobMemory = limit.processMemory;
   Check(SetInformationJobObject(job, 9, ref limit, (uint)Marshal.SizeOf(typeof(LIMIT))), "e7 active1/256MiB job");
   SIX six = new SIX(); six.si.cb = Marshal.SizeOf(typeof(SIX)); six.attrs = list; six.si.flags = 0x100;
   six.si.input = inRead; six.si.output = outWrite; six.si.error = error;
   env = EnvironmentBlock(new Dictionary<string, object>(), directory);
   Check(CreateProcess(executable, new StringBuilder("\"" + executable + "\" --parse-e7-worker" + (probe ? " --diagnostic" : "")), IntPtr.Zero, IntPtr.Zero, true, 0x00080000 | 0x00000004 | 0x08000000 | 0x00000400, env, directory, ref six, out pi), "suspended e7 worker");
   Check(AssignProcessToJobObject(job, pi.process), "e7 job assignment");
   TokenCheck(pi.process); verified = true;
   output = new ImageOutput(outRead, E7MaxOutputBytes + E7MaxMetaBytes + 16); outRead = IntPtr.Zero;
   Check(ResumeThread(pi.thread) != 0xffffffff, "resume verified e7 worker");
   CloseHandle(inRead); inRead = IntPtr.Zero; CloseHandle(outWrite); outWrite = IntPtr.Zero; CloseHandle(error); error = IntPtr.Zero;
   IntPtr writerHandle = inWrite; inWrite = IntPtr.Zero;
   writer = new Thread(delegate() {
    try {
     using (var stream = new FileStream(new SafeFileHandle(writerHandle, true), FileAccess.Write, 4096, false)) {
      stream.Write(frame, 0, frame.Length);
     }
    } catch { }
   });
   writer.IsBackground = true; writer.Start();
   if (!probe) {
    var cancellation = new Thread(delegate() { try { if (host.ReadByte() >= 0) cancel = true; } catch { cancel = true; } });
    cancellation.IsBackground = true; cancellation.Start();
   }
   while (WaitForSingleObject(pi.process, 20) == 258) {
    if (cancel) throw new E7Denied("ABORTED");
    if (clock.ElapsedMilliseconds >= E7TimeoutMs) throw new E7Denied("ATTACHMENT_PARSE_TIMEOUT");
    if (output.bad) throw new E7Denied("ATTACHMENT_DOCUMENT_CORRUPT");
   }
   uint exit; Check(GetExitCodeProcess(pi.process, out exit), "e7 child exit");
   if (probe && exit != 0) diagnostic = "workerExit=" + exit.ToString("X8");
   E7Require(exit == 0, "ATTACHMENT_PARSER_UNAVAILABLE");
   E7Require(output.thread.Join(1000) && !output.bad && output.bytes != null, "ATTACHMENT_DOCUMENT_CORRUPT");
   using (var stream = new MemoryStream(output.bytes, false)) {
    byte[] h = E7Exact(stream, 16);
    for (int i = 0; i < 8; i++) E7Require(h[i] == E7Magic[i], "ATTACHMENT_PARSER_UNAVAILABLE");
    int m = BitConverter.ToInt32(h, 8), n = BitConverter.ToInt32(h, 12);
    E7Require(m > 0 && m <= E7MaxMetaBytes && n >= 0 && n <= E7MaxOutputBytes && output.bytes.Length == 16 + m + n, "ATTACHMENT_PARSER_UNAVAILABLE");
    result = Json.DeserializeObject(new UTF8Encoding(false, true).GetString(E7Exact(stream, m)));
    resultBytes = n > 0 ? E7Exact(stream, n) : new byte[0];
   }
  } catch (E7Denied e) { code = e.code; }
  catch (Exception e) {
   code = "ATTACHMENT_PARSER_UNAVAILABLE";
   if (probe) diagnostic = e is System.ComponentModel.Win32Exception ? e.Message : e.GetType().Name + ":" + e.HResult.ToString("X8");
  } finally {
   if (job != IntPtr.Zero) { TerminateJobObject(job, 125); if (pi.process != IntPtr.Zero && WaitForSingleObject(pi.process, 5000) != 0) cleanup = false; CloseHandle(job); }
   else if (pi.process != IntPtr.Zero) { TerminateProcess(pi.process, 125); WaitForSingleObject(pi.process, 5000); }
   if (pi.thread != IntPtr.Zero) CloseHandle(pi.thread); if (pi.process != IntPtr.Zero) CloseHandle(pi.process);
   foreach (IntPtr h in new IntPtr[] { inRead, inWrite, outRead, outWrite, error }) if (h != IntPtr.Zero && h != new IntPtr(-1)) CloseHandle(h);
   if (writer != null && !writer.Join(1000)) cleanup = false;
   if (output != null && !output.thread.Join(1000)) cleanup = false;
   if (list != IntPtr.Zero) { DeleteProcThreadAttributeList(list); Marshal.FreeHGlobal(list); }
   foreach (IntPtr p in new IntPtr[] { cap, handles, lpac, env }) if (p != IntPtr.Zero) Marshal.FreeHGlobal(p);
   foreach (IntPtr c in capabilityAllocations) LocalFree(c);
   if (capabilityEntries != IntPtr.Zero) Marshal.FreeHGlobal(capabilityEntries);
   foreach (Grant grant in grants) { try { Acl(grant.handle, identity, grant.directory, false, false); } catch { cleanup = false; } CloseHandle(grant.handle); }
   if (sid != IntPtr.Zero) FreeSid(sid);
   if (profileCreated) { int deleted = DeleteAppContainerProfile(profile); if (deleted != 0) { cleanup = false; if (probe) diagnostic += " profileCleanup=" + deleted.ToString("X8"); } }
   try { if (executable != "" && File.Exists(executable)) File.Delete(executable); if (directory != "" && Directory.Exists(directory)) Directory.Delete(directory, false); }
   catch (Exception e) { cleanup = false; if (probe) diagnostic += " privateCleanup=" + e.HResult.ToString("X8"); }
   if (markerStream != null) { try { markerStream.Dispose(); } catch { cleanup = false; } }
   try { if (cleanup && marker != "" && File.Exists(marker)) File.Delete(marker); } catch { cleanup = false; }
   if (rootPin != IntPtr.Zero) { try { CloseHandle(rootPin); } catch { cleanup = false; } }
   if (gate != null) { try { if (gateHeld) gate.ReleaseMutex(); gate.Dispose(); } catch { cleanup = false; } }
   if (input != null) Array.Clear(input, 0, input.Length);
  }
  if (!cleanup) code = "ATTACHMENT_PARSER_UNAVAILABLE";
  var record = result as IDictionary<string, object>;
  if (code != "" || record == null) {
   record = new Dictionary<string, object>();
   record["ok"] = false;
   record["code"] = code != "" ? code : "ATTACHMENT_DOCUMENT_CORRUPT";
   resultBytes = new byte[0];
  }
  if (probe && diagnostic != "") record["diagnostic"] = diagnostic;
  record["version"] = 1; record["type"] = "result"; record["mode"] = "parse-e7";
  record["isolated"] = verified; record["cleanupComplete"] = cleanup;
  E7Frame(Console.OpenStandardOutput(), record, resultBytes);
  Array.Clear(resultBytes, 0, resultBytes.Length);
  return cleanup ? 0 : 1;
 }

 static int E7ParserWorker(bool diagnostic) {
  byte[] payload = null;
  byte[] outBytes = new byte[0];
  var resp = new Dictionary<string, object>();
  try {
   IntPtr token;
   Check(OpenProcessToken(GetCurrentProcess(), 10, out token), "e7 token");
   try {
    IntPtr p = Marshal.AllocHGlobal(4);
    try {
     int returned;
     Check(GetTokenInformation(token, 29, p, 4, out returned), "e7 AppContainer token");
     E7Require(Marshal.ReadInt32(p) == 1, "ATTACHMENT_PARSER_UNAVAILABLE");
     VerifyRestrictedPackageAccess(token);
    } finally { Marshal.FreeHGlobal(p); }
   } finally { CloseHandle(token); }
   bool inJob;
   Check(IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob), "e7 worker job");
   E7Require(inJob, "ATTACHMENT_PARSER_UNAVAILABLE");

   Stream input = Console.OpenStandardInput();
   byte[] h = E7Exact(input, 16);
   for (int i = 0; i < 8; i++) E7Require(h[i] == E7Magic[i], "ATTACHMENT_PARSER_UNAVAILABLE");
   int m = BitConverter.ToInt32(h, 8), n = BitConverter.ToInt32(h, 12);
   if (m == 0 && n == 0) {
    E7Require(diagnostic, "ATTACHMENT_PARSER_UNAVAILABLE");
    resp["ok"] = true;
    resp["probe"] = true;
    resp["backend"] = "windows-e7-lpac-job";
    resp["networkPolicy"] = "deny-all";
    resp["maxProcesses"] = 1;
    resp["maxProcessMemoryBytes"] = 268435456;
    resp["maxJobMemoryBytes"] = 268435456;
    resp["maxInputBytes"] = E7MaxInputBytes;
    resp["maxOutputBytes"] = E7MaxOutputBytes;
    resp["maxMetadataBytes"] = E7MaxMetaBytes;
    resp["timeoutMs"] = E7TimeoutMs;
    resp["ops"] = new string[] { "parse-document", "inspect-archive", "extract-archive", "ocr-image", "inspect-media" };
    resp["ocrLanguages"] = E7ProbeOcrLanguages();
   } else {
    E7Require(!diagnostic && m > 0 && m <= E7MaxMetaBytes && n >= 0 && n <= E7MaxInputBytes, "ATTACHMENT_DOCUMENT_LIMIT");
    var req = Json.Deserialize<Dictionary<string, object>>(new UTF8Encoding(false, true).GetString(E7Exact(input, m)));
    payload = n > 0 ? E7Exact(input, n) : new byte[0];
    E7Require(input.ReadByte() == -1, "ATTACHMENT_DOCUMENT_CORRUPT");
    string op = Text(req, "op");
    if (op == "parse-document") {
     string fmt = Text(req, "format");
     if (fmt == "docx" || fmt == "xlsx" || fmt == "pptx") E7ParseOffice(fmt, payload, resp, out outBytes);
     else if (fmt == "pdf") E7ParsePdf(payload, resp, out outBytes);
     else throw new E7Denied("ATTACHMENT_DOCUMENT_UNSUPPORTED");
    } else if (op == "inspect-archive") {
     E7InspectArchive(payload, resp);
    } else if (op == "extract-archive") {
     E7ExtractArchive(payload, req, resp, out outBytes);
    } else if (op == "ocr-image") {
     E7RunOcr(payload, req, resp, out outBytes);
    } else if (op == "inspect-media") {
     E7InspectMedia(payload, req, resp);
    } else {
     throw new E7Denied("ATTACHMENT_PARSER_UNAVAILABLE");
    }
   }
  } catch (E7Denied e) {
   resp.Clear();
   resp["ok"] = false;
   resp["code"] = e.code;
   outBytes = new byte[0];
  } catch (Exception) {
   resp.Clear();
   resp["ok"] = false;
   resp["code"] = "ATTACHMENT_DOCUMENT_CORRUPT";
   outBytes = new byte[0];
  } finally {
   if (payload != null) Array.Clear(payload, 0, payload.Length);
  }
  E7Frame(Console.OpenStandardOutput(), resp, outBytes);
  return 0;
 }
}

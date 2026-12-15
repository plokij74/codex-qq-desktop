// E7/E19 shared isolated ZIP archive inspector and two-phase extractor.
// Enforces path traversal, symlink, ADS, reserved device name, encryption,
// nested archive, entry count, uncompressed byte, and ratio limits.
using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;

partial class Launcher {
 const int ZipMaxArchiveBytes = 16 * 1024 * 1024;
 const int ZipMaxEntries = 256;
 const int ZipMaxExtractEntries = 8;
 const int ZipMaxEntryBytes = 4 * 1024 * 1024;
 const int ZipMaxTotalExtractBytes = 16 * 1024 * 1024;
 const int ZipMaxRatio = 50;

 static readonly Regex ZipReservedDevice = new Regex(@"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(?:\..*)?$", RegexOptions.IgnoreCase);
 static readonly HashSet<string> ZipNestedExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".zip", ".rar", ".7z", ".tar", ".gz", ".tgz", ".bz2", ".xz" };
 static readonly HashSet<string> ZipScriptExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".exe", ".dll", ".com", ".scr", ".msi", ".bat", ".cmd", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".sh", ".hta" };

 class ZipCdMeta {
  public string rawName;
  public ushort flags;
  public ushort versionMadeBy;
  public uint compressedSize;
  public uint uncompressedSize;
  public uint externalAttr;
  public bool isEncrypted { get { return (flags & 1) != 0; } }
  public bool isSymlink {
   get {
    int hostOs = (versionMadeBy >> 8) & 0xFF;
    uint mode = (externalAttr >> 16) & 0xF000u;
    return hostOs == 3 && mode == 0xA000u;
   }
  }
 }

 static List<ZipCdMeta> E7ReadCentralDirectory(byte[] bytes) {
  E7Require(bytes != null && bytes.Length >= 22 && bytes.Length <= ZipMaxArchiveBytes, "ATTACHMENT_ARCHIVE_BOMB");
  // Locate EOCD signature 0x06054b50 from end
  int eocd = -1;
  int minPos = Math.Max(0, bytes.Length - 65557);
  for (int i = bytes.Length - 22; i >= minPos; i--) {
   if (bytes[i] == 0x50 && bytes[i + 1] == 0x4B && bytes[i + 2] == 0x05 && bytes[i + 3] == 0x06) { eocd = i; break; }
  }
  E7Require(eocd >= 0, "ATTACHMENT_DOCUMENT_CORRUPT");
  int totalEntries = BitConverter.ToUInt16(bytes, eocd + 10);
  uint cdSize = BitConverter.ToUInt32(bytes, eocd + 12);
  uint cdOffset = BitConverter.ToUInt32(bytes, eocd + 16);
  E7Require(totalEntries <= ZipMaxEntries, "ATTACHMENT_ARCHIVE_BOMB");
  E7Require(cdOffset + cdSize <= (ulong)eocd, "ATTACHMENT_DOCUMENT_CORRUPT");
  var list = new List<ZipCdMeta>();
  int pos = (int)cdOffset;
  int end = (int)(cdOffset + cdSize);
  while (pos + 46 <= end) {
   E7Require(bytes[pos] == 0x50 && bytes[pos + 1] == 0x4B && bytes[pos + 2] == 0x01 && bytes[pos + 3] == 0x02, "ATTACHMENT_DOCUMENT_CORRUPT");
   var meta = new ZipCdMeta {
    versionMadeBy = BitConverter.ToUInt16(bytes, pos + 4),
    flags = BitConverter.ToUInt16(bytes, pos + 8),
    compressedSize = BitConverter.ToUInt32(bytes, pos + 20),
    uncompressedSize = BitConverter.ToUInt32(bytes, pos + 24),
    externalAttr = BitConverter.ToUInt32(bytes, pos + 38),
   };
   int nameLen = BitConverter.ToUInt16(bytes, pos + 28);
   int extraLen = BitConverter.ToUInt16(bytes, pos + 30);
   int commentLen = BitConverter.ToUInt16(bytes, pos + 32);
   E7Require(pos + 46 + nameLen + extraLen + commentLen <= end, "ATTACHMENT_DOCUMENT_CORRUPT");
   meta.rawName = Encoding.UTF8.GetString(bytes, pos + 46, nameLen);
   list.Add(meta);
   pos += 46 + nameLen + extraLen + commentLen;
  }
  E7Require(list.Count <= ZipMaxEntries, "ATTACHMENT_ARCHIVE_BOMB");
  return list;
 }

 static bool E7ValidateArchivePath(string raw, out string normalized) {
  normalized = "";
  if (string.IsNullOrEmpty(raw) || raw.Length > 512) return false;
  foreach (char ch in raw) { if (ch < 32 || ch == 127) return false; }
  if (raw.StartsWith("/") || raw.StartsWith("\\") || raw.IndexOf(':') >= 0) return false;
  string norm = raw.Replace('\\', '/').TrimEnd('/');
  if (string.IsNullOrEmpty(norm)) return false;
  string[] parts = norm.Split('/');
  foreach (string p in parts) {
   if (string.IsNullOrEmpty(p) || p == "." || p == ".." || p.EndsWith(".") || p.EndsWith(" ") || ZipReservedDevice.IsMatch(p)) return false;
  }
  normalized = string.Join("/", parts);
  return true;
 }

 static void E7InspectArchive(byte[] bytes, Dictionary<string, object> resp) {
  var cd = E7ReadCentralDirectory(bytes);
  var entries = new List<Dictionary<string, object>>();
  long totalDeclaredUncompressed = 0;
  for (int i = 0; i < cd.Count; i++) {
   var c = cd[i];
   bool isDir = c.rawName.EndsWith("/") || c.rawName.EndsWith("\\");
   if (isDir) continue;
   string norm;
   bool pathOk = E7ValidateArchivePath(c.rawName, out norm);
   double ratio = c.compressedSize > 0 ? (double)c.uncompressedSize / c.compressedSize : (c.uncompressedSize > 0 ? 999.0 : 1.0);
   bool ratioBomb = c.uncompressedSize > 65536 && ratio > ZipMaxRatio;
   bool sizeBomb = c.uncompressedSize > ZipMaxEntryBytes;
   totalDeclaredUncompressed += c.uncompressedSize;
   string ext = "";
   if (pathOk) {
    int dot = norm.LastIndexOf('.');
    if (dot >= 0 && dot > norm.LastIndexOf('/')) ext = norm.Substring(dot);
   }
   bool nested = pathOk && ZipNestedExts.Contains(ext);
   bool scriptWarn = pathOk && ZipScriptExts.Contains(ext);
   string blockedReason = "";
   if (!pathOk || c.isSymlink) blockedReason = "traversal_blocked";
   else if (c.isEncrypted) blockedReason = "encrypted_blocked";
   else if (nested) blockedReason = "nested_archive_blocked";
   else if (ratioBomb || sizeBomb) blockedReason = "bomb_blocked";
   entries.Add(new Dictionary<string, object> {
    { "entryId", "e" + i },
    { "index", i },
    { "path", pathOk ? norm : "(blocked_unsafe_path)" },
    { "compressedSize", (long)c.compressedSize },
    { "uncompressedSize", (long)c.uncompressedSize },
    { "compressionRatio", Math.Round(ratio, 2) },
    { "selectable", blockedReason == "" },
    { "blockedReason", blockedReason },
    { "scriptWarning", scriptWarn },
   });
  }
  if (totalDeclaredUncompressed > ZipMaxTotalExtractBytes * 4L) {
   throw new E7Denied("ATTACHMENT_ARCHIVE_BOMB");
  }
  resp["ok"] = true;
  resp["entryCount"] = entries.Count;
  resp["totalUncompressedBytes"] = totalDeclaredUncompressed;
  resp["entries"] = entries.ToArray();
 }

 static void E7ExtractArchive(byte[] bytes, Dictionary<string, object> req, Dictionary<string, object> resp, out byte[] outBytes) {
  var cd = E7ReadCentralDirectory(bytes);
  object rawIds;
  E7Require(req.TryGetValue("entryIds", out rawIds), "ATTACHMENT_REFERENCE_INVALID");
  var idList = rawIds as object[];
  if (idList == null && rawIds is System.Collections.ArrayList) idList = ((System.Collections.ArrayList)rawIds).ToArray();
  E7Require(idList != null && idList.Length > 0 && idList.Length <= ZipMaxExtractEntries, "ATTACHMENT_SELECTION_LIMIT");

  var wanted = new List<int>();
  var seen = new HashSet<int>();
  foreach (object o in idList) {
   string s = Convert.ToString(o) ?? "";
   E7Require(s.StartsWith("e"), "ATTACHMENT_REFERENCE_INVALID");
   int idx;
   E7Require(int.TryParse(s.Substring(1), out idx) && idx >= 0 && idx < cd.Count, "ATTACHMENT_REFERENCE_INVALID");
   if (seen.Add(idx)) wanted.Add(idx);
  }

  var extractedMeta = new List<Dictionary<string, object>>();
  long[] totalBudget = new long[] { ZipMaxTotalExtractBytes };
  using (var ms = new MemoryStream(bytes, false))
  using (var zip = new ZipArchive(ms, ZipArchiveMode.Read, true))
  using (var bundle = new MemoryStream()) {
   E7Require(zip.Entries.Count == cd.Count, "ATTACHMENT_DOCUMENT_CORRUPT");
   foreach (int idx in wanted) {
    var c = cd[idx];
    string norm;
    if (!E7ValidateArchivePath(c.rawName, out norm) || c.isSymlink) throw new E7Denied("ATTACHMENT_ARCHIVE_TRAVERSAL");
    if (c.isEncrypted) throw new E7Denied("ATTACHMENT_ARCHIVE_ENCRYPTED");
    int dot = norm.LastIndexOf('.');
    string ext = (dot >= 0 && dot > norm.LastIndexOf('/')) ? norm.Substring(dot) : "";
    if (ZipNestedExts.Contains(ext)) throw new E7Denied("ATTACHMENT_ARCHIVE_BOMB");
    if (c.uncompressedSize > ZipMaxEntryBytes) throw new E7Denied("ATTACHMENT_ARCHIVE_BOMB");
    if (c.compressedSize > 0 && c.uncompressedSize > 65536 && ((double)c.uncompressedSize / c.compressedSize) > ZipMaxRatio) {
     throw new E7Denied("ATTACHMENT_ARCHIVE_BOMB");
    }
    var entry = zip.Entries[idx];
    int offset = (int)bundle.Length;
    long entryRead = 0;
    using (var raw = entry.Open())
    using (var bounded = new E7BoundedStream(raw, ZipMaxEntryBytes, totalBudget)) {
     byte[] buf = new byte[8192];
     int n;
     while ((n = bounded.Read(buf, 0, buf.Length)) > 0) {
      entryRead += n;
      if (bundle.Length + n > E7MaxOutputBytes) throw new E7Denied("ATTACHMENT_ARCHIVE_BOMB");
      bundle.Write(buf, 0, n);
     }
    }
    if (c.compressedSize > 0 && entryRead > 65536 && ((double)entryRead / c.compressedSize) > ZipMaxRatio) {
     throw new E7Denied("ATTACHMENT_ARCHIVE_BOMB");
    }
    extractedMeta.Add(new Dictionary<string, object> {
     { "entryId", "e" + idx },
     { "path", norm },
     { "offset", offset },
     { "length", (int)entryRead },
     { "scriptWarning", ZipScriptExts.Contains(ext) },
    });
   }
   outBytes = bundle.ToArray();
  }
  resp["ok"] = true;
  resp["extracted"] = extractedMeta.ToArray();
 }
}

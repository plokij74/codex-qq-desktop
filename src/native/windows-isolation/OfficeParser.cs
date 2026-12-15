// E7: Office OpenXML (.docx / .xlsx / .pptx) isolated parser.
// Strict zero-macro, zero-DTD/XXE, zero-external-link, bounded decompression.
using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using System.Collections.Generic;

partial class Launcher {
 const int OfficeMaxBytes = 10 * 1024 * 1024;
 const int OfficeMaxEntryUncompressed = 4 * 1024 * 1024;
 const int OfficeMaxTotalUncompressed = 16 * 1024 * 1024;
 const int OfficeMaxRatio = 50;
 const int OfficeMaxTextBytes = 2 * 1024 * 1024;
 const int OfficeMaxDocxParagraphs = 5000;
 const int OfficeMaxXlsxSheets = 16;
 const int OfficeMaxXlsxCells = 20000;
 const int OfficeMaxPptxSlides = 60;

 class E7BoundedStream : Stream {
  readonly Stream inner;
  long remainingEntry;
  long[] remainingTotal;
  public long BytesRead;
  public E7BoundedStream(Stream s, long maxEntry, long[] totalBudget) { inner = s; remainingEntry = maxEntry; remainingTotal = totalBudget; }
  public override bool CanRead { get { return true; } }
  public override bool CanSeek { get { return false; } }
  public override bool CanWrite { get { return false; } }
  public override long Length { get { throw new NotSupportedException(); } }
  public override long Position { get { throw new NotSupportedException(); } set { throw new NotSupportedException(); } }
  public override void Flush() { }
  public override long Seek(long o, SeekOrigin or) { throw new NotSupportedException(); }
  public override void SetLength(long v) { throw new NotSupportedException(); }
  public override void Write(byte[] b, int o, int c) { throw new NotSupportedException(); }
  public override int Read(byte[] buffer, int offset, int count) {
   int n = inner.Read(buffer, offset, count);
   if (n > 0) {
    BytesRead += n;
    remainingEntry -= n;
    remainingTotal[0] -= n;
    if (remainingEntry < 0 || remainingTotal[0] < 0) throw new E7Denied("ATTACHMENT_DOCUMENT_LIMIT");
   }
   return n;
  }
 }

 static XmlReader E7SafeXmlReader(Stream stream) {
  var settings = new XmlReaderSettings {
   DtdProcessing = DtdProcessing.Prohibit,
   XmlResolver = null,
   MaxCharactersInDocument = 4 * 1024 * 1024,
   MaxCharactersFromEntities = 0,
   IgnoreComments = true,
   IgnoreProcessingInstructions = true,
  };
  return XmlReader.Create(stream, settings);
 }

 static byte[] E7ReadZipEntryBounded(ZipArchiveEntry entry, long[] totalBudget) {
  if (entry.Length > OfficeMaxEntryUncompressed) throw new E7Denied("ATTACHMENT_DOCUMENT_LIMIT");
  if (entry.CompressedLength > 0 && entry.Length > entry.CompressedLength * OfficeMaxRatio && entry.Length > 65536) {
   throw new E7Denied("ATTACHMENT_ARCHIVE_BOMB");
  }
  using (var raw = entry.Open())
  using (var bounded = new E7BoundedStream(raw, OfficeMaxEntryUncompressed, totalBudget))
  using (var ms = new MemoryStream()) {
   byte[] buf = new byte[8192];
   int n;
   while ((n = bounded.Read(buf, 0, buf.Length)) > 0) ms.Write(buf, 0, n);
   if (entry.CompressedLength > 0 && bounded.BytesRead > entry.CompressedLength * OfficeMaxRatio && bounded.BytesRead > 65536) {
    throw new E7Denied("ATTACHMENT_ARCHIVE_BOMB");
   }
   return ms.ToArray();
  }
 }

 static void E7AppendBounded(StringBuilder sb, string text, ref bool truncated) {
  if (truncated || string.IsNullOrEmpty(text)) return;
  if (sb.Length + text.Length > OfficeMaxTextBytes / 2) {
   int take = Math.Max(0, (OfficeMaxTextBytes / 2) - sb.Length);
   if (take > 0) sb.Append(text, 0, take);
   truncated = true;
   return;
  }
  sb.Append(text);
 }

 static void E7ParseOffice(string fmt, byte[] bytes, Dictionary<string, object> resp, out byte[] outBytes) {
  E7Require(bytes != null && bytes.Length >= 4 && bytes.Length <= OfficeMaxBytes, "ATTACHMENT_DOCUMENT_LIMIT");
  // Detect OLE compound binary (legacy .doc/.xls/.ppt or encrypted Office package)
  if (bytes.Length >= 8 && bytes[0] == 0xD0 && bytes[1] == 0xCF && bytes[2] == 0x11 && bytes[3] == 0xE0) {
   string ascii = Encoding.ASCII.GetString(bytes, 0, Math.Min(bytes.Length, 4096));
   if (ascii.IndexOf("EncryptedPackage", StringComparison.OrdinalIgnoreCase) >= 0) {
    throw new E7Denied("ATTACHMENT_DOCUMENT_ENCRYPTED");
   }
   throw new E7Denied("ATTACHMENT_DOCUMENT_UNSUPPORTED");
  }
  E7Require(bytes[0] == 0x50 && bytes[1] == 0x4B && bytes[2] == 0x03 && bytes[3] == 0x04, "ATTACHMENT_DOCUMENT_CORRUPT");

  var limitations = new List<string>();
  var provenance = new Dictionary<string, object>();
  var sb = new StringBuilder();
  bool truncated = false;
  long[] totalBudget = new long[] { OfficeMaxTotalUncompressed };

  using (var ms = new MemoryStream(bytes, false))
  using (var zip = new ZipArchive(ms, ZipArchiveMode.Read, true)) {
   E7Require(zip.Entries.Count > 0 && zip.Entries.Count <= 2048, "ATTACHMENT_DOCUMENT_LIMIT");
   bool hasExternal = false, hasEmbedded = false;
   foreach (var entry in zip.Entries) {
    string lower = entry.FullName.Replace('\\', '/').ToLowerInvariant();
    if (lower.EndsWith("vbaproject.bin") || lower.IndexOf("/vbadata.xml", StringComparison.Ordinal) >= 0) {
     throw new E7Denied("ATTACHMENT_DOCUMENT_MACRO_BLOCKED");
    }
    if (lower.IndexOf("/embeddings/", StringComparison.Ordinal) >= 0 || lower.IndexOf("/activex/", StringComparison.Ordinal) >= 0) {
     hasEmbedded = true;
    }
    if (lower.EndsWith(".rels")) {
     byte[] relBytes = E7ReadZipEntryBounded(entry, totalBudget);
     using (var rms = new MemoryStream(relBytes, false))
     using (var xr = E7SafeXmlReader(rms)) {
      while (xr.Read()) {
       if (xr.NodeType == XmlNodeType.Element && xr.LocalName == "Relationship") {
        if (string.Equals(xr.GetAttribute("TargetMode"), "External", StringComparison.OrdinalIgnoreCase)) hasExternal = true;
       }
      }
     }
    }
   }
   if (hasExternal) limitations.Add("external_links_ignored");
   if (hasEmbedded) limitations.Add("embedded_objects_omitted");

   var ct = zip.GetEntry("[Content_Types].xml");
   if (ct != null) {
    byte[] ctBytes = E7ReadZipEntryBounded(ct, totalBudget);
    string ctText = Encoding.UTF8.GetString(ctBytes);
    if (ctText.IndexOf("macroEnabled", StringComparison.OrdinalIgnoreCase) >= 0 || ctText.IndexOf("vbaProject", StringComparison.OrdinalIgnoreCase) >= 0) {
     throw new E7Denied("ATTACHMENT_DOCUMENT_MACRO_BLOCKED");
    }
   }

   if (fmt == "docx") {
    var doc = zip.GetEntry("word/document.xml");
    E7Require(doc != null, "ATTACHMENT_DOCUMENT_CORRUPT");
    byte[] docBytes = E7ReadZipEntryBounded(doc, totalBudget);
    int paragraphs = 0;
    using (var dms = new MemoryStream(docBytes, false))
    using (var xr = E7SafeXmlReader(dms)) {
     var line = new StringBuilder();
     bool inTable = false;
     var rowCells = new List<string>();
     var cellBuf = new StringBuilder();
     bool inCell = false;
     while (xr.Read()) {
      if (xr.NodeType == XmlNodeType.Element) {
       if (xr.LocalName == "tbl") { inTable = true; }
       else if (xr.LocalName == "tr" && inTable) { rowCells.Clear(); }
       else if (xr.LocalName == "tc" && inTable) { inCell = true; cellBuf.Clear(); }
       else if (xr.LocalName == "p") { line.Clear(); }
       else if (xr.LocalName == "t") {
        string txt = xr.ReadElementContentAsString();
        if (inCell) cellBuf.Append(txt); else line.Append(txt);
       }
      } else if (xr.NodeType == XmlNodeType.EndElement) {
       if (xr.LocalName == "p" && !inCell) {
        if (line.Length > 0) {
         if (++paragraphs > OfficeMaxDocxParagraphs) { truncated = true; break; }
         E7AppendBounded(sb, line.ToString() + "\n", ref truncated);
        }
       } else if (xr.LocalName == "tc" && inCell) {
        rowCells.Add(cellBuf.ToString().Trim());
        inCell = false;
       } else if (xr.LocalName == "tr" && inTable) {
        if (rowCells.Count > 0) {
         if (++paragraphs > OfficeMaxDocxParagraphs) { truncated = true; break; }
         E7AppendBounded(sb, "| " + string.Join(" | ", rowCells) + " |\n", ref truncated);
        }
       } else if (xr.LocalName == "tbl") { inTable = false; }
      }
     }
    }
   } else if (fmt == "xlsx") {
    var wb = zip.GetEntry("xl/workbook.xml");
    E7Require(wb != null, "ATTACHMENT_DOCUMENT_CORRUPT");
    var sharedStrings = new List<string>();
    var ssEntry = zip.GetEntry("xl/sharedStrings.xml");
    if (ssEntry != null) {
     byte[] ssBytes = E7ReadZipEntryBounded(ssEntry, totalBudget);
     using (var sms = new MemoryStream(ssBytes, false))
     using (var xr = E7SafeXmlReader(sms)) {
      var siBuf = new StringBuilder();
      bool inSi = false, inT = false;
      while (xr.Read()) {
       if (xr.NodeType == XmlNodeType.Element && xr.LocalName == "si") { inSi = true; siBuf.Clear(); }
       else if (xr.NodeType == XmlNodeType.Element && xr.LocalName == "t" && inSi) { inT = !xr.IsEmptyElement; }
       else if ((xr.NodeType == XmlNodeType.Text || xr.NodeType == XmlNodeType.Whitespace) && inT) { siBuf.Append(xr.Value); }
       else if (xr.NodeType == XmlNodeType.EndElement && xr.LocalName == "t") { inT = false; }
       else if (xr.NodeType == XmlNodeType.EndElement && xr.LocalName == "si" && inSi) { sharedStrings.Add(siBuf.ToString()); inSi = false; }
      }
     }
    }
    var relMap = new Dictionary<string, string>();
    var wbRels = zip.GetEntry("xl/_rels/workbook.xml.rels");
    if (wbRels != null) {
     byte[] relBytes = E7ReadZipEntryBounded(wbRels, totalBudget);
     using (var rms = new MemoryStream(relBytes, false))
     using (var xr = E7SafeXmlReader(rms)) {
      while (xr.Read()) {
       if (xr.NodeType == XmlNodeType.Element && xr.LocalName == "Relationship") {
        string id = xr.GetAttribute("Id");
        string target = xr.GetAttribute("Target");
        if (!string.IsNullOrEmpty(id) && !string.IsNullOrEmpty(target)) relMap[id] = target.TrimStart('/');
       }
      }
     }
    }
    var sheetList = new List<KeyValuePair<string, string>>();
    byte[] wbBytes = E7ReadZipEntryBounded(wb, totalBudget);
    using (var wms = new MemoryStream(wbBytes, false))
    using (var xr = E7SafeXmlReader(wms)) {
     while (xr.Read()) {
      if (xr.NodeType == XmlNodeType.Element && xr.LocalName == "sheet") {
       string name = xr.GetAttribute("name") ?? ("Sheet" + (sheetList.Count + 1));
       string rId = xr.GetAttribute("id", "http://schemas.openxmlformats.org/officeDocument/2006/relationships") ?? xr.GetAttribute("r:id");
       string target = (rId != null && relMap.ContainsKey(rId)) ? relMap[rId] : ("worksheets/sheet" + (sheetList.Count + 1) + ".xml");
       if (!target.StartsWith("xl/", StringComparison.OrdinalIgnoreCase)) target = "xl/" + target;
       sheetList.Add(new KeyValuePair<string, string>(name, target));
      }
     }
    }
    var sheetNames = new List<string>();
    int totalCells = 0;
    bool hasFormulas = false;
    string firstCell = "", lastCell = "";
    for (int s = 0; s < sheetList.Count; s++) {
     if (s >= OfficeMaxXlsxSheets) { truncated = true; break; }
     string sName = sheetList[s].Key;
     sheetNames.Add(sName);
     var sEntry = zip.GetEntry(sheetList[s].Value);
     if (sEntry == null) continue;
     byte[] sBytes = E7ReadZipEntryBounded(sEntry, totalBudget);
     E7AppendBounded(sb, "[工作表: " + sName + "]\n", ref truncated);
     using (var shms = new MemoryStream(sBytes, false))
     using (var xr = E7SafeXmlReader(shms)) {
      string cellRef = "", cellType = "", cellVal = "";
      bool inCell = false, inVal = false;
      while (xr.Read()) {
       if (xr.NodeType == XmlNodeType.Element && xr.LocalName == "c") {
        inCell = !xr.IsEmptyElement; inVal = false; cellRef = xr.GetAttribute("r") ?? ""; cellType = xr.GetAttribute("t") ?? ""; cellVal = "";
       } else if (xr.NodeType == XmlNodeType.Element && xr.LocalName == "f" && inCell) {
        hasFormulas = true;
       } else if (xr.NodeType == XmlNodeType.Element && (xr.LocalName == "v" || xr.LocalName == "t") && inCell) {
        inVal = !xr.IsEmptyElement;
       } else if ((xr.NodeType == XmlNodeType.Text || xr.NodeType == XmlNodeType.Whitespace) && inVal) {
        cellVal += xr.Value;
       } else if (xr.NodeType == XmlNodeType.EndElement && (xr.LocalName == "v" || xr.LocalName == "t")) {
        inVal = false;
       } else if (xr.NodeType == XmlNodeType.EndElement && xr.LocalName == "c" && inCell) {
        inCell = false; inVal = false;
        if (cellType == "s") {
         int idx;
         if (int.TryParse(cellVal, out idx) && idx >= 0 && idx < sharedStrings.Count) cellVal = sharedStrings[idx];
        }
        if (!string.IsNullOrEmpty(cellVal)) {
         if (++totalCells > OfficeMaxXlsxCells) { truncated = true; break; }
         if (firstCell == "" && cellRef != "") firstCell = cellRef;
         if (cellRef != "") lastCell = cellRef;
         E7AppendBounded(sb, sName + "!" + cellRef + ": " + cellVal + "\n", ref truncated);
        }
       }
      }
     }
     if (truncated) break;
    }
    provenance["sheetNames"] = sheetNames.ToArray();
    if (firstCell != "" && lastCell != "") provenance["cellRangeSummary"] = firstCell + ":" + lastCell;
    if (hasFormulas) limitations.Add("formulas_not_evaluated");
   } else if (fmt == "pptx") {
    var slides = new List<KeyValuePair<int, ZipArchiveEntry>>();
    var notesMap = new Dictionary<int, ZipArchiveEntry>();
    foreach (var entry in zip.Entries) {
     string norm = entry.FullName.Replace('\\', '/');
     var sm = Regex.Match(norm, @"^ppt/slides/slide(\d+)\.xml$", RegexOptions.IgnoreCase);
     if (sm.Success) { slides.Add(new KeyValuePair<int, ZipArchiveEntry>(int.Parse(sm.Groups[1].Value), entry)); continue; }
     var nm = Regex.Match(norm, @"^ppt/notesSlides/notesSlide(\d+)\.xml$", RegexOptions.IgnoreCase);
     if (nm.Success) notesMap[int.Parse(nm.Groups[1].Value)] = entry;
    }
    E7Require(slides.Count > 0, "ATTACHMENT_DOCUMENT_CORRUPT");
    slides.Sort((a, b) => a.Key.CompareTo(b.Key));
    bool hasNotes = false;
    int rendered = 0;
    foreach (var pair in slides) {
     if (rendered >= OfficeMaxPptxSlides) { truncated = true; break; }
     rendered++;
     byte[] slBytes = E7ReadZipEntryBounded(pair.Value, totalBudget);
     E7AppendBounded(sb, "[幻灯片 " + pair.Key + "]\n", ref truncated);
     using (var slms = new MemoryStream(slBytes, false))
     using (var xr = E7SafeXmlReader(slms)) {
      while (xr.Read()) {
       if (xr.NodeType == XmlNodeType.Element && xr.LocalName == "t") {
        string txt = xr.ReadElementContentAsString();
        if (!string.IsNullOrEmpty(txt)) E7AppendBounded(sb, txt + "\n", ref truncated);
       }
      }
     }
     ZipArchiveEntry noteEntry;
     if (notesMap.TryGetValue(pair.Key, out noteEntry)) {
      byte[] nBytes = E7ReadZipEntryBounded(noteEntry, totalBudget);
      var noteSb = new StringBuilder();
      using (var nms = new MemoryStream(nBytes, false))
      using (var xr = E7SafeXmlReader(nms)) {
       while (xr.Read()) {
        if (xr.NodeType == XmlNodeType.Element && xr.LocalName == "t") {
         string txt = xr.ReadElementContentAsString();
         if (!string.IsNullOrEmpty(txt)) noteSb.Append(txt).Append('\n');
        }
       }
      }
      if (noteSb.Length > 0) {
       hasNotes = true;
       E7AppendBounded(sb, "[演讲者备注 " + pair.Key + "]\n" + noteSb.ToString(), ref truncated);
      }
     }
    }
    provenance["slideCount"] = slides.Count;
    provenance["hasNotes"] = hasNotes;
   }
  }

  if (truncated) limitations.Add("truncated");
  if (limitations.Count > 0) provenance["limitations"] = limitations.ToArray();
  string finalText = sb.ToString().Trim();
  outBytes = Encoding.UTF8.GetBytes(finalText);
  resp["ok"] = true;
  resp["format"] = fmt;
  resp["textEmpty"] = finalText.Length == 0;
  resp["truncated"] = truncated;
  resp["provenance"] = provenance;
 }
}

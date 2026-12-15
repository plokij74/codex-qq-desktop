// E7: Isolated PDF text-layer parser, audio/video container inspector, and
// Windows.Media.Ocr bridge (fail-closed if WinRT OCR or language pack unavailable).
using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;

partial class Launcher {
 const int PdfMaxBytes = 10 * 1024 * 1024;
 const int PdfMaxPages = 50;
 const int MediaMaxBytes = 25 * 1024 * 1024;
 const long MediaMaxDurationMs = 600000L;

 static string E7UnescapePdfLiteral(string raw) {
  var sb = new StringBuilder(raw.Length);
  for (int i = 0; i < raw.Length; i++) {
   char c = raw[i];
   if (c == '\\' && i + 1 < raw.Length) {
    char n = raw[++i];
    if (n == 'n') sb.Append('\n');
    else if (n == 'r') sb.Append('\r');
    else if (n == 't') sb.Append('\t');
    else if (n == '(' || n == ')' || n == '\\') sb.Append(n);
    else if (n >= '0' && n <= '7') {
     int val = n - '0';
     for (int k = 0; k < 2 && i + 1 < raw.Length && raw[i + 1] >= '0' && raw[i + 1] <= '7'; k++) val = val * 8 + (raw[++i] - '0');
     sb.Append((char)val);
    }
   } else {
    sb.Append(c);
   }
  }
  return sb.ToString();
 }

 static string E7ExtractPdfStreamText(string content) {
  var sb = new StringBuilder();
  int pos = 0;
  while (pos < content.Length) {
   int bt = content.IndexOf("BT", pos, StringComparison.Ordinal);
   if (bt < 0) break;
   int et = content.IndexOf("ET", bt + 2, StringComparison.Ordinal);
   if (et < 0) break;
   string block = content.Substring(bt + 2, et - bt - 2);
   // Extract literal strings (...) inside Tj / TJ / ' / "
   int i = 0;
   while (i < block.Length) {
    if (block[i] == '(') {
     int depth = 1;
     int start = ++i;
     while (i < block.Length && depth > 0) {
      if (block[i] == '\\' && i + 1 < block.Length) { i += 2; continue; }
      if (block[i] == '(') depth++;
      else if (block[i] == ')') depth--;
      if (depth > 0) i++;
     }
     string seg = E7UnescapePdfLiteral(block.Substring(start, Math.Max(0, i - start)));
     if (seg.Length > 0) sb.Append(seg);
     i++;
    } else if (block[i] == '<' && i + 1 < block.Length && block[i + 1] != '<') {
     int endHex = block.IndexOf('>', i + 1);
     if (endHex > i + 1) {
      string hex = Regex.Replace(block.Substring(i + 1, endHex - i - 1), @"\s+", "");
      if (hex.Length >= 2 && hex.Length % 2 == 0) {
       byte[] hb = new byte[hex.Length / 2];
       bool ok = true;
       for (int k = 0; k < hb.Length; k++) {
        byte v;
        if (!byte.TryParse(hex.Substring(k * 2, 2), System.Globalization.NumberStyles.HexNumber, null, out v)) { ok = false; break; }
        hb[k] = v;
       }
       if (ok) {
        if (hb.Length >= 2 && hb[0] == 0xFE && hb[1] == 0xFF) sb.Append(Encoding.BigEndianUnicode.GetString(hb, 2, hb.Length - 2));
        else sb.Append(Encoding.UTF8.GetString(hb));
       }
      }
      i = endHex + 1;
     } else { i++; }
    } else { i++; }
   }
   if (sb.Length > 0 && sb[sb.Length - 1] != '\n') sb.Append('\n');
   pos = et + 2;
  }
  return sb.ToString().Trim();
 }

 static void E7ParsePdf(byte[] bytes, Dictionary<string, object> resp, out byte[] outBytes) {
  E7Require(bytes != null && bytes.Length >= 8 && bytes.Length <= PdfMaxBytes, "ATTACHMENT_DOCUMENT_LIMIT");
  E7Require(bytes[0] == '%' && bytes[1] == 'P' && bytes[2] == 'D' && bytes[3] == 'F' && bytes[4] == '-', "ATTACHMENT_DOCUMENT_CORRUPT");
  string latin = Encoding.GetEncoding(28591).GetString(bytes);
  if (Regex.IsMatch(latin, @"/Encrypt\b")) throw new E7Denied("ATTACHMENT_DOCUMENT_ENCRYPTED");
  if (Regex.IsMatch(latin, @"/(JavaScript|JS|OpenAction|Launch|XFA)\b")) throw new E7Denied("ATTACHMENT_DOCUMENT_CORRUPT");
  if (latin.IndexOf("%%EOF", StringComparison.Ordinal) < 0 && latin.IndexOf("endobj", StringComparison.Ordinal) < 0) {
   throw new E7Denied("ATTACHMENT_DOCUMENT_CORRUPT");
  }

  int pageCount = Regex.Matches(latin, @"/Type\s*/Page(?![a-zA-Z])").Count;
  if (pageCount > PdfMaxPages) throw new E7Denied("ATTACHMENT_DOCUMENT_LIMIT");
  bool hasImageXObject = Regex.IsMatch(latin, @"/Subtype\s*/Image\b");

  var sb = new StringBuilder();
  bool truncated = false;
  int streamPage = 0;
  int search = 0;
  while (search < latin.Length) {
   int sIdx = latin.IndexOf("stream", search, StringComparison.Ordinal);
   if (sIdx < 0) break;
   int dictStart = Math.Max(0, sIdx - 512);
   string headerSlice = latin.Substring(dictStart, sIdx - dictStart);
   int dataStart = sIdx + 6;
   if (dataStart < bytes.Length && bytes[dataStart] == '\r') dataStart++;
   if (dataStart < bytes.Length && bytes[dataStart] == '\n') dataStart++;
   int eIdx = latin.IndexOf("endstream", dataStart, StringComparison.Ordinal);
   if (eIdx < 0) throw new E7Denied("ATTACHMENT_DOCUMENT_CORRUPT");
   int dataLen = eIdx - dataStart;
   while (dataLen > 0 && (bytes[dataStart + dataLen - 1] == '\n' || bytes[dataStart + dataLen - 1] == '\r')) dataLen--;
   search = eIdx + 9;
   if (dataLen <= 0 || headerSlice.IndexOf("/Subtype /Image", StringComparison.Ordinal) >= 0) continue;

   string streamText = "";
   if (headerSlice.IndexOf("/FlateDecode", StringComparison.Ordinal) >= 0) {
    try {
     int skip = (dataLen >= 2 && (bytes[dataStart] & 0x0F) == 8) ? 2 : 0;
     using (var cms = new MemoryStream(bytes, dataStart + skip, Math.Max(0, dataLen - skip), false))
     using (var ds = new DeflateStream(cms, CompressionMode.Decompress))
     using (var outMs = new MemoryStream()) {
      byte[] buf = new byte[4096];
      int n, total = 0;
      while ((n = ds.Read(buf, 0, buf.Length)) > 0) {
       total += n;
       if (total > 2 * 1024 * 1024) throw new E7Denied("ATTACHMENT_DOCUMENT_LIMIT");
       outMs.Write(buf, 0, n);
      }
      streamText = Encoding.GetEncoding(28591).GetString(outMs.ToArray());
     }
    } catch (E7Denied) { throw; } catch { continue; }
   } else {
    streamText = Encoding.GetEncoding(28591).GetString(bytes, dataStart, dataLen);
   }

   string extracted = E7ExtractPdfStreamText(streamText);
   if (extracted.Length > 0) {
    streamPage++;
    E7AppendBounded(sb, "[第 " + streamPage + "/" + Math.Max(pageCount, streamPage) + " 页]\n" + extracted + "\n", ref truncated);
   }
  }

  string finalText = sb.ToString().Trim();
  bool scannedSuspected = finalText.Length == 0 && (hasImageXObject || pageCount > 0);
  var limitations = new List<string>();
  if (scannedSuspected) limitations.Add("scanned_page_detected");
  if (truncated) limitations.Add("truncated");
  var provenance = new Dictionary<string, object>();
  if (pageCount > 0) {
   provenance["pageCount"] = pageCount;
   provenance["pageRange"] = "1-" + pageCount;
  }
  if (limitations.Count > 0) provenance["limitations"] = limitations.ToArray();
  outBytes = Encoding.UTF8.GetBytes(finalText);
  resp["ok"] = true;
  resp["format"] = "pdf";
  resp["textEmpty"] = finalText.Length == 0;
  resp["scannedSuspected"] = scannedSuspected;
  resp["truncated"] = truncated;
  resp["provenance"] = provenance;
 }

 static void E7InspectMedia(byte[] bytes, Dictionary<string, object> req, Dictionary<string, object> resp) {
  string fmt = Text(req, "format");
  E7Require(bytes != null && bytes.Length >= 12 && bytes.Length <= MediaMaxBytes, "ATTACHMENT_MEDIA_DURATION_LIMIT");
  long durationMs = -1;
  bool hasAudio = false, hasVideo = false;
  string container = fmt;

  if (fmt == "wav") {
   E7Require(bytes.Length >= 44 && bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F' && bytes[8] == 'W' && bytes[9] == 'A' && bytes[10] == 'V' && bytes[11] == 'E', "ATTACHMENT_MEDIA_UNSUPPORTED");
   int pos = 12;
   uint byteRate = 0, dataSize = 0;
   while (pos + 8 <= bytes.Length) {
    string id = Encoding.ASCII.GetString(bytes, pos, 4);
    uint sz = BitConverter.ToUInt32(bytes, pos + 4);
    if (id == "fmt " && pos + 8 + 16 <= bytes.Length) byteRate = BitConverter.ToUInt32(bytes, pos + 8 + 8);
    else if (id == "data") { dataSize = sz; break; }
    long next = (long)pos + 8 + sz + (sz & 1u);
    if (next <= pos || next > bytes.Length) break;
    pos = (int)next;
   }
   E7Require(byteRate > 0 && dataSize > 0, "ATTACHMENT_DOCUMENT_CORRUPT");
   durationMs = (long)Math.Round((double)dataSize * 1000.0 / byteRate);
   hasAudio = true;
  } else if (fmt == "mp3") {
   int offset = 0;
   if (bytes.Length >= 10 && bytes[0] == 'I' && bytes[1] == 'D' && bytes[2] == '3') {
    int tagSize = ((bytes[6] & 0x7F) << 21) | ((bytes[7] & 0x7F) << 14) | ((bytes[8] & 0x7F) << 7) | (bytes[9] & 0x7F);
    offset = 10 + tagSize;
   }
   E7Require(offset + 4 <= bytes.Length && bytes[offset] == 0xFF && (bytes[offset + 1] & 0xE0) == 0xE0, "ATTACHMENT_MEDIA_UNSUPPORTED");
   int brIndex = (bytes[offset + 2] >> 4) & 0x0F;
   int[] bitrates = new int[] { 0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0 };
   int kbps = bitrates[brIndex];
   E7Require(kbps > 0, "ATTACHMENT_DOCUMENT_CORRUPT");
   long audioBytes = Math.Max(0, bytes.Length - offset);
   durationMs = (audioBytes * 8L) / kbps;
   hasAudio = true;
  } else if (fmt == "mp4" || fmt == "m4a") {
   E7Require(bytes.Length >= 16 && bytes[4] == 'f' && bytes[5] == 't' && bytes[6] == 'y' && bytes[7] == 'p', "ATTACHMENT_MEDIA_UNSUPPORTED");
   string ascii = Encoding.ASCII.GetString(bytes);
   int mvhdIdx = ascii.IndexOf("mvhd", StringComparison.Ordinal);
   E7Require(mvhdIdx >= 4 && mvhdIdx + 24 <= bytes.Length, "ATTACHMENT_DOCUMENT_CORRUPT");
   byte version = bytes[mvhdIdx + 4];
   if (version == 0 && mvhdIdx + 24 <= bytes.Length) {
    uint timescale = ((uint)bytes[mvhdIdx + 16] << 24) | ((uint)bytes[mvhdIdx + 17] << 16) | ((uint)bytes[mvhdIdx + 18] << 8) | bytes[mvhdIdx + 19];
    uint dur = ((uint)bytes[mvhdIdx + 20] << 24) | ((uint)bytes[mvhdIdx + 21] << 16) | ((uint)bytes[mvhdIdx + 22] << 8) | bytes[mvhdIdx + 23];
    E7Require(timescale > 0, "ATTACHMENT_DOCUMENT_CORRUPT");
    durationMs = (long)Math.Round((double)dur * 1000.0 / timescale);
   } else if (version == 1 && mvhdIdx + 36 <= bytes.Length) {
    uint timescale = ((uint)bytes[mvhdIdx + 24] << 24) | ((uint)bytes[mvhdIdx + 25] << 16) | ((uint)bytes[mvhdIdx + 26] << 8) | bytes[mvhdIdx + 27];
    ulong dur = 0;
    for (int k = 0; k < 8; k++) dur = (dur << 8) | bytes[mvhdIdx + 28 + k];
    E7Require(timescale > 0, "ATTACHMENT_DOCUMENT_CORRUPT");
    durationMs = (long)Math.Round((double)dur * 1000.0 / timescale);
   } else {
    throw new E7Denied("ATTACHMENT_DOCUMENT_CORRUPT");
   }
   hasVideo = ascii.IndexOf("vide", StringComparison.Ordinal) >= 0;
   hasAudio = ascii.IndexOf("soun", StringComparison.Ordinal) >= 0 || fmt == "m4a";
  } else if (fmt == "webm") {
   E7Require(bytes[0] == 0x1A && bytes[1] == 0x45 && bytes[2] == 0xDF && bytes[3] == 0xA3, "ATTACHMENT_MEDIA_UNSUPPORTED");
   string head = Encoding.ASCII.GetString(bytes, 0, Math.Min(bytes.Length, 128));
   E7Require(head.IndexOf("webm", StringComparison.OrdinalIgnoreCase) >= 0, "ATTACHMENT_MEDIA_UNSUPPORTED");
   // Find EBML Duration element 0x44 0x89 (0x88 = 8-byte float64, 0x84 = 4-byte float32)
   for (int i = 0; i <= bytes.Length - 11; i++) {
    if (bytes[i] == 0x44 && bytes[i + 1] == 0x89 && bytes[i + 2] == 0x88) {
     byte[] d = new byte[8];
     for (int k = 0; k < 8; k++) d[7 - k] = bytes[i + 3 + k];
     double val = BitConverter.ToDouble(d, 0);
     if (!double.IsNaN(val) && !double.IsInfinity(val) && val >= 0) durationMs = (long)Math.Round(val);
     break;
    }
   }
   E7Require(durationMs >= 0, "ATTACHMENT_DOCUMENT_CORRUPT");
   hasVideo = true;
  } else {
   throw new E7Denied("ATTACHMENT_MEDIA_UNSUPPORTED");
  }

  if (durationMs > MediaMaxDurationMs) throw new E7Denied("ATTACHMENT_MEDIA_DURATION_LIMIT");
  resp["ok"] = true;
  resp["format"] = container;
  resp["durationMs"] = durationMs;
  resp["hasAudio"] = hasAudio;
  resp["hasVideo"] = hasVideo;
  resp["provenance"] = new Dictionary<string, object> {
   { "durationMs", durationMs },
   { "limitations", new string[] { hasVideo ? "keyframes_unavailable" : "transcription_unavailable" } },
  };
 }

 static string[] E7ProbeOcrLanguages() {
  try {
   Type ocrType = Type.GetType("Windows.Media.Ocr.OcrEngine, Windows.Media, ContentType=WindowsRuntime", false);
   if (ocrType == null) return new string[0];
   var prop = ocrType.GetProperty("AvailableRecognizerLanguages");
   if (prop == null) return new string[0];
   var langs = prop.GetValue(null, null) as System.Collections.IEnumerable;
   if (langs == null) return new string[0];
   var tags = new List<string>();
   foreach (object lang in langs) {
    var tagProp = lang.GetType().GetProperty("LanguageTag");
    if (tagProp != null) {
     string tag = Convert.ToString(tagProp.GetValue(lang, null));
     if (!string.IsNullOrEmpty(tag)) tags.Add(tag);
    }
   }
   return tags.ToArray();
  } catch {
   return new string[0];
  }
 }

 static object E7AwaitWinRt(object asyncOp, int timeoutMs) {
  var statusProp = asyncOp.GetType().GetProperty("Status");
  var getResults = asyncOp.GetType().GetMethod("GetResults");
  E7Require(statusProp != null && getResults != null, "ATTACHMENT_OCR_UNAVAILABLE");
  var sw = System.Diagnostics.Stopwatch.StartNew();
  while (true) {
   int status = Convert.ToInt32(statusProp.GetValue(asyncOp, null));
   if (status == 1) return getResults.Invoke(asyncOp, null);
   if (status != 0) throw new E7Denied("ATTACHMENT_OCR_UNAVAILABLE");
   if (sw.ElapsedMilliseconds > timeoutMs) throw new E7Denied("ATTACHMENT_PARSE_TIMEOUT");
   System.Threading.Thread.Sleep(10);
  }
 }

 static void E7RunOcr(byte[] pngBytes, Dictionary<string, object> req, Dictionary<string, object> resp, out byte[] outBytes) {
  E7Require(pngBytes != null && pngBytes.Length >= 24 && pngBytes.Length <= 2 * 1024 * 1024, "ATTACHMENT_IMAGE_INVALID");
  E7Require(pngBytes[0] == 0x89 && pngBytes[1] == 0x50 && pngBytes[2] == 0x4E && pngBytes[3] == 0x47, "ATTACHMENT_IMAGE_INVALID");
  string[] langs = E7ProbeOcrLanguages();
  if (langs.Length == 0) throw new E7Denied("ATTACHMENT_OCR_UNAVAILABLE");
  string requestedLang = Text(req, "language");
  string selectedLang = langs[0];
  if (!string.IsNullOrEmpty(requestedLang)) {
   foreach (string l in langs) {
    if (string.Equals(l, requestedLang, StringComparison.OrdinalIgnoreCase)) { selectedLang = l; break; }
   }
  }
  try {
   Type streamType = Type.GetType("Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage, ContentType=WindowsRuntime", false);
   Type writerType = Type.GetType("Windows.Storage.Streams.DataWriter, Windows.Storage, ContentType=WindowsRuntime", false);
   Type decoderType = Type.GetType("Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType=WindowsRuntime", false);
   Type langType = Type.GetType("Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime", false);
   Type ocrType = Type.GetType("Windows.Media.Ocr.OcrEngine, Windows.Media, ContentType=WindowsRuntime", false);
   E7Require(streamType != null && writerType != null && decoderType != null && langType != null && ocrType != null, "ATTACHMENT_OCR_UNAVAILABLE");

   object memStream = Activator.CreateInstance(streamType);
   try {
    object writer = Activator.CreateInstance(writerType, new object[] { memStream });
    writerType.GetMethod("WriteBytes", new Type[] { typeof(byte[]) }).Invoke(writer, new object[] { pngBytes });
    E7AwaitWinRt(writerType.GetMethod("StoreAsync").Invoke(writer, null), 10000);
    writerType.GetMethod("DetachStream").Invoke(writer, null);
    streamType.GetMethod("Seek").Invoke(memStream, new object[] { 0UL });

    var createAsync = decoderType.GetMethod("CreateAsync", new Type[] { Type.GetType("Windows.Storage.Streams.IRandomAccessStream, Windows.Storage, ContentType=WindowsRuntime", false) });
    E7Require(createAsync != null, "ATTACHMENT_OCR_UNAVAILABLE");
    object decoder = E7AwaitWinRt(createAsync.Invoke(null, new object[] { memStream }), 10000);
    object softBitmap = E7AwaitWinRt(decoder.GetType().GetMethod("GetSoftwareBitmapAsync", Type.EmptyTypes).Invoke(decoder, null), 10000);

    object langObj = Activator.CreateInstance(langType, new object[] { selectedLang });
    object engine = ocrType.GetMethod("TryCreateFromLanguage").Invoke(null, new object[] { langObj });
    E7Require(engine != null, "ATTACHMENT_OCR_UNAVAILABLE");

    object ocrResult = E7AwaitWinRt(engine.GetType().GetMethod("RecognizeAsync").Invoke(engine, new object[] { softBitmap }), 15000);
    string text = Convert.ToString(ocrResult.GetType().GetProperty("Text").GetValue(ocrResult, null)) ?? "";
    text = text.Trim();
    if (text.Length == 0) throw new E7Denied("ATTACHMENT_OCR_EMPTY");

    outBytes = Encoding.UTF8.GetBytes(text);
    resp["ok"] = true;
    resp["format"] = "ocr_png";
    resp["provenance"] = new Dictionary<string, object> {
     { "ocrConfidence", "medium" },
     { "language", selectedLang },
    };
   } finally {
    var disp = memStream as IDisposable;
    if (disp != null) disp.Dispose();
   }
  } catch (E7Denied) { throw; }
  catch (Exception) { throw new E7Denied("ATTACHMENT_OCR_UNAVAILABLE"); }
 }
}

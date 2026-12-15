'use strict';

const schema = require('./message-schema');
const { LIMITS, attachmentError, countCodePoints, sanitizeName } = require('./attachment-contract');
const { E7_LIMITS, E7_MEDIA_KINDS, formatProvenanceHeader } = require('./document-contract');
const { IMAGE_LIMITS, createImageHandle, validateNormalizedPng } = require('./image-contract');
const { getAttachmentRunData } = require('./attachment-preview');
const { parseAtRefs } = require('./at-ref');

function isE7Entry(entry) {
  return entry?.record?.refVersion === 3 || E7_MEDIA_KINDS.includes(entry?.record?.mediaKind) || E7_MEDIA_KINDS.includes(entry?.kind);
}

function validateEntries(entries) {
  if (!Array.isArray(entries) || entries.length > LIMITS.MAX_SELECTION_FILES) throw attachmentError('ATTACHMENT_SELECTION_LIMIT');
  let chars = 0, raw = 0, imageCount = 0, imageBytes = 0, hasE7 = false;
  for (const entry of entries) {
    if (!entry || !entry.record) throw attachmentError();
    if (isE7Entry(entry)) hasE7 = true;
    raw += entry.record.sourceByteLength ?? entry.record.byteLength ?? entry.record.rawByteLength ?? entry.selected?.rawByteLength ?? 0;
    if (entry.kind === 'image') { validateNormalizedPng(entry.imageBytes, entry.record.image); imageCount++; imageBytes += entry.imageBytes.length; continue; }
    if (typeof entry.text !== 'string') throw attachmentError();
    const count = countCodePoints(entry.text);
    if (count > LIMITS.MAX_FILE_TEXT_CODEPOINTS) throw attachmentError('ATTACHMENT_TEXT_LIMIT');
    chars += count;
  }
  if (chars > LIMITS.MAX_SELECTION_TEXT_CODEPOINTS) throw attachmentError('ATTACHMENT_TEXT_LIMIT');
  const maxRaw = hasE7 ? E7_LIMITS.MAX_MEDIA_BYTES * LIMITS.MAX_SELECTION_FILES : LIMITS.MAX_SELECTION_RAW_BYTES;
  if (!Number.isSafeInteger(raw) || raw < 0 || raw > maxRaw) throw attachmentError('ATTACHMENT_SELECTION_LIMIT');
  if (imageCount > IMAGE_LIMITS.MAX_IMAGES || imageBytes > IMAGE_LIMITS.MAX_SELECTION_PNG_BYTES) throw attachmentError('ATTACHMENT_IMAGE_LIMIT');
}
function orderedAttachmentParts(userMessage, userText, entries) {
  const selected = new Map(entries.map(entry => [entry.record.attachmentId, entry])), used = new Set(), result = [];
  const append = entry => { if (used.has(entry.record.attachmentId)) return; used.add(entry.record.attachmentId); result.push({ type: 'attachment_ref', ...entry.ref }); };
  const source = userMessage?.parts?.length ? userMessage.parts : [{ type: 'text', text: userText || '' }];
  for (const part of source) {
    if (part.type === 'attachment_ref') { const entry = selected.get(part.attachmentId); if (entry) append(entry); continue; }
    if (part.type !== 'text') continue;
    const text = String(part.text ?? part.content ?? ''); let offset = 0;
    for (const token of parseAtRefs(text)) {
      const entry = entries.find(value => value.token && value.token.relativePath === token.path.replace(/%20/gi, ' ')
        && (value.token.range?.startLine ?? undefined) === token.startLine
        && (value.token.range?.endLine ?? undefined) === token.endLine && !used.has(value.record.attachmentId));
      if (!entry) continue;
      if (token.index > offset) result.push({ type: 'text', text: text.slice(offset, token.index) });
      append(entry); offset = token.index + token.raw.length;
    }
    if (offset < text.length) result.push({ type: 'text', text: text.slice(offset) });
  }
  for (const entry of entries) append(entry);
  return result;
}
function textBlock(entry) {
  const header = isE7Entry(entry)
    ? formatProvenanceHeader({
      name: entry.record.name,
      mediaKind: entry.record.mediaKind || entry.kind,
      format: entry.record.format,
      provenance: entry.record.provenance || entry.provenance || {},
      truncated: Boolean(entry.selected?.truncated),
    }) + '\n'
    : '';
  return `附件正文（已确认${entry.selected?.truncated ? '，截断选段' : ''}）：${JSON.stringify(sanitizeName(entry.record.name))}\n${header}${entry.text}`;
}
/** Read-only preflight. Without run, images become metadata only; never byte capabilities. */
function buildAttachmentSelectionMessages(messages, entries, { work, run, imageMetadataOnly = false } = {}) {
  validateEntries(entries);
  let reservation;
  try {
    if (work) reservation = work.reserve(LIMITS.MAX_REQUEST_BYTES * 6);
    const result = schema.projectToModelMessagesWithoutStorageTruncation(messages);
    if (!Array.isArray(result) || result.some(message => typeof message.content !== 'string')) throw attachmentError();
    const index = result.map(message => message.role).lastIndexOf('user');
    if (entries.length && index < 0) throw attachmentError();
    // Preserve legacy text-only representation and byte behavior.
    if (!entries.some(entry => entry.kind === 'image')) {
      const blocks = entries.map(textBlock);
      if (blocks.length) result[index] = { ...result[index], content: result[index].content + '\n\n' + blocks.join('\n\n') };
    } else {
      const original = [...messages].reverse().find(message => message?.role === 'user');
      const ordered = orderedAttachmentParts(original, original?.content, entries);
      const content = [];
      for (const part of ordered) {
        if (part.type === 'text') { content.push({ type: 'text', text: part.text }); continue; }
        const entry = entries.find(value => value.record.attachmentId === part.attachmentId);
        if (!entry) throw attachmentError();
        if (entry.kind === 'image') content.push(run ? { type: 'image', image: createImageHandle(run, entry) }
          : imageMetadataOnly ? { type: 'image', image: { ...entry.record.image, mimeType: 'image/png', normalizedByteLength: entry.imageBytes.length } }
            : { type: 'text', text: schema.attachmentMetadataText(entry.ref) });
        else content.push({ type: 'text', text: textBlock(entry) });
      }
      result[index] = { ...result[index], content: run || imageMetadataOnly ? content : content.map(part => part.text).join('\n') };
    }
    const textBytes = result.reduce((n, message) => n + Buffer.byteLength(typeof message.content === 'string' ? message.content : message.content.filter(part => part.type === 'text').map(part => part.text).join(''), 'utf8'), 0);
    if (textBytes > LIMITS.MAX_REQUEST_BYTES) throw attachmentError('ATTACHMENT_TEXT_LIMIT');
    return result;
  } finally { reservation?.release(); }
}
function projectAttachmentRunMessages(messages, run, options = {}) {
  const data = getAttachmentRunData(run);
  if (!data.consumed || data.released || data.invalidated) throw attachmentError();
  const source = Array.isArray(messages) ? messages.slice() : [];
  const index = source.map(message => message?.role).lastIndexOf('user');
  if (index < 0) throw attachmentError();
  source[index] = data.userMessage;
  return buildAttachmentSelectionMessages(source, data.entries, { ...options, run });
}
function attachmentRunSummary(run) {
  const data = getAttachmentRunData(run);
  if (!data.consumed || data.released) throw attachmentError();
  const result = { count: data.entries.length, rawBytes: 0, selectedBytes: 0, selectedChars: 0, truncatedCount: 0 };
  for (const entry of data.entries) {
    result.rawBytes += entry.record.sourceByteLength ?? entry.record.byteLength ?? entry.record.rawByteLength ?? entry.selected.rawByteLength ?? 0;
    if (entry.kind === 'image') {
      result.imageCount = (result.imageCount || 0) + 1;
      result.imageEncodedBytes = (result.imageEncodedBytes || 0) + 4 * Math.ceil(entry.imageBytes.length / 3);
      result.imageContextReserve = (result.imageContextReserve || 0) + IMAGE_LIMITS.CONTEXT_RESERVE_PER_IMAGE;
    } else {
      result.selectedBytes += entry.selected.selectedBytes; result.selectedChars += entry.selected.selectedChars;
      if (entry.selected.truncated) result.truncatedCount++;
      if (isE7Entry(entry)) {
        result.e7Count = (result.e7Count || 0) + 1;
        const kind = entry.record.mediaKind || entry.kind || 'document';
        if (!result.provenanceKinds) result.provenanceKinds = [];
        if (!result.provenanceKinds.includes(kind)) result.provenanceKinds.push(kind);
      }
    }
  }
  const contextLimit = data.ticket?.budget?.contextLimit;
  if (Number.isSafeInteger(contextLimit) && contextLimit > 0) result.contextLimit = contextLimit;
  return Object.freeze(result);
}
module.exports = { buildAttachmentSelectionMessages, projectAttachmentRunMessages, attachmentRunSummary, orderedAttachmentParts };

import { win32 as path } from 'node:path';
import { fileTypeFromBuffer } from 'file-type';
import multer from 'multer';
import { ApiError } from './errors.js';

const maxFileSize = 10 * 1024 * 1024;
const maxCaptionLength = 1024;
const parser = multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8',
  limits: { fileSize: maxFileSize + 1, files: 1, fields: 3, parts: 5, fieldSize: 4097, fieldNameSize: 32 },
}).single('file');

const binaryTypes = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.pdf', 'application/pdf'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
]);
const textTypes = new Map([
  ['.txt', 'text/plain'],
  ['.csv', 'text/csv'],
]);
const fields = new Set(['instanceId', 'to', 'caption']);

export async function parseAttachment(req, res) {
  if (!req.is('multipart/form-data')) {
    throw new ApiError(415, 'unsupported_media_type', 'Send the attachment as multipart/form-data.');
  }

  await new Promise((resolve, reject) => {
    parser(req, res, (error) => {
      if (!error) return resolve();
      if (error.code === 'LIMIT_FILE_SIZE') {
        return reject(new ApiError(413, 'attachment_too_large', 'Keep the file at or below 10 MiB.'));
      }
      if (error.code === 'LIMIT_FIELD_VALUE' && error.field === 'caption') {
        return reject(new ApiError(400, 'invalid_caption', 'Keep the caption at or below 1024 UTF-16 code units.'));
      }
      reject(new ApiError(400, 'invalid_attachment_form', 'Provide one file field and the instanceId, to, and optional caption fields.'));
    });
  });

  if (req.file?.size > maxFileSize) {
    throw new ApiError(413, 'attachment_too_large', 'Keep the file at or below 10 MiB.');
  }
  if (Object.entries(req.body).some(([name, value]) => !fields.has(name) || typeof value !== 'string')) {
    throw new ApiError(400, 'invalid_attachment_form', 'Only one instanceId, to, and optional caption are allowed.');
  }
}

export async function attachmentContent(file, caption) {
  if (!file?.size) {
    throw new ApiError(400, 'attachment_required', 'Upload a nonempty file in the file field.');
  }
  if (caption?.length > maxCaptionLength) {
    throw new ApiError(400, 'invalid_caption', 'Keep the caption at or below 1024 UTF-16 code units.');
  }

  const fileName = path.basename(file.originalname).replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '_').trim();
  const extension = path.extname(fileName).toLowerCase();
  const binaryMime = binaryTypes.get(extension);
  const textMime = textTypes.get(extension);
  if (!binaryMime && !textMime) throw unsupportedAttachment();

  const { buffer } = file;
  let detected;
  try {
    detected = await fileTypeFromBuffer(buffer);
    if (textMime && !detected) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) {
        return { content: { document: buffer, mimetype: textMime, fileName, caption }, fileName };
      }
    }
  } catch {
    throw unsupportedAttachment();
  }
  if (!binaryMime || detected?.mime !== binaryMime) throw unsupportedAttachment();

  const content = binaryMime.startsWith('image/')
    ? { image: buffer, mimetype: binaryMime, caption }
    : { document: buffer, mimetype: binaryMime, fileName, caption };
  return { content, fileName };
}

function unsupportedAttachment() {
  return new ApiError(415, 'unsupported_attachment', 'Use a JPEG, PNG, PDF, DOCX, XLSX, PPTX, UTF-8 TXT, or UTF-8 CSV file with a matching filename extension.');
}

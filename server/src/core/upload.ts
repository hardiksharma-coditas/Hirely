// multer (memory storage) for multipart uploads. Bytes go to storage.save(); never to disk unencrypted.
//   router.post('/candidates', requirePermission('candidates.manage'),
//     upload.fields([{ name: 'photo', maxCount: 1 }, { name: 'idDocument', maxCount: 1 }]), handler);
// Oversize → 413 FILE_TOO_LARGE (error middleware). Per-kind limits are re-checked by storage.save().
import multer from 'multer';
import { MAX_UPLOAD_BYTES } from './fileTypes';

export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 4, fields: 50 },
});

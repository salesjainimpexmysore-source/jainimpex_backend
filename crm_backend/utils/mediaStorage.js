import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import ImageKit from 'imagekit';
import { v2 as cloudinary } from 'cloudinary';

let imageKitClient = null;
let cloudinaryConfigured = false;

export const isImageKitConfigured = () => {
  return Boolean(
    process.env.IMAGEKIT_PUBLIC_KEY &&
      process.env.IMAGEKIT_PRIVATE_KEY &&
      process.env.IMAGEKIT_URL_ENDPOINT
  );
};

export const isCloudinaryConfigured = () => {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
  );
};

const getImageKit = () => {
  if (!isImageKitConfigured()) return null;
  if (!imageKitClient) {
    imageKitClient = new ImageKit({
      publicKey: process.env.IMAGEKIT_PUBLIC_KEY,
      privateKey: process.env.IMAGEKIT_PRIVATE_KEY,
      urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT,
    });
  }
  return imageKitClient;
};

const ensureCloudinary = () => {
  if (!isCloudinaryConfigured()) return false;
  if (!cloudinaryConfigured) {
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
      secure: true,
    });
    cloudinaryConfigured = true;
  }
  return true;
};

const readInputBuffer = async (file) => {
  if (file.buffer) return file.buffer;
  if (file.path && fs.existsSync(file.path)) {
    return fs.promises.readFile(file.path);
  }
  throw new Error('Uploaded file has neither buffer nor disk path');
};

const cleanupTempFile = async (file) => {
  if (file?.path && fs.existsSync(file.path)) {
    try {
      await fs.promises.unlink(file.path);
    } catch {
      // Ignore cleanup errors
    }
  }
};

/**
 * Convert an image buffer/file to WebP using sharp.
 * Auto-orients using EXIF metadata and resizes inside maxWidth x maxHeight.
 */
export const convertToWebPBuffer = async (
  file,
  { maxWidth = 1080, maxHeight = 1080, quality = 80 } = {}
) => {
  const inputBuffer = await readInputBuffer(file);
  return sharp(inputBuffer)
    .rotate()
    .resize(maxWidth, maxHeight, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality, effort: 4 })
    .toBuffer();
};

/**
 * Save a buffer to local disk as a fallback when cloud credentials are not configured yet.
 */
const saveLocalFallback = async (buffer, localRelDir, baseName, ext) => {
  const targetDir = path.join(process.cwd(), 'uploads', localRelDir);
  await fs.promises.mkdir(targetDir, { recursive: true });
  const fileName = `${baseName}-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`;
  const fullPath = path.join(targetDir, fileName);
  await fs.promises.writeFile(fullPath, buffer);
  const relPath = localRelDir ? `/uploads/${localRelDir}/${fileName}` : `/uploads/${fileName}`;
  return {
    url: relPath.replace(/\\/g, '/'),
    fileName,
    provider: 'local',
    isCloud: false,
  };
};

/**
 * Upload Product Master image (WebP) -> ImageKit.io (falls back to local WebP if env not set).
 */
export const uploadProductImageToImageKit = async (
  file,
  { folder = '/jainimpex/products', maxWidth = 1200, maxHeight = 1200, quality = 82 } = {}
) => {
  const webpBuffer = await convertToWebPBuffer(file, { maxWidth, maxHeight, quality });
  const baseName = path.parse(file.originalname || 'product').name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const fileName = `${baseName}-${Date.now()}.webp`;

  const ik = getImageKit();
  if (ik) {
    try {
      const result = await ik.upload({
        file: webpBuffer,
        fileName,
        folder,
        useUniqueFileName: true,
      });
      await cleanupTempFile(file);
      return {
        url: result.url,
        fileId: result.fileId,
        fileName: result.name,
        provider: 'imagekit',
        isCloud: true,
      };
    } catch (err) {
      console.error('❌ ImageKit upload failed, falling back to local WebP:', err.message);
    }
  }

  const localResult = await saveLocalFallback(webpBuffer, 'products', baseName, '.webp');
  await cleanupTempFile(file);
  return localResult;
};

/**
 * Upload internal/operations media -> Cloudinary (auto-converts images to WebP).
 * Non-image files (e.g. PDFs/docs) are uploaded as raw assets without WebP conversion.
 */
export const uploadToCloudinary = async (
  file,
  {
    folder = 'general',
    localDir = '',
    maxWidth = 1080,
    maxHeight = 1080,
    quality = 78,
  } = {}
) => {
  const isImage = Boolean(file?.mimetype && file.mimetype.startsWith('image/'));
  const baseName = path
    .parse(file.originalname || file.fieldname || 'file')
    .name.replace(/[^a-zA-Z0-9_-]/g, '_');

  let uploadBuffer;
  let ext;
  if (isImage) {
    uploadBuffer = await convertToWebPBuffer(file, { maxWidth, maxHeight, quality });
    ext = '.webp';
  } else {
    uploadBuffer = await readInputBuffer(file);
    ext = path.extname(file.originalname || '') || '.bin';
  }

  if (ensureCloudinary()) {
    try {
      const cloudFolder = `jainimpex/${folder}`.replace(/\/+/g, '/');
      const result = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            folder: cloudFolder,
            resource_type: isImage ? 'image' : 'raw',
            format: isImage ? 'webp' : undefined,
            use_filename: false,
            unique_filename: true,
          },
          (error, res) => {
            if (error) return reject(error);
            resolve(res);
          }
        );
        stream.end(uploadBuffer);
      });

      await cleanupTempFile(file);
      return {
        url: result.secure_url,
        publicId: result.public_id,
        provider: 'cloudinary',
        isCloud: true,
      };
    } catch (err) {
      console.error(`❌ Cloudinary upload failed (${folder}), falling back to local:`, err.message);
    }
  }

  const localResult = await saveLocalFallback(uploadBuffer, localDir || folder, baseName, ext);
  await cleanupTempFile(file);
  return localResult;
};

/**
 * Extract Cloudinary public_id from a secure_url.
 * Example: https://res.cloudinary.com/demo/image/upload/v1700000/jainimpex/se_selfies/abc.webp
 * -> jainimpex/se_selfies/abc
 */
export const extractCloudinaryPublicId = (url) => {
  if (!url || typeof url !== 'string' || !url.includes('res.cloudinary.com')) {
    return null;
  }
  const match = url.match(/\/upload\/(?:v\d+\/)?(.+?)(?:\.[a-zA-Z0-9]+)?$/);
  return match ? match[1] : null;
};

/**
 * Delete one or more Cloudinary image assets by public_id (used by 60-day selfie cleanup cron).
 */
export const deleteFromCloudinaryBatch = async (publicIds = []) => {
  const validIds = [...new Set(publicIds.filter(Boolean))];
  if (validIds.length === 0) return { deleted: 0 };
  if (!ensureCloudinary()) return { deleted: 0, skipped: 'not_configured' };

  let deleted = 0;
  // Cloudinary Admin API accepts up to 100 public_ids per call
  for (let i = 0; i < validIds.length; i += 100) {
    const chunk = validIds.slice(i, i + 100);
    const res = await cloudinary.api.delete_resources(chunk, { resource_type: 'image' });
    if (res?.deleted) {
      deleted += Object.values(res.deleted).filter((v) => v === 'deleted').length;
    }
  }
  return { deleted };
};

/**
 * Delete ImageKit.io files by their full URLs (used when product images are removed or product is deleted).
 * Also cleans up legacy local /uploads/... files if passed.
 */
export const deleteImageKitUrls = async (urls = []) => {
  const uniqueUrls = [...new Set((urls || []).filter((u) => typeof u === 'string' && u.trim()))];
  if (uniqueUrls.length === 0) return { deleted: 0 };

  const ik = getImageKit();
  let deleted = 0;

  for (const rawUrl of uniqueUrls) {
    const cleanUrl = rawUrl.split('?')[0];
    if (cleanUrl.includes('ik.imagekit.io') && ik) {
      try {
        const fileName = path.basename(cleanUrl);
        if (!fileName) continue;
        const matches = await ik.listFiles({ name: fileName, limit: 10 });
        const target = Array.isArray(matches)
          ? matches.find((f) => f.url && f.url.split('?')[0] === cleanUrl) ||
            matches.find((f) => f.name === fileName)
          : null;
        if (target?.fileId) {
          await ik.deleteFile(target.fileId);
          deleted++;
        }
      } catch (err) {
        console.warn(`⚠️ ImageKit delete failed for ${cleanUrl}:`, err.message);
      }
    } else if (cleanUrl.startsWith('/uploads/')) {
      try {
        const localPath = path.join(process.cwd(), cleanUrl);
        if (fs.existsSync(localPath)) {
          await fs.promises.unlink(localPath);
          deleted++;
        }
      } catch {
        // Ignore local unlink failure
      }
    }
  }

  return { deleted };
};

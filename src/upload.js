import path from 'node:path';
import { Client } from 'minio';

const CONTENT_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

/** MinIO client from .env (credentials are never stored in config.json or git). */
export function createMinioClient() {
  const required = ['MINIO_ENDPOINT', 'MINIO_PORT', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY'];
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length) throw new Error(`Missing in .env: ${missing.join(', ')} (see .env.example)`);

  return new Client({
    endPoint: process.env.MINIO_ENDPOINT,
    port: Number(process.env.MINIO_PORT),
    useSSL: process.env.MINIO_USE_SSL === 'true',
    accessKey: process.env.MINIO_ACCESS_KEY,
    secretKey: process.env.MINIO_SECRET_KEY,
  });
}

export async function ensureBucket(client, bucket) {
  if (!(await client.bucketExists(bucket))) await client.makeBucket(bucket);
}

/** e.g. generations/mercedes/c-class/c-class-w205.png (slugs come from the database). */
export function objectKeyFor(car, minio, filePath) {
  const fileName = car.generation_slug + path.extname(filePath).toLowerCase();
  return [minio.prefix, car.make_slug, car.model_slug, fileName].filter(Boolean).join('/');
}

export async function uploadImage(client, bucket, objectKey, filePath) {
  const contentType = CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  await client.fPutObject(bucket, objectKey, filePath, { 'Content-Type': contentType });
}

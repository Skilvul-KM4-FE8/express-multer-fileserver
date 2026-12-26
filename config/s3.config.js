const { S3Client, HeadBucketCommand, CreateBucketCommand } = require("@aws-sdk/client-s3");

// S3-compatible storage (Cloudflare R2, MinIO, AWS S3) — opt-in.
// Tanpa keempat env ini, semua operasi tetap di disk lokal (storage/uploads).
const required = ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"];
const configured = required.every((key) => process.env[key]);

const client = configured
  ? new S3Client({
      endpoint: process.env.S3_ENDPOINT,
      region: process.env.S3_REGION || "auto",
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY_ID,
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
      },
      forcePathStyle: true,
    })
  : null;

const bucket = process.env.S3_BUCKET;

// Prefix key di bucket = path URL publik, default "storage/uploads"
// (https://<domain>/storage/uploads/<filename> → key storage/uploads/<filename>).
const prefix = (process.env.S3_PREFIX ?? "storage/uploads").replace(/^\/+|\/+$/g, "");
const keyFor = (filename) => (prefix ? `${prefix}/${filename}` : filename);

// Bikin bucket kalau belum ada. Idempotent: dipanggil server start & script upload.
async function ensureBucket() {
  if (!client) return false;
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return true;
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status !== 404 && err?.name !== "NotFound" && err?.name !== "NoSuchBucket") throw err;
  }
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  } catch (err) {
    if (err?.$metadata?.httpStatusCode !== 409) throw err; // 409 = sudah ada
  }
  return true;
}

module.exports = {
  enabled: Boolean(client),
  client,
  bucket,
  prefix,
  keyFor,
  ensureBucket,
};

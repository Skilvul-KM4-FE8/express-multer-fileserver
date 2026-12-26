require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { PutObjectCommand, HeadObjectCommand, ListObjectsV2Command } = require("@aws-sdk/client-s3");
const s3 = require("../config/s3.config");

// Bulk upload semua file di folder (rekursif) ke bucket S3/MinIO.
// Key = nama file (flat, sama seperti upload multer) supaya URL
// /storage/uploads/<filename> tetap bisa melayani file dari bucket.
// Pakai: bun scripts/s3-upload.js <folder> [prefix]

const CONTENT_TYPES = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".txt": "text/plain",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Error sementara (network/5xx) di-retry; 4xx tidak.
async function withRetry(fn, attempts = 3) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const status = err?.$metadata?.httpStatusCode;
      const retryable = !status || status >= 500;
      if (!retryable || i >= attempts - 1) throw err;
      await sleep(500 * (i + 1));
    }
  }
}

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
}

async function main() {
  const [srcArg, prefixArg] = process.argv.slice(2);
  if (!srcArg) {
    console.error("Pakai: bun scripts/s3-upload.js <folder> [prefix] (default prefix: S3_PREFIX / storage/uploads)");
    process.exit(1);
  }
  if (!s3.enabled) {
    console.error("S3 belum dikonfigurasi. Isi S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY di .env");
    process.exit(1);
  }

  const srcRoot = path.resolve(srcArg);
  if (!fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) {
    console.error(`Folder tidak ditemukan: ${srcRoot}`);
    process.exit(1);
  }

  await s3.ensureBucket();

  const files = [];
  walk(srcRoot, files);

  // Key flat: dua file bernama sama di subfolder berbeda akan saling timpa.
  const seen = new Map();
  for (const file of files) {
    const name = path.basename(file);
    if (seen.has(name)) {
      console.error(`Nama duplikat: ${seen.get(name)} dan ${file} (keduanya "${name}")`);
      process.exit(1);
    }
    seen.set(name, file);
  }

  // Prefix default samakan dengan key app (URL /storage/uploads/<filename>).
  const cleanPrefix = (prefixArg ?? s3.prefix ?? "").replace(/^\/+|\/+$/g, "");
  const toKey = (name) => (cleanPrefix ? `${cleanPrefix}/${name}` : name);

  let uploaded = 0;
  let skipped = 0;
  let failed = 0;

  for (const file of files) {
    const name = path.basename(file);
    const key = toKey(name);
    const size = fs.statSync(file).size;

    try {
      const existing = await withRetry(() =>
        s3.client
          .send(new HeadObjectCommand({ Bucket: s3.bucket, Key: key }))
          .catch((err) => {
            const status = err?.$metadata?.httpStatusCode;
            if (status === 404 || err?.name === "NotFound" || err?.name === "NoSuchKey") return null;
            throw err;
          })
      );
      if (existing && existing.ContentLength === size) {
        skipped++;
        continue;
      }

      await withRetry(() =>
        s3.client.send(
          new PutObjectCommand({
            Bucket: s3.bucket,
            Key: key,
            Body: fs.createReadStream(file),
            ContentLength: size,
            ContentType: CONTENT_TYPES[path.extname(name).toLowerCase()] || "application/octet-stream",
          })
        )
      );
      uploaded++;
      console.log(`ok  ${key} (${size} B)`);
    } catch (err) {
      failed++;
      console.error(`gagal ${key}: ${err.message}`);
    }
  }

  // Verifikasi: baca ulang isi bucket, pastikan semua file lokal ada dengan ukuran sama.
  const remote = new Map();
  let token;
  do {
    const page = await s3.client.send(
      new ListObjectsV2Command({ Bucket: s3.bucket, Prefix: cleanPrefix ? `${cleanPrefix}/` : undefined, ContinuationToken: token })
    );
    for (const item of page.Contents || []) remote.set(item.Key, item.Size);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);

  const missing = files
    .map((file) => ({ key: toKey(path.basename(file)), size: fs.statSync(file).size }))
    .filter(({ key, size }) => remote.get(key) !== size);

  console.log(`Selesai: ${uploaded} upload, ${skipped} skip (sudah ada), ${failed} gagal, total ${files.length}`);
  if (missing.length) {
    console.error(`Tidak masuk bucket (${missing.length}):`);
    for (const { key } of missing) console.error(`  - ${key}`);
    process.exit(1);
  }
  console.log(`Terverifikasi di bucket "${s3.bucket}" (prefix "${cleanPrefix || "-"}"): ${files.length}/${files.length} file`);
  if (failed) process.exit(1);
}

main();

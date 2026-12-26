const path = require("path");
const {
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
} = require("@aws-sdk/client-s3");
const prisma = require("../config/prisma");
const s3 = require("../config/s3.config");

const DAY_MS = 24 * 60 * 60 * 1000;

// Tracking tidak boleh menggagalkan upload/download: DB error hanya di-log.
// ponytail: fire-and-forget, kalau butuh audit kuat ganti ke await + retry queue.
const track = (promise) =>
  promise.catch((err) => console.error("[track]", err.message));

const isNotFound = (err) =>
  err?.name === "NoSuchKey" || err?.name === "NotFound" || err?.$metadata?.httpStatusCode === 404;

class FileService {
  // Tolak nama yang bisa keluar dari root bucket (path traversal).
  safeName(filename) {
    return typeof filename === "string" && filename && path.basename(filename) === filename
      ? filename
      : null;
  }

  // Nama file sama dengan key di bucket, dipakai URL /storage/uploads/<filename>.
  static makeFilename(file) {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    return file.fieldname + "-" + uniqueSuffix + path.extname(file.originalname);
  }

  async saveFile(file) {
    if (!s3.enabled) throw new Error("S3 belum dikonfigurasi");
    const filename = FileService.makeFilename(file);

    await s3.client.send(
      new PutObjectCommand({
        Bucket: s3.bucket,
        Key: s3.keyFor(filename),
        Body: file.buffer,
        ContentType: file.mimetype,
      })
    );
    return { filename, storage: "s3" };
  }

  async getFile(filename) {
    const name = this.safeName(filename);
    if (!name || !s3.enabled) return null;

    try {
      const object = await s3.client.send(
        new GetObjectCommand({ Bucket: s3.bucket, Key: s3.keyFor(name) })
      );
      return {
        stream: object.Body,
        size: object.ContentLength,
        mimetype: object.ContentType,
        storage: "s3",
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async remoteExists(filename) {
    if (!s3.enabled) return false;
    try {
      await s3.client.send(
        new HeadObjectCommand({ Bucket: s3.bucket, Key: s3.keyFor(filename) })
      );
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  async deleteFile(filename) {
    const name = this.safeName(filename);
    if (!name) return false;
    if (!(await this.remoteExists(name))) return false;

    await s3.client.send(
      new DeleteObjectCommand({ Bucket: s3.bucket, Key: s3.keyFor(name) })
    );

    // Tunggu row DB ikut terhapus supaya state langsung konsisten.
    await prisma.fileRecord
      .deleteMany({ where: { filename: name } })
      .catch((err) => console.error("[track]", err.message));
    return true;
  }

  // Semua objek di bucket (paginasi), dipakai listFiles() dan stats().
  async listRemote() {
    if (!s3.enabled) return [];

    const objects = [];
    let token;
    do {
      const page = await s3.client.send(
        new ListObjectsV2Command({
          Bucket: s3.bucket,
          Prefix: s3.prefix ? `${s3.prefix}/` : undefined,
          ContinuationToken: token,
        })
      );
      for (const item of page.Contents || []) {
        if (!item.Key || item.Key.endsWith("/")) continue; // folder marker, bukan file
        // Key lengkap = <prefix>/<filename>; API memakai nama file saja.
        const filename = s3.prefix ? item.Key.slice(s3.prefix.length + 1) : item.Key;
        if (filename.includes("/")) continue; // objek di subfolder lain, bukan dari app
        objects.push({
          filename,
          size: item.Size ?? 0,
          uploadedAt: item.LastModified ?? null,
        });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);

    return objects;
  }

  async listFiles() {
    return (await this.listRemote()).map((object) => object.filename);
  }

  recordUpload(file) {
    return track(
      prisma.fileRecord.upsert({
        where: { filename: file.filename },
        create: {
          filename: file.filename,
          originalName: file.originalname,
          mimetype: file.mimetype,
          size: file.size,
        },
        update: { originalName: file.originalname, mimetype: file.mimetype, size: file.size },
      })
    );
  }

  recordAccess(filename, knownSize) {
    const size = knownSize ?? 0;
    const now = new Date();
    return track(
      prisma.fileRecord.upsert({
        where: { filename },
        create: { filename, size, lastAccessedAt: now, accessCount: 1 },
        update: { lastAccessedAt: now, accessCount: { increment: 1 } },
      })
    );
  }

  // Bucket = sumber kebenaran daftar file; DB hanya metadata akses.
  async listAssets() {
    const assets = new Map();
    for (const object of await this.listRemote()) {
      assets.set(object.filename, {
        size: object.size,
        uploadedAt: object.uploadedAt ?? new Date(),
      });
    }
    return assets;
  }

  async recordsFor(names) {
    if (!names.length) return new Map();
    const records = await prisma.fileRecord.findMany({
      where: { filename: { in: names } },
    });
    return new Map(records.map((r) => [r.filename, r]));
  }

  // Objek yang tidak disentuh selama `days`. Objek tanpa row DB (mis. diupload
  // lewat script) tidak dianggap stale supaya tidak ikut terhapus.
  // ponytail: akses = lastAccessedAt, fallback createdAt/mtime; tanpa audit per-user.
  async listStale(days = 60) {
    const assets = await this.listAssets();
    const byName = await this.recordsFor([...assets.keys()]);
    const cutoff = Date.now() - days * DAY_MS;

    return [...assets.entries()]
      .filter(([filename, asset]) => {
        const rec = byName.get(filename);
        if (!rec) return false;
        const lastSeen = rec.lastAccessedAt ?? rec.createdAt ?? asset.uploadedAt;
        return new Date(lastSeen).getTime() < cutoff;
      })
      .map(([filename]) => filename);
  }

  async stats(days = 60) {
    const assets = await this.listAssets();
    const byName = await this.recordsFor([...assets.keys()]);
    const cutoff = new Date(Date.now() - days * DAY_MS);

    const files = [...assets.keys()].map((filename) => {
      const asset = assets.get(filename);
      const rec = byName.get(filename);
      const lastAccessedAt = rec?.lastAccessedAt ?? null;
      return {
        filename,
        size: asset.size,
        uploadedAt: (rec?.createdAt ?? asset.uploadedAt).toISOString(),
        lastAccessedAt: lastAccessedAt ? lastAccessedAt.toISOString() : null,
        accessCount: rec?.accessCount ?? 0,
        unused: !lastAccessedAt || lastAccessedAt < cutoff,
      };
    });

    files.sort(
      (a, b) =>
        Number(b.unused) - Number(a.unused) ||
        (a.lastAccessedAt ?? "").localeCompare(b.lastAccessedAt ?? "")
    );

    const unused = files.filter((f) => f.unused);
    return {
      days,
      summary: {
        totalFiles: files.length,
        totalSize: files.reduce((s, f) => s + f.size, 0),
        unusedFiles: unused.length,
        unusedSize: unused.reduce((s, f) => s + f.size, 0),
        neverAccessed: files.filter((f) => f.accessCount === 0).length,
      },
      files,
    };
  }
}

module.exports = new FileService();

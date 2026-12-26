# express-multer-fileserver

File server berbasis Express 5 + Multer (memory) dengan storage **bucket S3 self-hosted (RustFS)**. File tidak disimpan di disk: upload masuk bucket, download diproxy dari bucket.

> Dokumentasi integrasi lengkap (endpoint, contoh fetch/axios, batasan, jebakan): [`docs/README.md`](docs/README.md)

- Domain produksi: `https://file.santosatechid.cloud`
- Prefix file publik: `/storage/uploads/<filename>` (= key object di bucket)
- Port app: `6969` (env `PORT`)
- Dashboard: `5173` (dev) / `4173` (preview)

## Fitur

- Upload file via API (`POST /api/upload`, 1 file per request, maks 5MB, whitelist ekstensi)
- List, download, hapus, dan statistik pemakaian file
- URL file stabil: `PUBLIC_BASE_URL` + `/storage/uploads/<filename>`
- Serve file inline lewat `GET /storage/uploads/:filename` (content-type asli)
- Tracking akses di Postgres lewat Prisma (`file_records`)
- Dashboard pemakaian file (Vite + Vanilla JS)
- Bulk upload folder lokal ke bucket (script Bun atau service docker)
- Cleanup otomatis **dimatikan** — file tidak pernah dihapus otomatis

## Stack

- Node 20+ (runtime container) / Bun (dev + script)
- Express 5, Multer (memoryStorage), Morgan, CORS
- `@aws-sdk/client-s3` → RustFS (S3-compatible), kompatibel Cloudflare R2 / AWS S3
- Prisma 6 + Postgres 16 (service `postgres` di docker-compose)
- Docker Compose: `app`, `dashboard`, `postgres`, `rustfs`, `s3-upload` (one-shot)

## Struktur

```
app.js                       Express app: CORS, static bucket route, docs, error handler
server.js                    Start HTTP server, buat bucket S3 saat start (retry)
config/
  multer.config.js           memoryStorage, limit 5MB, whitelist ekstensi
  prisma.js                  PrismaClient singleton
  s3.config.js               S3Client, bucket, S3_PREFIX, ensureBucket()
controllers/upload.controller.js  Handler upload/get/stats/list/delete
services/file.service.js     Semua operasi bucket + tracking DB
services/cleanup.service.js  Kode cleanup lama (tidak dipanggil lagi)
middlewares/error.middleware.js   Error handler (multer size, ekstensi, 500)
routes/upload.route.js       Definisi endpoint /api/*
scripts/s3-upload.js         Bulk upload folder ke bucket + verifikasi
prisma/schema.prisma         Model FileRecord
docs/                        README integrasi + Scalar UI + openapi.json
dashboard/                   Dashboard pemakaian file (Vite)
rustfs-data/                 Data bucket (bind mount, gitignored)
storage/uploads/             Folder lama, tidak dibaca app lagi
```

## Endpoint

| Method | Path | Fungsi |
|---|---|---|
| POST | `/api/upload` | Upload file (form-data `file`) |
| GET | `/api/files` | List nama file di bucket |
| GET | `/api/files/:filename` | Download (attachment) |
| DELETE | `/api/files/:filename` | Hapus file dari bucket |
| GET | `/api/stats?days=60` | Statistik pemakaian file |
| GET | `/api/health` | Health check |
| GET | `/storage/uploads/:filename` | Serve file inline (dari bucket) |
| GET | `/api/docs` | Scalar UI |
| GET | `/api/openapi.json` | OpenAPI spec |

## Environment (`.env`)

```bash
PORT="6969"
POSTGRES_USER=fileserver
POSTGRES_PASSWORD=fileserver
POSTGRES_DB=fileserver
DATABASE_URL=postgresql://fileserver:fileserver@localhost:5433/fileserver  # host; container di-override ke @postgres:5432
PUBLIC_BASE_URL=https://file.santosatechid.cloud  # basis fileUrl
S3_ENDPOINT=http://localhost:9000        # dari host; container di-override ke http://rustfs:9000
S3_BUCKET=fileserver
S3_REGION=us-east-1
S3_ACCESS_KEY_ID=minioadmin
S3_SECRET_ACCESS_KEY=minioadmin123
S3_PREFIX=storage/uploads                # default storage/uploads
```

Tanpa `S3_*` upload ditolak (`S3 belum dikonfigurasi`) — tidak ada fallback disk.

## Jalankan (dev, dari host)

```bash
bun install
docker compose up -d postgres rustfs   # Postgres :5433 (host) + bucket S3 :9000 (console :9001)
bunx prisma db push                    # bikin tabel file_records
bun run dev                            # API :6969
bun run dev:dashboard    # dashboard :5173
```

## Jalankan (Docker Compose)

```bash
docker compose up -d --build
# API :6969, dashboard :5173, RustFS :9000 (S3) / :9001 (console)
```

Production:

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

Service:

- `postgres` — Postgres 16, port host `5433:5432`, volume `postgres_data`, healthcheck `pg_isready`
- `app` — API, `S3_ENDPOINT=http://rustfs:9000`, `DATABASE_URL=...@postgres:5432`, jalankan `prisma db push` saat start, tunggu `postgres` healthy + `rustfs`, buat bucket otomatis
- `dashboard` — Vite preview, proxy `/api` ke app
- `rustfs` — S3 self-hosted (`RUSTFS_ACCESS_KEY`/`RUSTFS_SECRET_KEY` dari env `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY`), data di volume `rustfs_data` (edit lokal: bind `./rustfs-data`)
- `s3-upload` — one-shot, profile `tools`, tidak jalan saat `up`

## Bulk upload folder ke bucket

Semua file di folder (rekursif, key flat = nama file di bawah prefix) masuk bucket, skip seperti bila ukuran sama, retry 3x, lalu diverifikasi ulang (gagal exit 1 bila ada yang tidak masuk).

Dari host:

```bash
bun run s3:upload /path/ke/folder
# atau dari folder lama:
bun run s3:upload storage/uploads
```

Lewat docker (folder repo di-mount read-only di `/host`):

```bash
docker compose run --rm s3-upload /host/storage/uploads
# argumen kedua opsional untuk override prefix:
docker compose run --rm s3-upload /host/storage/uploads storage/uploads
```

Perilaku:

- Key = `<S3_PREFIX>/<filename>` (default `storage/uploads/<filename>`), sama dengan path URL publik.
- Prefix argumen script menimpa `S3_PREFIX`.
- Nama file sama di dua subfolder berbeda → script berhenti dengan error (hindari saling timpa).
- Tidak kena limit 5MB multer (streaming).
- Bucket dibuat otomatis bila belum ada.

## Storage: bucket

| Aksi | Implementasi |
|---|---|
| Upload | `PutObject` ke key `<S3_PREFIX>/<filename>` |
| List / stats | `ListObjectsV2` dengan prefix, nama file di-return tanpa prefix |
| Download | `GetObject` diproxy lewat server di `/storage/uploads/<filename>` |
| Hapus | `DeleteObject` + hapus row `file_records` |

- File lama di `storage/uploads/` tidak lagi dibaca app — pindahkan dengan perintah bulk upload di atas.
- Path traversal ditolak (`../` → `404`).

## Cleanup

Dimatikan: `server.js` tidak memanggil `startCleanupSchedule()`. File hanya terhapus lewat `DELETE /api/files/:filename`. Kode tetap ada di `services/cleanup.service.js`.

## Dashboard pemakaian file

Vite + Vanilla JS, data dari `GET /api/stats?days=60`. Metrik akses disimpan di Postgres lewat Prisma (`file_records`).

```bash
bun run dev:dashboard
bun run build:dashboard
```

Yang ditandai **tidak terpakai** = tidak pernah diakses dalam N hari terakhir — kandidat hapus.

## Cara upload (manual)

```bash
curl -F "file=@invoice.pdf" https://file.santosatechid.cloud/api/upload
```

Respons:

```json
{
  "success": true,
  "message": "File berhasil diunggah",
  "data": {
    "filename": "file-1798296388356-222674469.pdf",
    "originalname": "invoice.pdf",
    "mimetype": "application/pdf",
    "size": 12345,
    "storage": "s3",
    "path": null,
    "createdAt": "2026-12-26T14:46:28.394Z"
  },
  "fileUrl": "https://file.santosatechid.cloud/storage/uploads/file-1798296388356-222674469.pdf"
}
```

Atau lewat Insomnia / Postman: method `POST`, URL `https://file.santosatechid.cloud/api/upload`, body Multipart Form dengan key `file`.

## Catatan

- `.env` tidak di-commit (gitignored) — salin nilainya di server.
- Tanpa auth / rate limit; taruh di belakang reverse proxy (nginx) yang terminasi TLS dan teruskan `Host`.
- `docs/README.md` memuat detail integrasi, contoh kode klien, batasan, dan jebakan.

## Author

alfitosantosa

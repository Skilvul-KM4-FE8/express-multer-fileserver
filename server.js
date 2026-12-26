require("dotenv").config();
const app = require("./app");
const http = require("http");
const fs = require("fs");
const path = require("path");
const s3 = require("./config/s3.config");

// Pastikan direktori upload ada
const uploadDir = path.join(__dirname, "storage/uploads");
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Docker --env-file menyimpan tanda kutip apa adanya; parseInt menjaga PORT tetap angka.
const port = Number.parseInt(process.env.PORT, 10) || 6969;
const server = http.createServer(app);

// Bucket S3 self-hosted mungkin belum siap saat container baru start: retry sebentar.
async function ensureBucketWithRetry(attempts = 10) {
  if (!s3.enabled) return;
  for (let i = 0; i < attempts; i++) {
    try {
      await s3.ensureBucket();
      console.log(`[s3] bucket siap: ${s3.bucket}`);
      return;
    } catch (err) {
      if (i === attempts - 1) console.error("[s3] gagal siapkan bucket:", err.message);
      else await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

server.listen(port, () => {
  console.log(`Server berjalan di port ${port}`);
  ensureBucketWithRetry();
});

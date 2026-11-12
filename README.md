# DLMM Exit Agent

Agent otomatis untuk **exit posisi DLMM Meteora** di Solana. Begitu RSI(2) + Bollinger Band nyentuh threshold, agent langsung cairin semua posisi — claim fee, remove liquidity, close position.

---

## Persyaratan (Buat Pemula)

Yang perlu kamu siapkan:

| Kebutuhan | Keterangan |
|-----------|------------|
| **Node.js 18+** | Install dari [nodejs.org](https://nodejs.org) (ambil LTS) |
| **Git** | Download dari [git-scm.com](https://git-scm.com) |
| **VPS / PC 24 jam** | Biar agent jalan terus (bisa pakai [Contabo](https://contabo.com), [DigitalOcean](https://digitalocean.com), atau bahkan laptop kamu sendiri) |

Cek udah terinstall atau belum:

```bash
node -v   # harus >= 18
npm -v    # harus >= 8
git --version
```

---

## Cara Install (Langkah demi Langkah)

### 1. Clone repo

```bash
git clone https://github.com/Mavour/exitBot.git
cd exitBot
```

### 2. Install dependencies

```bash
npm install
```

### 3. Siapkan file konfigurasi

```bash
cp .env.example .env
```

### 4. Isi file `.env`

Buka file `.env` pake notepad / VS Code, isi bagian yang wajib:

#### `RPC_URL` (WAJIB)
Ini alamat koneksi ke Solana. Daftar gratis di:
- [Helius](https://www.helius.dev) — gratis 25k request/bulan
- [QuickNode](https://www.quicknode.com) — gratis 50k request/bulan
- Atau pake public RPC (kurang stabil): `https://api.mainnet-beta.solana.com`

Contoh hasil:
```
RPC_URL=https://mainnet.helius-rpc.com/?api-key=isi_api_key_kamu
```

#### `WALLET_PRIVATE_KEY` (WAJIB)
Private key dompet Solana yang **punya posisi DLMM**.

**Cara export dari Phantom:**
1. Buka Phantom → Settings → Security & Privacy → Export Private Key
2. Copy key-nya (bentuk base58, misal `5KJ...`)

**Cara export dari Backpack:**
1. Settings → Export Private Key
2. Copy key-nya

Tempel ke file `.env`:
```
WALLET_PRIVATE_KEY=5KJ...isi_private_key_kamu...
```
> ⚠️ **Jangan share private key ini ke siapa pun!** File `.env` jangan di-commit ke GitHub.

#### `GMGN_API_KEY` (WAJIB)
Daftar di [GMGN OpenAPI](https://openapi.gmgn.ai) untuk dapetin API key. Gratis.
```
GMGN_API_KEY=isi_gmgn_api_key_kamu
```

#### Telegram (OPSIONAL)
Biar dapet notifikasi ke Telegram kalau ada exit.

**Cara bikin bot Telegram:**
1. Buka Telegram, cari **@BotFather**
2. Ketik `/newbot`, ikutin instruksi
3. Dapet **bot token** — isiin ke `TELEGRAM_BOT_TOKEN`
4. Cari **@userinfobot**, ketik `/start` — dapet **chat ID** — isiin ke `TELEGRAM_CHAT_ID`

### 5. Test jalan (dry run — default)

```bash
npm run dev
```

Mode `DRY_RUN=true` artinya agent CIMAIN aja — nggak beneran execute exit. Cocok buat tes.

### 6. Live run (kalau udah yakin)

Edit `.env`, ganti:
```
DRY_RUN=false
```

Jalanin ulang:
```bash
npm run dev
```

---

## Deploy ke VPS (Biar Jalan 24 Jam)

### 1. Build dulu

```bash
npm run build
```

### 2. Install PM2 (process manager)

```bash
npm install -g pm2
```

### 3. Jalanin dengan PM2

```bash
pm2 start ecosystem.config.js
```

### 4. Biar otomatis jalan pas VPS restart

```bash
pm2 startup
pm2 save
```

### 5. Cek log

```bash
pm2 logs dlmm-exit-agent
```

---

## Cara Kerja

Agent ngecek tiap 10 detik. Untuk setiap posisi DLMM aktif di dompet kamu:

1. Ambil data candle terakhir dari GMGN API sesuai `CANDLE_TIMEFRAME` (default `15m`, bisa `5m`/`15m`/dll)
2. Hitung **RSI(2)** + **Bollinger Band(20, 2σ)** + **MACD(12, 26, 9)**
3. Kalau hard stop-loss aktif dan PNL <= `HARD_STOP_LOSS_PNL_PERCENT` (default -10%) -> execute exit langsung
4. Kalau RSI >= 90 **DAN** harga > BB Atas -> execute exit (rule **BB+RSI**)
5. Kalau RSI >= 90 **DAN** MACD histogram hijau (bar positif) -> execute exit (rule **MACD+RSI**)

Hard stop-loss bisa diatur lewat `.env` atau menu Telegram `/menu`:
- `HARD_STOP_LOSS_ENABLED` — `true`/`false` buat nyalain/matiin SL
- `HARD_STOP_LOSS_PNL_PERCENT` — nilai ambang PNL (contoh: `-10`, `-5`, `-15`)

Rule MACD+RSI bisa diatur lewat `.env` atau `/menu`:
- `MACD_ENABLED` — `true`/`false` buat nyalain/matiin rule
- `MACD_FAST_PERIOD` (12), `MACD_SLOW_PERIOD` (26), `MACD_SIGNAL_PERIOD` (9)

Trigger SL bypass `EXIT_COOLDOWN_MINUTES` supaya posisi rugi berat langsung ditutup.

**Urutan exit:**
1. Claim semua unclaimed swap fees
2. Cairin semua liquidity dari semua bin
3. Tutup position account (SOL rent balik)

---

## Konfigurasi Lengkap

| Variable | Default | Wajib? | Deskripsi |
|----------|---------|--------|-----------|
| `RPC_URL` | — | ✅ | Solana RPC endpoint |
| `RPC_URL_FALLBACK_1` | `api.mainnet-beta.solana.com` | ❌ | RPC cadangan |
| `RPC_URL_FALLBACK_2` | `solana-mainnet.g.alchemy.com` | ❌ | RPC cadangan |
| `WALLET_PRIVATE_KEY` | — | ✅ | Private key dompet (base58) |
| `GMGN_API_KEY` | — | ✅ | API key dari GMGN OpenAPI |
| `POLL_INTERVAL_MS` | 10000 | ❌ | Interval pengecekan (ms) |
| `EXIT_COOLDOWN_MINUTES` | 3 | ❌ | Waktu tunggu setelah posisi terdeteksi sebelum exit trigger non-SL aktif |
| `DRY_RUN` | true | ❌ | `true` = simulasi aja, `false` = beneran exit |
| `RSI_PERIOD` | 2 | ❌ | Period RSI |
| `RSI_THRESHOLD` | 90 | ❌ | Ambang batas RSI buat exit |
| `TRAILING_ARM_PERCENT` | 5 | ❌ | PNL minimal untuk mengaktifkan trailing profit |
| `TRAILING_DROP_PERCENT` | 1.5 | ❌ | Penurunan PNL dari peak yang memicu trailing exit |
| `HARD_STOP_LOSS_ENABLED` | true | ❌ | `true` = hard stop-loss aktif, `false` = dimatikan |
| `HARD_STOP_LOSS_PNL_PERCENT` | -10 | ❌ | Ambang PNL hard stop-loss (negatif, contoh `-10`, `-5`) |
| `MACD_ENABLED` | true | ❌ | `true` = rule exit MACD+RSI aktif, `false` = dimatikan |
| `MACD_FAST_PERIOD` | 12 | ❌ | Periode EMA cepat MACD |
| `MACD_SLOW_PERIOD` | 26 | ❌ | Periode EMA lambat MACD |
| `MACD_SIGNAL_PERIOD` | 9 | ❌ | Periode EMA signal MACD |
| `CANDLE_TIMEFRAME` | 15m | ❌ | Timeframe candle indikator: 1m, 3m, 5m, 15m, 30m, 1h, 4h |
| `BB_PERIOD` | 20 | ❌ | Period Bollinger Band |
| `BB_STD_DEV` | 2 | ❌ | Standar deviasi BB |
| `PRIORITY_FEE_MICROLAMPORTS` | 100000 | ❌ | Priority fee Solana |
| `SLIPPAGE_BPS` | 100 | ❌ | Slippage (100 = 1%) |
| `COMMITMENT` | confirmed | ❌ | Level komitmen transaksi |
| `TELEGRAM_BOT_TOKEN` | — | ❌ | Token bot Telegram |
| `TELEGRAM_CHAT_ID` | — | ❌ | Chat ID Telegram |

---

## Catatan Penting

- Selalu test pake `DRY_RUN=true` dulu sebelum live
- Pastikan dompet punya **≥ 0.01 SOL** buat fee transaksi
- Agent bakal EXIT SEMUA posisi aktif yang memenuhi kondisi — bukan cuma 1
- RSI(2) itu sensitif — bisa trigger lebih sering dari RSI biasa
- Kalau ada error `Insufficient candle data` — artinya token baru banget (perlu 20 candle sesuai timeframe ≈ mis. 5 jam data untuk 15m). Sabar aja nunggu
- Private key jangan pernah dishare atau di-commit ke GitHub

---

## Troubleshooting

| Masalah | Solusi |
|---------|--------|
| `Missing required environment variable: RPC_URL` | Isi `.env` dengan RPC URL yang valid |
| `Insufficient candle data: got X, need 20` | Token terlalu baru, tunggu beberapa jam |
| `fetch failed` | Cek koneksi internet / ganti RPC |
| Error aneh waktu `npm install` | Pastikan Node.js ≥ 18, jalanin `npm install` ulang |
| Agent nggak jalan di VPS | Cek log pake `pm2 logs`, pastikan `.env` ada |


## Agent Dorm: API status baca-saja

API ikut berjalan saat bot dijalankan melalui entry point biasa (dev/start/PM2).
Default: HTTP pada host 127.0.0.1, port 9000. Tidak ada dependency baru.
API tidak punya endpoint beli, jual, close, ubah konfigurasi, atau akses private key.

Konfigurasi opsional di .env:

```env
STATUS_API_ENABLED=true
STATUS_API_HOST=127.0.0.1
STATUS_API_PORT=9000
STATUS_API_KEY=
STATUS_API_DAY_TIMEZONE=Asia/Makassar
```

- GET /status: JSON envelope agentId=exitbot yang kompatibel dengan Agent Dorm.
  HTTP 200 juga untuk snapshot warn/error/offline; baca field status.
- GET /health: HTTP 200 jika snapshot ok, 503 jika belum siap/degradasi/dry-run.
- Jika STATUS_API_KEY diisi, kedua endpoint wajib memakai Authorization: Bearer <key>.
- Bind selain loopback ditolak tanpa STATUS_API_KEY. Untuk akses dari mesin lain,
  gunakan SSH tunnel atau reverse proxy HTTPS; jangan kirim Bearer key lewat internet HTTP.
- STATUS_API_ENABLED=false menonaktifkan server dan feed kurs USD.
- Tidak perlu mengubah DRY_RUN untuk memakai API. dryRun=true ditampilkan sebagai
  mode paused + peringatan simulasi, dan riwayat dry-run tidak dihitung sebagai exit nyata.
- updatedAt mengikuti siklus monitor, bukan waktu request. Kegagalan fetch, hasil
  posisi parsial, proses berhenti, dan data basi terlihat pada status/alerts.

Jalankan build dan tes tanpa memulai bot:

```bash
npm run typecheck
npm test
npm run build
```

Setelah bot sudah berjalan, coba GET http://127.0.0.1:9000/status.
Jika memakai key, tambahkan header Authorization: Bearer <STATUS_API_KEY>.

Konfigurasi Agent Dorm nanti (base URL tanpa /status):

```env
EXITBOT_MODE=http
EXITBOT_URL=http://127.0.0.1:9000
EXITBOT_API_KEY=
EXITBOT_POLL_MS=5000
```

### Arti data dan batasannya

- Posisi/pending dibaca dari state monitor yang sama dengan bot. etaSec=null
  berarti waktu penyelesaian belum diketahui, bukan nol detik.
- recentExecutions maksimal 10, terbaru dulu, ID stabil. Agent Dorm menurunkan
  event position_closed dari daftar ini; events=[] mencegah event ganda.
- Riwayat diambil dari logs/exit-history.json dan tetap ada sesudah restart.
  ClosedToday mengikuti STATUS_API_DAY_TIMEZONE (UTC jika tidak diisi).
- PnL historis bot tersedia dalam SOL, bukan USD saat eksekusi. Karena itu
  pnlUsd dan realizedPnlTodayUsd adalah **estimasi ekuivalen SOL pada kurs saat ini**,
  ditandai pnlEstimated=true/pnlUsdBasis=current_sol_usd_estimate. Ini bukan
  pencatatan PnL USD final setelah fee jaringan/slippage.
- Kurs display-only dari DEX Screener token-pairs API, dipilih dari pool Solana
  berlikuiditas terbesar dengan base mint WSOL yang benar. Cache diperbarui tiap
  60 detik, timeout 3 detik, quote lebih tua dari 120 detik tidak dipakai.
  Tidak ada request harga/RPC pada handler /status, dan feed ini tidak mengubah exit.
  Referensi: https://docs.dexscreener.com/api/reference
- Harga USD tidak tersedia atau PnL manual/estimasi/tidak tersedia: nilainya null,
  bukan angka karangan. closedPnlUnknownToday menghitung penutupan yang PnL-nya
  belum bisa dipastikan; hasil profit+rugi tidak selalu sama dengan closedToday.
- takeProfitPct=0 dan closeAfterOutOfRangeMin=0 berarti aturan tersebut tidak
  digunakan. Gunakan rules.summary dan flags aturan; bot tetap memakai RSI/BB,
  MACD, hard stop-loss, dan trailing sesuai konfigurasi asli.
- Enum take_profit di kontrak Dorm mengelompokkan RSI/BB, RSI/MACD, dan trailing;
  triggerType menyimpan alasan asli. Legacy tanpa alasan memakai fallback manual
  dengan reasonKnown=false. Jangan menganggap fallback itu bukti close manual.
- txSig hanya tersedia untuk exit baru yang berhasil menyimpan signature;
  riwayat lama yang tidak menyimpannya memakai string kosong.
- API menambah pencatatan exit berhasil walau PnL belum tersedia: record ditandai
  estimated=true dan API menampilkan PnL null. Aturan/eksekusi trading tidak diubah.

Saat menghubungkan UI Dorm, tampilkan rules.summary, dryRun, etaSec=null dan
pnlUsd=null secara eksplisit, serta label estimasi USD. UI dummy lama belum
membedakan seluruh metadata tersebut. Integrasi jaringan dan UI merupakan tahap berikutnya.

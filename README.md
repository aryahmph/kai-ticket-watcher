# KAI Ticket Watcher (`kai-ticket-watcher`)

Bot Telegram pribadi untuk memantau kursi kosong **KA Bukit Serelo** (`LLG ↔ LT ↔ ME ↔ PBM ↔ KPT`) di [m.tiketkai.com](https://m.tiketkai.com/) setiap **~5 menit** — termasuk mencari **tiket sambung / ketengan (2 tiket)** di kereta pagi yang sama saat tiket langsung habis.

---

## Apa yang Dilakukan Bot Ini?

1. **Cek Tiket Langsung lebih dulu** (contoh: `LLG → KPT`). Kalau ada kursi, langsung kirim notifikasi Telegram.
2. **Otomatis cari Tiket Sambung (maks. 2 tiket)** kalau tiket langsung habis (contoh: `LLG → ME` + `ME → KPT` di kereta yang sama, cukup pindah kursi di Muara Enim).
   - Mengurutkan opsi terbaik dari **total harga termurah**, lalu **rute awal terpanjang** (supaya pindah kursinya lebih dekat ke tujuan).
3. **Cek Manual (`/check`) dengan rincian per potongan rute** sehingga tetap terlihat bagian mana yang masih tersedia dan bagian mana yang habis.
4. **Anti-Spam:** Hanya kirim pesan saat kursi baru terbuka atau saat ada *upgrade* dari tiket sambung ke tiket langsung. Otomatis berhenti setelah jam keberangkatan lewat.
5. **Aman (Tanpa Bypass CAPTCHA):** Memakai profil browser tetap (`Asia/Jakarta`), jeda alami antar pencarian, dan otomatis jeda (*pause*) + kirim tangkapan layar jika gagal 3x berturut-turut karena Cloudflare/pemeliharaan situs.

---

## Stasiun yang Didukung (PP)

`LLG` (Lubuk Linggau) ↔ `LT` (Lahat) ↔ `ME` (Muara Enim) ↔ `PBM` (Prabumulih) ↔ `KPT` (Kertapati)

---

## Cara Menjalankan di Mac (Lokal)

### 1. Siapkan Node.js & Paket
Pastikan memakai **Node.js `v26.13.1`** (sudah mendukung TypeScript & SQLite bawaan tanpa langkah *build*):

```bash
nvm use 26.13.1
npm install
npx playwright install chromium
```

### 2. Isi Konfigurasi `.env`
```bash
cp .env.example .env
```
Buka `.env` lalu isi:
- `TELEGRAM_BOT_TOKEN` — dapatkan dari [`@BotFather`](https://t.me/BotFather)
- Untuk mencoba tampilan browser langsung di Mac, ubah `PLAYWRIGHT_HEADLESS=false`

### 3. Coba Cek Jadwal Tanpa Bot (Opsional)
```bash
PLAYWRIGHT_HEADLESS=false npm run scrape:smoke -- LLG KPT 2026-12-05
```

### 4. Jalankan Bot
```bash
npm start
```

Untuk menjalankan pengecekan tipe & unit test:
```bash
npm run typecheck
npm test
```

---

## Perintah di Telegram

Cukup ketik `/start` dan tekan tombol yang tersedia, atau gunakan perintah cepat:

| Perintah | Fungsi |
| :--- | :--- |
| `/start` | Buka menu utama dengan tombol interaktif |
| `/watch` | Pantau kursi tiap ~5 menit (lewat tombol atau `/watch LLG KPT 2026-12-05`) |
| `/check` | Cek kursi saat ini juga (+ rincian per potongan rute) |
| `/list` | Lihat pantauan aktif beserta tombol **Cek** & **Hentikan** |
| `/stop <id>` | Hentikan pantauan tertentu (contoh: `/stop 12`) |
| `/status` | Lihat kondisi bot dan jadwal pengecekan berikutnya |
| `/resume` | Lanjutkan pemantauan jika sempat dijeda otomatis |

---

## Pasang di VPS Linux (`systemd`)

> **Tips Penting:** Gunakan **VPS berlokasi di Indonesia** (atau koneksi rumah/seluler Indonesia tanpa VPN luar negeri) agar koneksi ke `m.tiketkai.com` stabil dan cepat.

```bash
# 1. Siapkan folder proyek (pastikan Node.js v26.13.1 sudah terpasang)
sudo mkdir -p /opt/kai-ticket-watcher
sudo chown "$USER:$USER" /opt/kai-ticket-watcher
git clone <url-repo-kamu> /opt/kai-ticket-watcher
cd /opt/kai-ticket-watcher

# 2. Pasang dependensi & Chromium beserta library sistem Linux
npm ci
npx playwright install --with-deps chromium

# 3. Buat file .env (pastikan PLAYWRIGHT_HEADLESS=true di VPS)
cp .env.example .env
nano .env

# 4. Aktifkan service systemd agar jalan terus & otomatis menyala saat reboot
sudo cp kai-ticket-watcher.service /etc/systemd/system/kai-ticket-watcher.service
sudo systemctl daemon-reload
sudo systemctl enable --now kai-ticket-watcher

# 5. Pantau log bot
journalctl -u kai-ticket-watcher -f
```

# flopinowzki di Railway — panduan Ary

Paket ini menyiapkan bot FLOP **testnet** untuk jalan di Railway Free
($5 usage/bulan, tanpa kartu). Default-nya **dry-run / nonaktif**: tidak ada
claim, sesi, reclaim, atau koneksi WSS sampai kamu sendiri mengaktifkan dan
mengonfigurasi wallet di dalam Railway.

> Hanya pakai wallet testnet khusus yang disposable. Jangan pakai wallet
> utama, jangan reuse seed phrase dari wallet lain, dan jangan pernah kirim
> keystore/passphrase/seed ke chat atau commit ke GitHub.

## Cara kerja paket ini

- `Dockerfile` — image Node 22 slim + python3 (dibutuhkan `step.sh`).
  Tidak ada secret di dalam image.
- `railway/wrapper.mjs` — proses utama. Scheduler internal tiap 10 menit:
  menjalankan satu `step.sh` (spend menuju target harian preset, lalu claim
  faucet), lalu satu sweep `reclaim.mjs --once` untuk channel yang sudah
  lewat deadline. Run tidak bisa tumpang tindih (lock), SIGTERM ditangani
  rapi, log dirotasi (maks ~1 MB + 1 salinan).
- Saat bot aktif, wrapper juga memegang koneksi WSS ke
  `wss://testnet.flop.network` untuk monitoring chain head (deteksi RPC
  mati di antara step, log maks 1×/10 menit). Di mode dry-run koneksi ini
  tidak dibuka.
- Semua state/config/log/keystore tinggal di volume Railway yang di-mount
  ke `/data` (permission `0700`/`0600`), bukan di image.
- Preset default `tiny` (target spend 30 FLOP/hari, escrow 3–6). Alternatif
  `conservative` (target 40/hari). Jangan naik preset sebelum satu putaran
  terbukti jalan dan usage Railway terpantau aman.

### Soal passphrase (trade-off yang perlu kamu tahu)

Script asli (`common.mjs`) memaksa passphrase dibaca dari file
("passfile"), tidak bisa dari environment variable langsung. Wrapper
menjembatani ini: passphrase yang kamu simpan sebagai **sealed variable**
`FLOP_KEYSTORE_PASSWORD` di Railway ditulis ke `/dev/shm` (tmpfs/RAM,
hilang saat restart, permission `0600`), bukan ke volume persisten.
Artinya passphrase tetap ada di environment Railway (provider secara teknis
bisa membaca secret runtime — Railway pernah punya insiden env var pada
Okt 2026), tapi tidak menempel di disk volume. Karena itu wallet-nya wajib
testnet disposable.

## Langkah 1 — Daftar Railway

1. Siapkan akun GitHub yang emailnya sudah terverifikasi dan punya
   aktivitas wajar (mengurangi risiko Trial berstatus *Limited* yang
   membatasi koneksi keluar). Jangan buat akun baru khusus untuk mengakali
   limit.
2. Daftar di https://railway.app dengan GitHub. **Jangan masukkan kartu.**
   Akun baru mulai dengan Trial 30 hari ($5 sekali), setelah itu pindah ke
   Free ($5 usage/bulan). Rencanakan switch Trial → Free sebelum trial
   habis; service akan berhenti saat transisi dan perlu redeploy, dan
   volume Trial dihapus 30 hari setelah kredit kedaluwarsa — backup state
   penting sebelum transisi.

## Langkah 2 — Deploy service

Pilih salah satu:

**A. Dari GitHub (disarankan):** fork repo ini ke GitHub kamu, pastikan
file paket Railway (`Dockerfile`, `railway.toml`, `railway/`,
`.dockerignore`, `README-RAILWAY.md`) ikut ter-commit, lalu di Railway:
New Project → Deploy from GitHub repo → pilih repo fork kamu. Railway akan
build dari `Dockerfile` otomatis.

**B. Dari komputer lokal:** install Railway CLI (`npm i -g @railway/cli`),
lalu di folder paket ini: `railway login`, `railway init`, `railway up`.

Service ini worker, **tidak butuh domain/port publik**. Jangan generate
domain.

## Langkah 3 — Pasang volume

Di dashboard service → Settings/Volumes → Add Volume, mount path persis:

```
/data
```

Tanpa volume, state/log/keystore hilang setiap redeploy. Di Free, volume
maks 0,5 GB — cukup untuk repo state, log terotasi, dan keystore.

## Langkah 4 — Isi variables (di Railway, bukan di GitHub/chat)

Variables non-secret (boleh terlihat):

| Variable | Nilai awal | Keterangan |
|---|---|---|
| `FLOP_BOT_ENABLED` | `false` | Biarkan false sampai wallet siap |
| `FLOP_PRESET` | `tiny` | atau `conservative` |
| `FLOP_INTERVAL_SECONDS` | `600` | Jeda antar step (min 300) |

Secret (isi sendiri di Railway, jadikan **sealed variable** bila tersedia):

| Variable | Isi |
|---|---|
| `FLOP_KEYSTORE_PASSWORD` | Passphrase keystore wallet testnet kamu |

Jangan isi variable secret apa pun di file repo.

## Langkah 5 — Upload keystore dengan aman

Keystore **tidak** dikirim lewat chat dan **tidak** di-commit. Upload
langsung ke volume lewat Railway CLI dari komputermu:

```bash
railway link        # pilih project/service ini
railway ssh         # masuk ke container
mkdir -p /data/wallets && chmod 700 /data/wallets
exit
# dari komputer lokal, salin isi keystore ke volume lewat stdin:
cat wallet-testnet.json | railway ssh "cat > /data/wallets/wallet.json && chmod 600 /data/wallets/wallet.json"
```

Sesuaikan nama file keystore lokalmu. Setelah itu cek di log deploy:
wrapper harus berhenti mengeluh "keystore missing" (masih dry-run selama
`FLOP_BOT_ENABLED=false`).

Config `/data/config.json` dibuat otomatis dari preset saat pertama jalan,
dengan path keystore/passfile yang benar. Kalau kamu mengubah preset,
hapus `/data/config.json` lewat `railway ssh` agar dibuat ulang, atau edit
manual dengan hati-hati.

## Langkah 6 — Tes satu putaran (tiny)

1. Pastikan wallet testnet punya saldo awal FLOP testnet secukupnya untuk
   escrow kecil + fee (preset tiny escrow 3–6 FLOP). Claim pertama juga
   dilakukan bot, tapi saldo nol bisa membuat sesi pertama gagal.
2. Ubah `FLOP_BOT_ENABLED=true`, redeploy/restart service.
3. Pantau log: harus muncul `ACTIVE`, lalu `step:` … dan `reclaim:`.
   Satu putaran sehat = sesi settle (voucher naik) dan/atau grant faucet
   tercatat, tanpa error berulang.
4. Kalau error: matikan lagi (`FLOP_BOT_ENABLED=false`) sebelum utak-atik.
   Jangan naikkan escrow/preset untuk "memaksa" jalan.

## Langkah 7 — Pantau usage Railway

- Cek Usage di dashboard Railway beberapa hari pertama, lalu mingguan.
  Jatah Free $5/bulan; RAM dan CPU ditagih dari jatah itu. Bot ini
  menjalankan proses Node yang mengimpor `@polkadot/api` — puncak RAM
  terukur lokal sekitar 280–300 MB saat import, di atas target ideal
  250 MB, jadi usage harus dipantau nyata, bukan diasumsikan.
- Kalau usage diproyeksikan habis sebelum akhir bulan: naikkan
  `FLOP_INTERVAL_SECONDS` (mis. 1200–1800) atau matikan bot sebagian hari.
  Kalau jatah habis, service berhenti sampai siklus berikutnya (volume
  tetap disimpan di Free).
- Backup terenkripsi state/keystore di luar Railway secara berkala,
  terutama sebelum transisi Trial → Free.

## Cara mematikan bot

- **Pause cepat:** set `FLOP_BOT_ENABLED=false` lalu redeploy/restart.
  Wrapper masuk dry-run: tidak ada claim/sesi/reclaim/WSS.
- **Matikan total:** di dashboard service, gunakan opsi stop/remove
  deployment, atau hapus service. Volume dan datanya ikut terhapus bila
  volume dihapus — backup dulu bila masih dibutuhkan.
- Setelah berhenti, reclaim manual mungkin masih perlu untuk channel yang
  escrow-nya terkunci sampai deadline; jalankan dari lingkunganmu sendiri
  bila perlu, jangan tinggalkan passphrase di tempat lain.

## Batasan dan risiko yang diketahui

- Angka cap faucet di repo tidak konsisten (100 vs 1.000 FLOP/24 jam di
  bagian berbeda). Preset tiny/conservative sengaja kecil; verifikasi
  aturan faucet FLOP terbaru sebelum menaikkan target spend.
- Railway Free bisa berhenti di tengah bulan bila usage $5 habis, dan
  Trial bisa berstatus Limited sehingga WSS gagal.
- Secret di Railway tidak seaman VPS milik sendiri. Wallet disposable
  testnet saja.
- Untuk jangka panjang, kartu debit fisik Visa/Mastercard → Oracle Cloud
  Always Free (2 OCPU/12 GB) tetap jalur yang lebih lega dan terisolasi.

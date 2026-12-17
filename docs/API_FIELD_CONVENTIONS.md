# API Field Conventions (QA Run 2 / L1)

Dokumen ini adalah acuan nama field resmi untuk endpoint `/api/v2`. Field kanonik
adalah nama yang dipakai di UI dan contoh request di bawah. Beberapa alias lama
tetap diterima agar kompatibel, tetapi API baru sebaiknya memakai field kanonik.

## Outbound

### Sales Order
- `GET /api/v2/outbound/sales-orders` — daftar SO (setiap line memiliki `line_total` dan `total`).
- `GET /api/v2/outbound/sales-orders/:id` — detail SO; `:id` boleh berupa `id`, `so_number`, atau `order_number`.
- `POST /api/v2/outbound/sales-orders`

| Kanonik | Alias yang diterima | Keterangan |
| :--- | :--- | :--- |
| `client_id` / `client` | `customer_name`, `customer_id` | Klien pemilik SO |
| `items[].sku` | `items[].product_sku` | SKU produk |
| `items[].qty` | `items[].quantity` | Jumlah |
| `items[].unit_price` | `items[].price` | Harga satuan |
| `items[].line_total` | `items[].total` | Rincian nilai line (dihitung server) |
| `total` | `grand_total` | Total SO (dihitung server) |

### Pick Task & Wave
- `GET /api/v2/outbound/pick-tasks` — hanya pick task; wave tidak lagi bercampur di sini.
- `POST /api/v2/outbound/pick-tasks` — field kanonik `product_sku`, `qty`, `so_number`, `picked_by`.
  Alias kompatibel: `sku`, `order_id`.
- `GET /api/v2/outbound/waves` — daftar wave.
- `POST /api/v2/outbound/waves` — field kanonik `order_ids[]`, `total_lines`.
  Alias lama `POST /api/v2/outbound/pick-tasks/wave` tetap dialihkan ke koleksi `waves`.
- `POST /api/v2/outbound/allocate-so` — penerima `so_id` (kanonik) atau `so_number` (alias).

## Assembly / Debundle
- `POST /api/v2/assembly/debundle`

| Kanonik | Alias yang diterima | Keterangan |
| :--- | :--- | :--- |
| `assembly_number` | `assembly_id`, `order_id` | Nomor/ID order rakitan (disarankan) |
| `target_serial` | `serial_no`, `serial` | Serial unit rakitan yang akan dibongkar |
| `qty` | — | Jumlah unit; default `1`; tidak boleh melebihi sisa rakitan |
| `prebuilt_sku` | `sku` | Opsional; harus cocok dengan SKU order |

Server deterministik memakai order dan BOM milik order tersebut:
- order harus `COMPLETED`;
- stok finished good berkurang sebesar `qty`, komponen BOM bertambah sesuai rasio BOM;
- serial target harus `IN_STOCK` pada order tersebut;
- debundle ulang di atas `qty_built` ditolak (`ASM_DEBUNDLE_LIMIT` / `ASM_ALREADY_DEBUNDLED`);
- order/SKU lain tidak pernah disimpan sebagai stok hardcoded.

## Multi-tenant (`company_name`)
- Tenant ditentukan oleh sesi login (klaim `company_name` pada token Bearer).
  Nilai `company_name` yang dikirim di body/query adalah input klien dan **ditimpa** oleh tenant sesi
  pada setiap request tulis (POST/PUT/PATCH/DELETE) — `GET` hanya menampilkan baris milik tenant sesi.
- Akibatnya `POST/PUT /api/v2/master/products` dan koleksi lain tidak bisa menyisipkan baris ke katalog
  tenant lain lewat `company_name`; baris tersimpan atas nama tenant pemanggil (QA run 6 H5).
- Pembacaan pada koleksi (`products`, `ar_invoices`, mutasi stok, dll.) memeriksa `updated_at`
  `v2_store` di setiap request `/api/v2`; instance yang menangani GET langsung me-refresh koleksi yang
  berubah dari instance lain (QA run 6 R1).

## Master Data (products)
- `PUT /api/v2/master/products` (bulk import/replace) hanya mengganti baris milik tenant pemanggil;
  baris tenant lain dipertahankan. Baris dengan `company_name` tenant lain ditolak `403 TENANT_FORBIDDEN`.
- `PUT /api/v2/master/products` dan `PUT /api/v2/master/products/:id` tidak boleh mengubah `stock`;
  stok hanya berubah lewat mutasi (`stock-setup`, `adjustments`). Perubahan stok lewat PUT ditolak
  `409 STOCK_VIA_MUTATION_ONLY`.
- SKU baru dengan `stock > 0` lewat bulk PUT menulis movement `ADJ_IN` (`ref_doc OPENING-<sku>`).

## Inventory
- `POST /api/v2/inventory/adjustments` — field kanonik `product_sku` (alias `sku`), `qty`,
  `movement_type`/`type` (`ADJ_IN`/`ADJ_OUT`), `note`/`reason`.
- Stok awal produk baru menghasilkan movement `ADJ_IN`.
- `stock-setup` hanya menambah/mengurangi selisih, bukan menimpa angka stok tanpa jejak.
- `POST /api/v2/inventory/serials` menerima `ref_doc` dokumen nyata (GRN/ASM/SJ/PO) atau referensi
  pembuka (`OPENING-…`, `REBASELINE-…`, `SALDO-AWAL…`, `OPENING-BALANCE`) untuk serial stok awal.

## Finance (AR/AP)
- `POST /api/v2/finance/ar-invoices/:id/deliver` (kanonik; tidak ada alias `/deliver`) — kirim faktur.
- `POST /api/v2/finance/ar-invoices/:id/notify` — kirim pengingat.
- `GET /api/v2/finance/ar-invoices/:id/print` — cetak HTML; `?format=json` untuk payload;
  `?preview=1` untuk pratinjau internal saat profil masih dummy.
- `POST /api/v2/finance/ar-invoices/:id/pay` dan `POST /api/v2/finance/ap-bills/:id/pay` —
  field `amount`; pembayaran kosong, negatif, 0, atau melebihi sisa ditolak
  (`PAY_BAD_AMOUNT` / `PAY_OVERPAY`). Field `method` wajib (`transfer`, `cash`, atau `giro`;
  case-insensitive) — method kosong/invalid ditolak `400 PAY_BAD_METHOD`.

## Company Profile & Faktur
- `GET/PUT /api/v2/company/profile`.
- `billing` mengembalikan `complete`, `missing[]`, `placeholder` (boolean),
  `placeholder_fields[]`, dan `ready_to_send`.
- Nilai dummy/placeholder (mis. `(DUMMY)`, `Bank Contoh`, `00.000.000.0-000.000`,
  `000000000000`) dianggap belum layak faktur: pengiriman, pengingat, dan cetak
  faktur ditolak dengan `409 COMPANY_PROFILE_PLACEHOLDER` kecuali cetak dengan `?preview=1`.

## Konvensi Error
- Semua error memakai objek `{ "error": "<pesan>", "code": "<KODE>", ... }`.
- `400` validasi input, `404` resource tidak ditemukan, `409` konflik status/stok/data,
  `401/403` autentikasi/otorisasi.
- Kode penting: `SO_LOCKED`, `SO_NO_ITEMS`, `SO_NOT_FOUND`, `PICK_INSUFFICIENT_STOCK`,
  `ASM_ORDER_NOT_FOUND`, `ASM_NOT_COMPLETED`, `ASM_DEBUNDLE_LIMIT`,
  `ASM_SERIAL_NOT_AVAILABLE`, `COMPANY_PROFILE_PLACEHOLDER`, `SKU_REQUIRED`,
  `SKU_DUPLICATE`, `ADJ_NO_SKU`, `PAY_BAD_AMOUNT`, `PAY_OVERPAY`, `PAY_BAD_METHOD`,
  `STOCK_VIA_MUTATION_ONLY`, `TENANT_FORBIDDEN`.

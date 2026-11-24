-- Cloudflare D1 (SQLite) schema, mirroring lib/db/src/schema (Postgres).
CREATE TABLE IF NOT EXISTS categories (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  name      TEXT NOT NULL,
  name_ar   TEXT NOT NULL,
  icon      TEXT NOT NULL,
  image_url TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS restaurants (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL,
  name_ar          TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  description_ar   TEXT NOT NULL DEFAULT '',
  category         TEXT NOT NULL,
  category_ar      TEXT NOT NULL,
  rating           REAL NOT NULL DEFAULT 4.0,
  delivery_time    TEXT NOT NULL DEFAULT '20-35 د',
  min_order        REAL NOT NULL DEFAULT 5000,
  max_delivery_fee REAL,
  image_url        TEXT NOT NULL,
  is_open          INTEGER NOT NULL DEFAULT 1,
  is_free_delivery INTEGER NOT NULL DEFAULT 0,
  delivery_fee     REAL NOT NULL DEFAULT 2000,
  discount_percent INTEGER NOT NULL DEFAULT 0,
  delivery_minutes INTEGER NOT NULL DEFAULT 30,
  phone            TEXT NOT NULL DEFAULT '',
  whatsapp         TEXT NOT NULL DEFAULT '',
  address          TEXT NOT NULL DEFAULT '',
  lat              REAL,
  lng              REAL,
  price_per_km     REAL NOT NULL DEFAULT 500
);

CREATE TABLE IF NOT EXISTS menu_items (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id  INTEGER NOT NULL REFERENCES restaurants(id),
  name           TEXT NOT NULL,
  name_ar        TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  description_ar TEXT NOT NULL DEFAULT '',
  price          REAL NOT NULL,
  image_url      TEXT NOT NULL,
  category       TEXT NOT NULL,
  category_ar    TEXT NOT NULL,
  is_available   INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_menu_items_restaurant ON menu_items(restaurant_id);

CREATE TABLE IF NOT EXISTS orders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  order_number     TEXT NOT NULL,
  customer_name    TEXT NOT NULL,
  customer_phone   TEXT NOT NULL,
  restaurant_id    INTEGER NOT NULL,
  restaurant_name  TEXT NOT NULL,
  items            TEXT NOT NULL,
  address          TEXT NOT NULL,
  neighborhood     TEXT NOT NULL DEFAULT '',
  notes            TEXT NOT NULL DEFAULT '',
  total            REAL NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending',
  whatsapp_url     TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(customer_phone);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);

CREATE TABLE IF NOT EXISTS reviews (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id       INTEGER NOT NULL,
  restaurant_id  INTEGER NOT NULL,
  customer_phone TEXT NOT NULL,
  rating         INTEGER NOT NULL,
  message        TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS reviews_order_id_unique ON reviews(order_id);
CREATE INDEX IF NOT EXISTS idx_reviews_restaurant ON reviews(restaurant_id);

-- Failed admin logins (brute-force protection, see /api/admin/login)
CREATE TABLE IF NOT EXISTS admin_login_failures (
  ip TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_login_failures_ip ON admin_login_failures(ip, ts);

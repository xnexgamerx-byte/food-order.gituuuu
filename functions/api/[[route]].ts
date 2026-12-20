// Cloudflare Pages Function: same /api contract as artifacts/api-server (Express + Postgres),
// re-implemented on Hono + Cloudflare D1. The original Express code is untouched.
import { Hono } from "hono";
import { handle } from "hono/cloudflare-pages";
import OLCModule from "open-location-code-typescript";

type Env = { DB: D1Database; ADMIN_PASSWORD?: string; SESSION_SECRET?: string };
const app = new Hono<{ Bindings: Env }>().basePath("/api");

// ─── helpers ────────────────────────────────────────────────────────────────

const BOOL_COLS = new Set(["is_open", "is_free_delivery", "is_available"]);
const camel = (s: string) => s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());

function toApi<T = any>(row: Record<string, unknown> | null | undefined): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row ?? {})) out[camel(k)] = BOOL_COLS.has(k) ? !!v : v;
  return out as T;
}
const toApiList = <T = any>(rows: Record<string, unknown>[]): T[] => rows.map((r) => toApi<T>(r));

const nowIso = () => new Date().toISOString();
const isStr = (v: unknown, max = 500): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max;
const num = (v: unknown, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const optNum = (v: unknown): number | null =>
  v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);

async function json(c: any): Promise<any> {
  return c.req.json().catch(() => null);
}

// A restaurant can belong to several categories, stored as "برغر، بيتزا" in category_ar.
const splitCats = (s: unknown): string[] =>
  String(s ?? "")
    .split(/[،,]/)
    .map((x) => x.trim())
    .filter(Boolean);
const joinCats = (v: unknown): string => {
  const list = Array.isArray(v) ? v.map(String) : splitCats(v);
  return [...new Set(list.map((x) => x.trim()).filter(Boolean))].join("، ");
};

// ─── admin auth (HMAC token, same shape as the Express version, now with expiry) ──

const enc = new TextEncoder();
const ADMIN_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
const b64 = (s: string) => btoa(String.fromCharCode(...enc.encode(s)));

async function adminAuth(c: any, next: () => Promise<void>) {
  const secret = c.env.SESSION_SECRET;
  if (!secret) return c.json({ error: "Server is not configured" }, 500);
  const auth = c.req.header("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return c.json({ error: "غير مصرح" }, 401);
  if (!safeEqual(sig, await hmacHex(secret, payload))) return c.json({ error: "رمز غير صالح" }, 401);
  try {
    const data = JSON.parse(atob(payload));
    if (!data.admin || typeof data.exp !== "number" || data.exp < Date.now()) {
      return c.json({ error: "رمز غير صالح" }, 401);
    }
  } catch {
    return c.json({ error: "رمز غير صالح" }, 401);
  }
  await next();
}

// ─── health, categories, restaurants, menu, featured ────────────────────────

app.get("/healthz", (c) => c.json({ status: "ok" }));

app.get("/categories", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM categories ORDER BY id").all();
  return c.json(toApiList(results));
});

app.get("/restaurants", async (c) => {
  const q = c.req.query();
  const { results } = await c.env.DB.prepare("SELECT * FROM restaurants ORDER BY id").all();
  let list = toApiList<any>(results);

  if (q.category && q.category !== "all" && q.category !== "الكل") {
    list = list.filter((r) => r.category === q.category || splitCats(r.categoryAr).includes(q.category));
  }
  if (q.search) {
    const s = q.search.toLowerCase();
    list = list.filter(
      (r) =>
        r.name.toLowerCase().includes(s) ||
        r.nameAr.toLowerCase().includes(s) ||
        r.category.toLowerCase().includes(s) ||
        r.categoryAr.includes(s),
    );
  }
  if (q.hasDiscount === "true") list = list.filter((r) => r.discountPercent > 0);
  if (q.isFreeDelivery === "true") list = list.filter((r) => r.isFreeDelivery);
  if (q.isFastDelivery === "true") list = list.filter((r) => r.deliveryMinutes <= 20);
  if (q.sortBy === "rating") list.sort((a, b) => b.rating - a.rating);
  else if (q.sortBy === "deliveryTime") list.sort((a, b) => a.deliveryMinutes - b.deliveryMinutes);
  return c.json(list);
});

app.get("/restaurants/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (Number.isNaN(id)) return c.json({ error: "Invalid id" }, 400);
  const row = await c.env.DB.prepare("SELECT * FROM restaurants WHERE id = ?").bind(id).first();
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json(toApi(row));
});

app.get("/restaurants/:id/menu", async (c) => {
  const id = Number(c.req.param("id"));
  if (Number.isNaN(id)) return c.json({ error: "Invalid id" }, 400);
  const { results } = await c.env.DB.prepare("SELECT * FROM menu_items WHERE restaurant_id = ? ORDER BY id")
    .bind(id)
    .all();
  let items = toApiList<any>(results);
  const category = c.req.query("category");
  if (category) items = items.filter((i) => i.category === category || i.categoryAr === category);
  return c.json(items);
});

app.get("/restaurants/:id/reviews", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.json({ error: "invalid id" }, 400);
  const { results } = await c.env.DB.prepare("SELECT * FROM reviews WHERE restaurant_id = ? ORDER BY id")
    .bind(id)
    .all();
  return c.json(toApiList(results));
});

app.get("/featured", async (c) => {
  const [r, m] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM restaurants WHERE is_open = 1 ORDER BY rating DESC LIMIT 6").all(),
    c.env.DB.prepare("SELECT * FROM menu_items WHERE is_available = 1 ORDER BY id LIMIT 8").all(),
  ]);
  return c.json({ featuredRestaurants: toApiList(r.results), popularItems: toApiList(m.results) });
});

// ─── orders ─────────────────────────────────────────────────────────────────

function parseItems(s: unknown): unknown[] {
  try {
    const v = JSON.parse(String(s));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
const orderOut = (row: any) => ({ ...toApi(row), items: parseItems(row.items) });

app.get("/orders/by-phone/:phone", async (c) => {
  const phone = (c.req.param("phone") || "").trim();
  if (!phone) return c.json({ error: "phone is required" }, 400);
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM orders WHERE customer_phone = ? ORDER BY created_at DESC, id DESC LIMIT 200",
  )
    .bind(phone)
    .all();
  return c.json(results.map(orderOut));
});

app.post("/orders", async (c) => {
  const b = await json(c);
  const validItems =
    Array.isArray(b?.items) &&
    b.items.length > 0 &&
    b.items.length <= 60 &&
    b.items.every(
      (i: any) =>
        Number.isFinite(i?.menuItemId) &&
        Number.isFinite(i?.quantity) &&
        i.quantity > 0 &&
        i.quantity <= 100 &&
        Number.isFinite(i?.price) &&
        i.price >= 0 &&
        typeof i?.name === "string" &&
        typeof i?.nameAr === "string",
    );
  if (
    !b ||
    !isStr(b.customerName, 100) ||
    !isStr(b.customerPhone, 30) ||
    !Number.isFinite(b.restaurantId) ||
    !validItems ||
    !isStr(b.address, 500) ||
    !Number.isFinite(b.total) ||
    b.total < 0 ||
    (b.neighborhood !== undefined && typeof b.neighborhood !== "string") ||
    (b.notes !== undefined && typeof b.notes !== "string")
  ) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const restaurant = await c.env.DB.prepare("SELECT * FROM restaurants WHERE id = ?").bind(b.restaurantId).first<any>();
  if (!restaurant) return c.json({ error: "Restaurant not found" }, 404);
  if (!restaurant.is_open) return c.json({ error: "المطعم مغلق حالياً" }, 400);

  // Prices come from the database, not from the browser, and the minimum order is enforced here
  // so no order (and no WhatsApp message) is created below the restaurant's minimum.
  const ids = [...new Set(b.items.map((i: any) => Number(i.menuItemId)))];
  const { results: dbItems } = await c.env.DB.prepare(
    `SELECT id, name, name_ar, price, is_available FROM menu_items WHERE restaurant_id = ? AND id IN (${ids.map(() => "?").join(",")})`,
  )
    .bind(b.restaurantId, ...ids)
    .all<any>();
  const byId = new Map(dbItems.map((m) => [m.id, m]));
  for (const i of b.items) {
    const m = byId.get(Number(i.menuItemId));
    if (!m || !m.is_available) return c.json({ error: `الصنف "${i.nameAr}" غير متوفر حالياً` }, 400);
  }
  b.items = b.items.map((i: any) => {
    const m = byId.get(Number(i.menuItemId));
    return { menuItemId: m.id, quantity: i.quantity, price: m.price, name: m.name, nameAr: m.name_ar };
  });
  const subtotal = b.items.reduce((s: number, i: any) => s + i.price * i.quantity, 0);
  const minOrder = Number(restaurant.min_order) || 0;
  if (subtotal < minOrder) {
    return c.json(
      {
        error: `الحد الأدنى للطلب من ${restaurant.name_ar} هو ${minOrder.toLocaleString("en-US")} د.ع، أضف ${(minOrder - subtotal).toLocaleString("en-US")} د.ع`,
        code: "BELOW_MIN_ORDER",
        minOrder,
        subtotal,
      },
      400,
    );
  }
  if (b.total < subtotal) return c.json({ error: "Invalid request body" }, 400);

  const orderNumber = `#${Math.floor(1000 + Math.random() * 9000)}`;
  const itemLines = b.items
    .map((i: any) => `• ${i.nameAr} × ${i.quantity} — ${(i.price * i.quantity).toLocaleString("en-US")} د.ع`)
    .join("\n");
  const msg = encodeURIComponent(
    `🛒 *طلب جديد ${orderNumber}*\n\n` +
      `👤 *اسم العميل:* ${b.customerName}\n` +
      `📞 *الهاتف:* ${b.customerPhone}\n` +
      `🍽️ *المطعم:* ${restaurant.name_ar}\n\n` +
      `*الطلبات:*\n${itemLines}\n\n` +
      `💰 *المجموع:* ${b.total.toLocaleString("en-US")} د.ع\n` +
      `📍 *العنوان:* ${b.address}${b.neighborhood ? ` - ${b.neighborhood}` : ""}\n` +
      (b.notes ? `📝 *ملاحظات:* ${b.notes}\n` : "") +
      `\n⏰ الوقت: ${new Date().toLocaleString("ar-IQ", { timeZone: "Asia/Baghdad" })}`,
  );

  let digits = String(restaurant.whatsapp || restaurant.phone || "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = "964" + digits.slice(1);
  else if (!digits.startsWith("964") && digits.length <= 10) digits = "964" + digits;
  const whatsappUrl = `https://wa.me/${digits}?text=${msg}`;

  const row = await c.env.DB.prepare(
    `INSERT INTO orders (order_number, customer_name, customer_phone, restaurant_id, restaurant_name, items,
       address, neighborhood, notes, total, status, whatsapp_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?) RETURNING *`,
  )
    .bind(
      orderNumber,
      b.customerName.trim(),
      b.customerPhone.trim(),
      b.restaurantId,
      restaurant.name_ar,
      JSON.stringify(b.items),
      b.address.trim(),
      b.neighborhood || "",
      b.notes || "",
      b.total,
      whatsappUrl,
      nowIso(),
    )
    .first();
  return c.json(orderOut(row), 201);
});

// ─── reviews ────────────────────────────────────────────────────────────────

async function recomputeRating(db: D1Database, restaurantId: number) {
  const agg = await db
    .prepare("SELECT AVG(rating) AS a FROM reviews WHERE restaurant_id = ?")
    .bind(restaurantId)
    .first<{ a: number | null }>();
  await db
    .prepare("UPDATE restaurants SET rating = ? WHERE id = ?")
    .bind(agg?.a ? Number(agg.a) : 4.0, restaurantId)
    .run();
}

app.get("/reviews/by-order/:orderId", async (c) => {
  const orderId = Number(c.req.param("orderId"));
  if (!Number.isFinite(orderId)) return c.json({ error: "invalid orderId" }, 400);
  const row = await c.env.DB.prepare("SELECT * FROM reviews WHERE order_id = ?").bind(orderId).first();
  return c.json(row ? toApi(row) : null);
});

app.post("/reviews", async (c) => {
  const b = await json(c);
  if (
    !b ||
    !Number.isFinite(b.orderId) ||
    !isStr(b.customerPhone, 30) ||
    !Number.isInteger(b.rating) ||
    b.rating < 1 ||
    b.rating > 5 ||
    (b.message !== undefined && (typeof b.message !== "string" || b.message.length > 1000))
  ) {
    return c.json({ error: "بيانات التقييم غير صحيحة" }, 400);
  }
  if (b.rating < 3 && (!b.message || b.message.trim().length < 3)) {
    return c.json({ error: "يرجى كتابة سبب التقييم المنخفض" }, 400);
  }
  const order = await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(b.orderId).first<any>();
  if (!order) return c.json({ error: "الطلب غير موجود" }, 404);
  if (order.customer_phone !== b.customerPhone) return c.json({ error: "هذا الطلب لا يخصك" }, 403);
  if (order.status !== "delivered") return c.json({ error: "يمكن التقييم بعد توصيل الطلب فقط" }, 400);
  const existing = await c.env.DB.prepare("SELECT id FROM reviews WHERE order_id = ?").bind(b.orderId).first();
  if (existing) return c.json({ error: "تم تقييم هذا الطلب مسبقاً" }, 409);

  const created = await c.env.DB.prepare(
    `INSERT INTO reviews (order_id, restaurant_id, customer_phone, rating, message, created_at)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
  )
    .bind(b.orderId, order.restaurant_id, b.customerPhone, b.rating, (b.message ?? "").trim(), nowIso())
    .first();
  await recomputeRating(c.env.DB, order.restaurant_id);
  return c.json(toApi(created), 201);
});

// ─── maps link → coordinates ────────────────────────────────────────────────

const OLC: {
  isShort(code: string): boolean;
  isFull(code: string): boolean;
  recoverNearest(short: string, lat: number, lng: number): string;
  decode(code: string): { latitudeCenter: number; longitudeCenter: number };
} = (OLCModule as unknown as { default: any }).default ?? (OLCModule as any);

const REFERENCE_LAT = 34.5959; // Salah al-Din / Tikrit
const REFERENCE_LNG = 43.6788;

function coordsFromText(text: string): { lat: number; lng: number } | null {
  const patterns = [
    /@(-?\d+\.\d+),(-?\d+\.\d+)/,
    /[?&]q=(-?\d+\.\d+),(-?\d+\.\d+)/,
    /[?&]ll=(-?\d+\.\d+),(-?\d+\.\d+)/,
    /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/,
    /"lat"\s*:\s*(-?\d+\.\d+)\s*,\s*"lng"\s*:\s*(-?\d+\.\d+)/,
    /\blat\s*:\s*(-?\d+\.\d+)\s*,\s*lng\s*:\s*(-?\d+\.\d+)/,
    /\[\s*(-?\d{2,3}\.\d{4,})\s*,\s*(-?\d{2,3}\.\d{4,})\s*,/,
    /center=(-?\d+\.\d+)%2C(-?\d+\.\d+)/,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const lat = parseFloat(m[1]);
      const lng = parseFloat(m[2]);
      if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) return { lat, lng };
    }
  }
  return null;
}

function coordsFromPlusCode(text: string): { lat: number; lng: number } | null {
  const matches = text.match(/([23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,3})/gi);
  if (!matches) return null;
  for (const raw of matches) {
    try {
      let code = raw.toUpperCase();
      if (OLC.isShort(code)) code = OLC.recoverNearest(code, REFERENCE_LAT, REFERENCE_LNG);
      if (!OLC.isFull(code)) continue;
      const a = OLC.decode(code);
      if (a.latitudeCenter >= -90 && a.latitudeCenter <= 90 && a.longitudeCenter >= -180 && a.longitudeCenter <= 180) {
        return { lat: a.latitudeCenter, lng: a.longitudeCenter };
      }
    } catch {
      /* try next */
    }
  }
  return null;
}

// Only fetch map links from known map hosts (the Express version fetched any URL).
function isMapHost(u: URL): boolean {
  if (u.protocol !== "https:") return false;
  const h = u.hostname.toLowerCase();
  return (
    h === "goo.gl" || h.endsWith(".goo.gl") || h === "g.co" ||
    h === "plus.codes" || h === "maps.apple.com" ||
    /(^|\.)google\.[a-z.]+$/.test(h)
  );
}

app.get("/resolve-maps-url", async (c) => {
  const url = c.req.query("url");
  if (!url) return c.json({ error: "url is required" }, 400);
  const direct = coordsFromText(url) ?? coordsFromPlusCode(url);
  if (direct) return c.json(direct);

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return c.json({ error: "تعذّر استخراج الإحداثيات — الصق الرابط من شريط العنوان في المتصفح بدلاً من مشاركة الجوال" }, 422);
  }
  if (!isMapHost(parsed)) return c.json({ error: "رابط غير مدعوم" }, 422);

  try {
    const response = await fetch(parsed.toString(), {
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 12; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ar,en;q=0.5",
      },
    });
    const finalUrl = response.url;
    const fromUrl = coordsFromText(finalUrl) ?? coordsFromPlusCode(decodeURIComponent(finalUrl));
    if (fromUrl) return c.json(fromUrl);

    const html = (await response.text()).slice(0, 2_000_000);
    const fromHtml = coordsFromText(html) ?? coordsFromPlusCode(html);
    if (fromHtml) return c.json(fromHtml);

    const canonical = html.match(/rel="canonical"\s+href="([^"]+)"/);
    const fromCanonical = canonical ? coordsFromText(canonical[1]) : null;
    if (fromCanonical) return c.json(fromCanonical);

    const st = html.match(/\[\s*null\s*,\s*null\s*,\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)\s*\]/);
    if (st) return c.json({ lat: parseFloat(st[1]), lng: parseFloat(st[2]) });

    return c.json({ error: "تعذّر استخراج الإحداثيات — الصق الرابط من شريط العنوان في المتصفح بدلاً من مشاركة الجوال" }, 422);
  } catch {
    return c.json({ error: "Failed to resolve URL" }, 500);
  }
});

// ─── admin ──────────────────────────────────────────────────────────────────

app.post("/admin/login", async (c) => {
  const b = await json(c);
  const adminPassword = c.env.ADMIN_PASSWORD;
  const secret = c.env.SESSION_SECRET;
  if (!adminPassword || !secret) return c.json({ error: "Server is not configured" }, 500);

  // Brute-force protection: max 5 failed attempts per IP in 15 minutes.
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  const windowStart = Date.now() - 15 * 60 * 1000;
  const failures = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM admin_login_failures WHERE ip = ? AND ts > ?")
    .bind(ip, windowStart)
    .first<{ n: number }>();
  if ((failures?.n ?? 0) >= 5) return c.json({ error: "محاولات كثيرة، حاول بعد 15 دقيقة" }, 429);

  if (typeof b?.password !== "string" || !safeEqual(b.password, adminPassword)) {
    await c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO admin_login_failures (ip, ts) VALUES (?, ?)").bind(ip, Date.now()),
      c.env.DB.prepare("DELETE FROM admin_login_failures WHERE ts < ?").bind(windowStart),
    ]);
    return c.json({ error: "كلمة المرور غير صحيحة" }, 401);
  }
  await c.env.DB.prepare("DELETE FROM admin_login_failures WHERE ip = ?").bind(ip).run();
  const payload = b64(JSON.stringify({ admin: true, ts: Date.now(), exp: Date.now() + ADMIN_TOKEN_TTL_MS }));
  return c.json({ token: `${payload}.${await hmacHex(secret, payload)}` });
});

app.use("/admin/*", async (c, next) => {
  if (c.req.path === "/api/admin/login") return next();
  return adminAuth(c, next);
});

app.get("/admin/stats", async (c) => {
  const [r, o] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM restaurants").first<{ n: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS revenue, COALESCE(SUM(status = 'pending'), 0) AS pending FROM orders",
    ).first<{ n: number; revenue: number; pending: number }>(),
  ]);
  return c.json({
    restaurantCount: r?.n ?? 0,
    orderCount: o?.n ?? 0,
    totalRevenue: o?.revenue ?? 0,
    pendingOrders: o?.pending ?? 0,
  });
});

app.get("/admin/restaurants", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM restaurants ORDER BY id").all();
  return c.json(toApiList(results));
});

app.post("/admin/restaurants", async (c) => {
  const b = (await json(c)) ?? {};
  const nameAr = b.nameAr || "مطعم جديد";
  const categoryAr = joinCats(b.categoryAr) || "متنوع";
  const row = await c.env.DB.prepare(
    `INSERT INTO restaurants (name, name_ar, category, category_ar, rating, delivery_time, delivery_minutes, min_order,
       max_delivery_fee, delivery_fee, price_per_km, lat, lng, image_url, whatsapp, is_open, is_free_delivery, discount_percent)
     VALUES (?, ?, ?, ?, 4.0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  )
    .bind(
      b.nameAr ? String(b.nameAr) : "New Restaurant",
      String(nameAr),
      categoryAr === "متنوع" ? "Various" : categoryAr,
      categoryAr,
      b.deliveryTime || "20-35 د",
      num(b.deliveryMinutes, 30) || 30,
      num(b.minOrder, 5000) || 5000,
      optNum(b.maxDeliveryFee),
      b.deliveryFee !== undefined ? num(b.deliveryFee, 2000) : 2000,
      b.pricePerKm !== undefined ? num(b.pricePerKm, 500) : 500,
      optNum(b.lat),
      optNum(b.lng),
      b.imageUrl || "https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?w=400&q=80",
      b.whatsapp || "",
      b.isOpen !== undefined ? (b.isOpen ? 1 : 0) : 1,
      b.isFreeDelivery !== undefined ? (b.isFreeDelivery ? 1 : 0) : 0,
      num(b.discountPercent, 0),
    )
    .first();
  return c.json(toApi(row), 201);
});

app.delete("/admin/restaurants/:id", async (c) => {
  const id = Number(c.req.param("id"));
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM menu_items WHERE restaurant_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM restaurants WHERE id = ?").bind(id),
  ]);
  return c.json({ success: true });
});

// Builds "SET col = ?, ..." from the fields that are present in the body.
function buildUpdate(fields: Array<[string, unknown, boolean]>): { set: string; args: unknown[] } | null {
  const parts: string[] = [];
  const args: unknown[] = [];
  for (const [col, val, present] of fields) {
    if (!present) continue;
    parts.push(`${col} = ?`);
    args.push(val);
  }
  return parts.length ? { set: parts.join(", "), args } : null;
}

app.put("/admin/restaurants/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const b = (await json(c)) ?? {};
  const has = (k: string) => b[k] !== undefined;
  const nullable = (k: string) => (b[k] === "" || b[k] === null ? null : Number(b[k]));
  const upd = buildUpdate([
    ["name_ar", b.nameAr, has("nameAr")],
    ["category_ar", joinCats(b.categoryAr), has("categoryAr")],
    ["rating", Number(b.rating), has("rating")],
    ["delivery_time", b.deliveryTime, has("deliveryTime")],
    ["delivery_minutes", Number(b.deliveryMinutes), has("deliveryMinutes")],
    ["min_order", Number(b.minOrder), has("minOrder")],
    ["max_delivery_fee", nullable("maxDeliveryFee"), has("maxDeliveryFee")],
    ["delivery_fee", Number(b.deliveryFee), has("deliveryFee")],
    ["price_per_km", Number(b.pricePerKm), has("pricePerKm")],
    ["lat", nullable("lat"), has("lat")],
    ["lng", nullable("lng"), has("lng")],
    ["is_open", b.isOpen ? 1 : 0, has("isOpen")],
    ["is_free_delivery", b.isFreeDelivery ? 1 : 0, has("isFreeDelivery")],
    ["discount_percent", Number(b.discountPercent), has("discountPercent")],
    ["image_url", b.imageUrl, has("imageUrl")],
    ["whatsapp", b.whatsapp, has("whatsapp")],
  ]);
  if (!upd) {
    const row = await c.env.DB.prepare("SELECT * FROM restaurants WHERE id = ?").bind(id).first();
    return row ? c.json(toApi(row)) : c.json({ error: "Not found" }, 404);
  }
  const row = await c.env.DB.prepare(`UPDATE restaurants SET ${upd.set} WHERE id = ? RETURNING *`)
    .bind(...upd.args, id)
    .first();
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json(toApi(row));
});

// Categories shown on the home page; the admin assigns several of them to each restaurant.
app.post("/admin/categories", async (c) => {
  const b = (await json(c)) ?? {};
  const nameAr = typeof b.nameAr === "string" ? b.nameAr.trim() : "";
  if (!nameAr || nameAr.length > 40 || /[،,]/.test(nameAr)) return c.json({ error: "اسم التصنيف غير صالح" }, 400);
  const icon = typeof b.icon === "string" && b.icon.trim() ? b.icon.trim().slice(0, 8) : "🍽️";
  const exists = await c.env.DB.prepare("SELECT id FROM categories WHERE name_ar = ?").bind(nameAr).first();
  if (exists) return c.json({ error: "التصنيف موجود مسبقاً" }, 409);
  const row = await c.env.DB.prepare(
    "INSERT INTO categories (name, name_ar, icon, image_url) VALUES (?, ?, ?, '') RETURNING *",
  )
    .bind(nameAr, nameAr, icon)
    .first();
  return c.json(toApi(row), 201);
});

app.delete("/admin/categories/:id", async (c) => {
  const res = await c.env.DB.prepare("DELETE FROM categories WHERE id = ?").bind(Number(c.req.param("id"))).run();
  if (!res.meta.changes) return c.json({ error: "Not found" }, 404);
  return c.json({ success: true });
});

app.get("/admin/restaurants/:id/menu", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM menu_items WHERE restaurant_id = ? ORDER BY id")
    .bind(Number(c.req.param("id")))
    .all();
  return c.json(toApiList(results));
});

app.post("/admin/restaurants/:id/menu", async (c) => {
  const restaurantId = Number(c.req.param("id"));
  const b = (await json(c)) ?? {};
  if (!isStr(b.nameAr, 200) || !Number.isFinite(Number(b.price)) || !isStr(b.categoryAr, 100)) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  const row = await c.env.DB.prepare(
    `INSERT INTO menu_items (restaurant_id, name, name_ar, description, description_ar, price, image_url, category, category_ar, is_available)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1) RETURNING *`,
  )
    .bind(
      restaurantId,
      b.name || b.nameAr,
      b.nameAr,
      b.description || "",
      b.descriptionAr || "",
      Number(b.price),
      b.imageUrl || "https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?w=400&q=80",
      b.category || b.categoryAr,
      b.categoryAr,
    )
    .first();
  return c.json(toApi(row), 201);
});

app.put("/admin/menu/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const b = (await json(c)) ?? {};
  const has = (k: string) => b[k] !== undefined;
  const upd = buildUpdate([
    ["name_ar", b.nameAr, has("nameAr")],
    ["description_ar", b.descriptionAr, has("descriptionAr")],
    ["price", Number(b.price), has("price")],
    ["image_url", b.imageUrl, has("imageUrl")],
    ["category_ar", b.categoryAr, has("categoryAr")],
    ["category", b.categoryAr, has("categoryAr")],
    ["is_available", b.isAvailable ? 1 : 0, has("isAvailable")],
  ]);
  if (!upd) {
    const row = await c.env.DB.prepare("SELECT * FROM menu_items WHERE id = ?").bind(id).first();
    return row ? c.json(toApi(row)) : c.json({ error: "Not found" }, 404);
  }
  const row = await c.env.DB.prepare(`UPDATE menu_items SET ${upd.set} WHERE id = ? RETURNING *`)
    .bind(...upd.args, id)
    .first();
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json(toApi(row));
});

app.delete("/admin/menu/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM menu_items WHERE id = ?").bind(Number(c.req.param("id"))).run();
  return c.json({ success: true });
});

app.get("/admin/orders", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM orders ORDER BY created_at DESC, id DESC").all();
  return c.json(results.map(orderOut));
});

app.put("/admin/orders/:id/status", async (c) => {
  const id = Number(c.req.param("id"));
  const b = await json(c);
  if (!isStr(b?.status, 30)) return c.json({ error: "Invalid request body" }, 400);
  const row = await c.env.DB.prepare("UPDATE orders SET status = ? WHERE id = ? RETURNING *")
    .bind(b.status, id)
    .first();
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json(orderOut(row));
});

app.get("/admin/reviews", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT rv.id, rv.order_id, rv.restaurant_id, rv.customer_phone, rv.rating, rv.message, rv.created_at,
            r.name_ar AS restaurant_name, o.order_number, o.customer_name
       FROM reviews rv
       LEFT JOIN restaurants r ON r.id = rv.restaurant_id
       LEFT JOIN orders o ON o.id = rv.order_id
      ORDER BY rv.created_at DESC, rv.id DESC`,
  ).all();
  return c.json(toApiList(results));
});

app.delete("/admin/reviews/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const removed = await c.env.DB.prepare("DELETE FROM reviews WHERE id = ? RETURNING restaurant_id")
    .bind(id)
    .first<{ restaurant_id: number }>();
  if (!removed) return c.json({ error: "Not found" }, 404);
  await recomputeRating(c.env.DB, removed.restaurant_id);
  return c.json({ success: true });
});

app.notFound((c) => c.json({ error: "Not found" }, 404));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "Internal server error" }, 500);
});

export const onRequest = handle(app);

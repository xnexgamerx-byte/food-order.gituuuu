// In-process test of functions/api/[[route]].ts against a real SQLite DB (node:sqlite) that mimics D1.
// Run from the repo root:  node d1/make-seed.mjs && node functions/test/api-test.mjs
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync(join(repo, "d1", "schema.sql"), "utf8"));
sqlite.exec(readFileSync(join(repo, "d1", "seed.sql"), "utf8"));

function stmt(sql, args = []) {
  return {
    bind: (...a) => stmt(sql, a),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => {
      const r = sqlite.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    _exec: () => sqlite.prepare(sql).run(...args),
  };
}
const env = {
  DB: {
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => {
      sqlite.exec("BEGIN");
      try { for (const s of stmts) s._exec(); sqlite.exec("COMMIT"); } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
      return [];
    },
  },
  ADMIN_PASSWORD: randomBytes(9).toString("base64url"),
  SESSION_SECRET: randomBytes(32).toString("hex"),
};

const mod = await import(pathToFileURL(join(repo, "functions", "api", "[[route]].ts")).href);
async function call(method, path, { token, body, e = env } = {}) {
  const res = await mod.onRequest({
    request: new Request("https://t.test" + path, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
    env: e, waitUntil() {}, passThroughOnException() {}, next: async () => new Response("nf", { status: 404 }), params: {}, data: {},
  });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, json };
}

let failed = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`); if (!ok) failed++; };

// ── public reads ──
let r = await call("GET", "/api/healthz"); check("healthz", r.status === 200 && r.json.status === "ok");
r = await call("GET", "/api/categories"); check("categories (8)", r.json.length === 8);
r = await call("GET", "/api/restaurants"); check("restaurants (6), boolean isOpen", r.json.length === 6 && typeof r.json[0].isOpen === "boolean");
const rest = r.json[0];
r = await call("GET", "/api/restaurants?category=" + encodeURIComponent("بيتزا")); check("filter by category", r.json.length >= 1);
r = await call("GET", "/api/restaurants?sortBy=rating"); check("sort by rating", r.json[0].rating >= r.json[1].rating);
r = await call("GET", `/api/restaurants/${rest.id}`); check("restaurant by id", r.status === 200 && r.json.id === rest.id);
r = await call("GET", "/api/restaurants/abc"); check("bad id -> 400", r.status === 400);
r = await call("GET", "/api/restaurants/9999"); check("missing -> 404", r.status === 404);
r = await call("GET", `/api/restaurants/${rest.id}/menu`); check("menu items", r.json.length > 0 && typeof r.json[0].isAvailable === "boolean");
const item = r.json[0];
r = await call("GET", "/api/featured"); check("featured", r.json.featuredRestaurants.length > 0);

// ── orders ──
sqlite.prepare("UPDATE restaurants SET min_order = 1000 WHERE id = ?").run(rest.id);
const orderBody = {
  customerName: "زبون", customerPhone: "07701234567", restaurantId: rest.id,
  items: [{ menuItemId: item.id, quantity: 2, price: item.price, name: item.name, nameAr: item.nameAr }],
  address: "تكريت", neighborhood: "حي الأطباء", notes: "بدون بصل", total: item.price * 2 + 2000,
};
r = await call("POST", "/api/orders", { body: { ...orderBody, items: [] } }); check("no items -> 400", r.status === 400);
r = await call("POST", "/api/orders", { body: { ...orderBody, restaurantId: 9999 } }); check("unknown restaurant -> 404", r.status === 404);
r = await call("POST", "/api/orders", { body: orderBody });
check("create order", r.status === 201 && r.json.status === "pending" && r.json.whatsappUrl.startsWith("https://wa.me/964"));
const order = r.json;
r = await call("GET", `/api/orders/by-phone/${orderBody.customerPhone}`); check("orders by phone", r.json.length === 1);

// minimum order, real prices, availability, closed restaurant
const base = { customerName: "زبون", customerPhone: "07709999999", restaurantId: rest.id, address: "تكريت" };
const one = (o = {}) => [{ menuItemId: item.id, quantity: 1, price: item.price, name: item.name, nameAr: item.nameAr, ...o }];
sqlite.prepare("UPDATE restaurants SET min_order = 100000 WHERE id = ?").run(rest.id);
r = await call("POST", "/api/orders", { body: { ...base, items: one(), total: item.price + 2000 } });
check("below minimum -> 400 BELOW_MIN_ORDER", r.status === 400 && r.json.code === "BELOW_MIN_ORDER" && r.json.minOrder === 100000);
check("no order row created below minimum", sqlite.prepare("SELECT COUNT(*) AS n FROM orders").get().n === 1);
r = await call("POST", "/api/orders", { body: { ...base, items: one({ price: 1000000, quantity: 1 }), total: 2000000 } });
check("inflated client price cannot pass the minimum", r.status === 400 && r.json.code === "BELOW_MIN_ORDER");
sqlite.prepare("UPDATE restaurants SET min_order = 1000 WHERE id = ?").run(rest.id);
r = await call("POST", "/api/orders", { body: { ...base, items: one({ price: 1, quantity: 2, nameAr: "x" }), total: 999999 } });
check("tampered price replaced by DB price", r.status === 201 && r.json.items[0].price === item.price && r.json.items[0].nameAr === item.nameAr);
r = await call("POST", "/api/orders", { body: { ...base, items: one({ quantity: 2 }), total: 1 } }); check("total below subtotal -> 400", r.status === 400);
r = await call("POST", "/api/orders", { body: { ...base, items: one({ menuItemId: 99999 }), total: 5000 } }); check("missing item -> 400", r.status === 400);
sqlite.prepare("UPDATE menu_items SET is_available = 0 WHERE id = ?").run(item.id);
r = await call("POST", "/api/orders", { body: { ...base, items: one({ quantity: 2 }), total: item.price * 2 + 2000 } }); check("unavailable item -> 400", r.status === 400);
sqlite.prepare("UPDATE menu_items SET is_available = 1 WHERE id = ?").run(item.id);
sqlite.prepare("UPDATE restaurants SET is_open = 0 WHERE id = ?").run(rest.id);
r = await call("POST", "/api/orders", { body: { ...base, items: one({ quantity: 2 }), total: item.price * 2 + 2000 } }); check("closed restaurant -> 400", r.status === 400);
sqlite.prepare("UPDATE restaurants SET is_open = 1 WHERE id = ?").run(rest.id);

// ── admin auth ──
r = await call("GET", "/api/admin/stats"); check("admin without token -> 401", r.status === 401);
r = await call("POST", "/api/admin/login", { body: { password: "nope" } }); check("wrong password -> 401", r.status === 401);
for (let i = 0; i < 4; i++) r = await call("POST", "/api/admin/login", { body: { password: "bad" + i } });
check("5th wrong password still 401", r.status === 401);
r = await call("POST", "/api/admin/login", { body: { password: env.ADMIN_PASSWORD } }); check("locked after 5 failures -> 429", r.status === 429);
sqlite.exec("DELETE FROM admin_login_failures");
r = await call("POST", "/api/admin/login", { body: { password: env.ADMIN_PASSWORD } }); check("admin login", r.status === 200 && !!r.json.token);
const at = r.json.token;
r = await call("GET", "/api/admin/stats", { token: at + "x" }); check("tampered token -> 401", r.status === 401);
r = await call("POST", "/api/admin/login", { body: { password: env.ADMIN_PASSWORD }, e: { ...env, SESSION_SECRET: undefined } }); check("unconfigured -> 500", r.status === 500);
r = await call("GET", "/api/admin/stats", { token: at }); check("admin stats", r.status === 200 && r.json.restaurantCount === 6);

// ── admin: restaurant info incl. minimum order ──
r = await call("PUT", `/api/admin/restaurants/${rest.id}`, { token: at, body: { minOrder: 7500 } });
check("admin edits minimum order", r.status === 200 && r.json.minOrder === 7500);
r = await call("GET", `/api/restaurants/${rest.id}`); check("public sees new minimum", r.json.minOrder === 7500);

// ── multiple categories per restaurant + admin categories ──
r = await call("PUT", `/api/admin/restaurants/${rest.id}`, { token: at, body: { categoryAr: "برغر ,بيتزا،برغر" } });
check("categories normalised and de-duplicated", r.status === 200 && r.json.categoryAr === "برغر، بيتزا");
r = await call("GET", "/api/restaurants?category=" + encodeURIComponent("برغر")); check("filter finds it by first category", r.json.some((x) => x.id === rest.id));
r = await call("GET", "/api/restaurants?category=" + encodeURIComponent("بيتزا")); check("filter finds it by second category", r.json.some((x) => x.id === rest.id));
r = await call("GET", "/api/restaurants?category=" + encodeURIComponent("حلويات")); check("absent under unrelated category", !r.json.some((x) => x.id === rest.id));
r = await call("POST", "/api/admin/categories", { body: { nameAr: "سمك" } }); check("add category without token -> 401", r.status === 401);
r = await call("POST", "/api/admin/categories", { token: at, body: { nameAr: "مأكولات بحرية", icon: "🦐" } });
check("admin adds category", r.status === 201 && r.json.nameAr === "مأكولات بحرية" && r.json.icon === "🦐");
const newCat = r.json;
r = await call("POST", "/api/admin/categories", { token: at, body: { nameAr: "مأكولات بحرية" } }); check("duplicate category -> 409", r.status === 409);
r = await call("POST", "/api/admin/categories", { token: at, body: { nameAr: "أ،ب" } }); check("name with comma -> 400", r.status === 400);
r = await call("GET", "/api/categories"); check("public categories include new one", r.json.some((x) => x.id === newCat.id));
r = await call("POST", "/api/admin/restaurants", { token: at, body: { nameAr: "مطعم متعدد", categoryAr: "شاورما، مأكولات بحرية" } });
check("create restaurant with two categories", r.status === 201 && r.json.categoryAr === "شاورما، مأكولات بحرية");
const multi = r.json;
r = await call("DELETE", `/api/admin/categories/${newCat.id}`, { token: at }); check("admin deletes category", r.json.success === true);
r = await call("DELETE", `/api/admin/restaurants/${multi.id}`, { token: at }); check("cleanup restaurant", r.json.success === true);

// ── admin menu + orders + reviews ──
r = await call("POST", `/api/admin/restaurants/${rest.id}/menu`, { token: at, body: { nameAr: "برغر خاص", price: 6500, categoryAr: "برغر" } });
check("admin create menu item", r.status === 201 && r.json.price === 6500);
const mi = r.json;
r = await call("PUT", `/api/admin/menu/${mi.id}`, { token: at, body: { isAvailable: false, price: 7000 } }); check("admin update menu item", r.json.isAvailable === false && r.json.price === 7000);
r = await call("DELETE", `/api/admin/menu/${mi.id}`, { token: at }); check("admin delete menu item", r.json.success === true);
r = await call("PUT", `/api/admin/orders/${order.id}/status`, { token: at, body: { status: "delivered" } }); check("order delivered", r.json.status === "delivered");
const rv = { orderId: order.id, customerPhone: orderBody.customerPhone, rating: 5, message: "ممتاز" };
r = await call("POST", "/api/reviews", { body: { ...rv, customerPhone: "999" } }); check("review wrong phone -> 403", r.status === 403);
r = await call("POST", "/api/reviews", { body: rv }); check("create review", r.status === 201);
r = await call("POST", "/api/reviews", { body: rv }); check("duplicate review -> 409", r.status === 409);

// ── maps ──
r = await call("GET", "/api/resolve-maps-url?url=" + encodeURIComponent("https://www.google.com/maps/@34.6,43.7,15z")); check("maps url with coords", r.json?.lat === 34.6);
r = await call("GET", "/api/resolve-maps-url?url=" + encodeURIComponent("8G5J8PXQ+W9")); check("maps plus code", typeof r.json?.lat === "number");
r = await call("GET", "/api/resolve-maps-url?url=" + encodeURIComponent("https://evil.example.com/x")); check("non-map host rejected", r.status === 422);
r = await call("GET", "/api/nope"); check("unknown route -> 404", r.status === 404);

console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);

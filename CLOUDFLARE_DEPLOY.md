# النشر على Cloudflare (Pages + D1)

الواجهة (Vite) تُخدَّم من Cloudflare Pages، والـ API في `functions/api/[[route]].ts` (Hono) وقاعدة البيانات Cloudflare D1 (SQLite مجانية).
كود Express الأصلي (`artifacts/api-server`) لم يتغيّر، والـ API الجديد يحافظ على نفس مسارات `/api`.

## الإعداد (مرة وحدة)

```bash
wrangler login
wrangler d1 create food-order            # ضع database_id في wrangler.toml
wrangler d1 execute food-order --remote --file=d1/schema.sql
node d1/make-seed.mjs                    # يولّد d1/seed.sql من artifacts/api-server/src/seed.ts
wrangler d1 execute food-order --remote --file=d1/seed.sql   # اختياري: بيانات أولية
wrangler pages project create food-order --production-branch main
wrangler pages secret put ADMIN_PASSWORD --project-name food-order   # كلمة مرور /admin
wrangler pages secret put SESSION_SECRET --project-name food-order   # نص عشوائي طويل
```

بدون `ADMIN_PASSWORD` و`SESSION_SECRET` تعمل لوحة `/admin` بخطأ 500 (لا توجد كلمة مرور افتراضية).

## البناء والنشر

```bash
cd functions && npm install && cd ..
pnpm install
NODE_ENV=production BASE_PATH=/ pnpm --filter @workspace/food-order run build
wrangler pages deploy artifacts/food-order/dist/public --project-name food-order
```

ملاحظة لويندوز: `pnpm-workspace.yaml` يستثني حزم ويندوز (مخصص لـ Replit/لينكس). ابنِ من نسخة معدّلة أو من لينكس/CI.

## الدومين

أضف الدومين من Workers & Pages، ثم المشروع، ثم Custom domains.

## ملاحظات

- الحماية: 5 محاولات دخول فاشلة لكل IP خلال 15 دقيقة ثم 429 (جدول `admin_login_failures`).
- بيانات Postgres القديمة لا تنتقل تلقائيًا؛ لوحة `/admin` تعدّل بيانات D1 الجديدة.

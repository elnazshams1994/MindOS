# MindOS — کد (فاز ۱: هسته‌ی امن · فاز ۲: کلینیک، نوبت‌دهی و پرداخت · فاز ۳: هسته‌ی بالینی)

پلن کامل: `../MindOS-Build-Plan.md` · تصمیم‌های فنی: `docs/adr/`

## ساختار
- `apps/api` — Fastify + TypeScript + PostgreSQL (RLS)
- `apps/web` — React PWA (RTL، فونت Vazirmatn)

## اجرا (Windows / PowerShell)
اولین بار:
```powershell
npm run install:all
```
سه ترمینال جدا:
```powershell
npm run db:dev
```
```powershell
npm run db:migrate; npm run db:seed; npm run dev:api
```
```powershell
npm run dev:web
```
سپس http://localhost:5173 — مدیر کلینیک آزمایشی: `09120000001`.
پرداخت در محیط توسعه از درگاه آزمایشی استفاده می‌کند و هیچ پولی جابه‌جا نمی‌شود.
پیامک‌ها در محیط توسعه ارسال نمی‌شوند و در `apps/api/.data/dev-outbox.jsonl` نوشته می‌شوند.

## تست
```powershell
npm test
```
تست‌ها یک PostgreSQL موقت واقعی بالا می‌آورند (بدون Mock) و ماتریس امنیتی فاز ۱ و تست‌های نوبت‌دهی، رقابت هم‌زمان رزرو و پرداخت فاز ۲ و تست‌های رمزنگاری، دسترسی بالینی و مسیر بحران فاز ۳ را اجرا می‌کنند.

در `apps/api/.env` مقدار `MINDOS_KEK` لازم است (۳۲ بایت تصادفی base64؛ دستور ساخت در `.env.example`). این کلید فقط برای توسعه است؛ محیط عملیاتی بدون Vault/KMS اجرا نمی‌شود.

> نکته: درایو D با FAT32 فرمت شده؛ به همین دلیل npm workspaces (که symlink لازم دارد) استفاده نشده
> و داده‌ی PostgreSQL در `%USERPROFILE%\.mindos` روی درایو C نگه‌داری می‌شود.

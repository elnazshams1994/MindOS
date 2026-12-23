# MindOS — کد (فاز ۱: هسته‌ی امن · فاز ۲: کلینیک، نوبت‌دهی و پرداخت · فاز ۳: هسته‌ی بالینی · فاز ۴: جلسه‌ی صوتی آنلاین · فاز ۵: تبدیل گفتار به متن و پیش‌نویس هوش مصنوعی)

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
تست‌ها یک PostgreSQL موقت واقعی بالا می‌آورند (بدون Mock) و ماتریس امنیتی فاز ۱ و تست‌های نوبت‌دهی، رقابت هم‌زمان رزرو و پرداخت فاز ۲ و تست‌های رمزنگاری، دسترسی بالینی و مسیر بحران فاز ۳ و زنجیره‌ی مجوز سیگنالینگ، چرخه‌ی جلسه‌ی صوتی و ضبط با رضایت فاز ۴ و زنجیره‌ی رضایت، بررسی بحران و اعتبارسنجی خروجی هوش مصنوعی فاز ۵ را اجرا می‌کنند.

در `apps/api/.env` مقدار `MINDOS_KEK` لازم است (۳۲ بایت تصادفی base64؛ دستور ساخت در `.env.example`). این کلید فقط برای توسعه است؛ محیط عملیاتی بدون Vault/KMS اجرا نمی‌شود.

## جلسه‌ی صوتی (فاز ۴)
- صدا مستقیم بین دو مرورگر (WebRTC) جابه‌جا می‌شود؛ سرور فقط سیگنالینگ را بین **همان دو طرف** و **فقط در بازه‌ی نوبت** (۱۰ دقیقه قبل تا ۱۵ دقیقه بعد) رد و بدل می‌کند.
- در توسعه سرور TURN لازم نیست. در محیط عملیاتی `TURN_URLS` و `TURN_SECRET` (coturn) اجباری است و همه‌ی ترافیک از TURN عبور می‌کند تا IP دو طرف برای هم آشکار نشود.
- ضبط به‌صورت پیش‌فرض خاموش است: باید کلینیک اجازه دهد (پنل پلتفرم، پس از ثبت تأیید حقوقی و بالینی)، مراجع رضایت ضبط داده باشد و در همان جلسه هم بپذیرد. فایل‌ها رمزنگاری‌شده در `apps/api/.data/objects` ذخیره می‌شوند.

## تبدیل گفتار به متن و هوش مصنوعی (فاز ۵)
- همه‌ی پردازش روی سرورهای داخلی انجام می‌شود؛ هیچ داده‌ی بالینی به سرویس خارجی (OpenAI، Anthropic، Google و …) فرستاده نمی‌شود، حتی در صورت خرابی.
- در توسعه `AI_ENGINE=dev` خروجی ساختگی و برچسب‌دار می‌دهد. در محیط عملیاتی `AI_ENGINE=selfhosted` با `STT_URL` (faster-whisper) و `LLM_URL` (vLLM) روی شبکه‌ی داخلی.
- مسیر: ضبط کامل → متن ماشینی (رمزنگاری‌شده) → بررسی بحران → اصلاح و تأیید درمانگر → پیش‌نویس هوش مصنوعی → پذیرش یا رد درمانگر. هوش مصنوعی هیچ‌چیز را خودش تأیید نمی‌کند.
- کلینیک باید `stt_enabled` و `ai_enabled` را داشته باشد (پیش‌فرض خاموش؛ از پنل پلتفرم روشن می‌شود) و مراجع رضایت‌های «تبدیل گفتار به متن» و «پیش‌نویس هوش مصنوعی» را داده باشد.

## مدیریت، گزارش و پلتفرم (فاز ۶)
- مدیر کلینیک: داشبورد ۸ بخشی (فقط آمار تجمیعی)، گزارش‌ها با دریافت Excel و PDF (چاپ مرورگر)، بخش «حریم خصوصی» برای دسترسی پشتیبانی، درخواست‌های مراجعان و سیاست نگهداری داده.
- پنل پلتفرم برای کاربرانی که در جدول `platform_staff` هستند: ساخت کلینیک و مدیر، تعلیق، وضعیت فنی، و درخواست دسترسی پشتیبانی. این پنل هیچ دسترسی بالینی ندارد. ورود به آن رمزساز (TOTP) هم می‌خواهد. اولین مالک روی سرور اضافه می‌شود (در `apps/api`: `npx tsx --env-file=.env scripts/platform-staff.ts add-owner 09…`) و بقیه از داخل پنل.
- دسترسی پشتیبانی: درخواست با شماره‌ی تیکت ← تأیید مدیر همان کلینیک ← دسترسی فقط‌خواندنی، محدود به یک بخش و زمان‌دار (۱۵ تا ۲۴۰ دقیقه) ← هر مشاهده در گزارش ممیزی کلینیک ← انقضای خودکار یا لغو فوری.
- نگهداری داده: یک فرایند ساعتی صدا، متن جلسه، پیش‌نویس هوش مصنوعی، پیام و گزارش ممیزی را طبق سیاست هر کلینیک حذف می‌کند. مقادیر پیش‌فرض فقط پیشنهادی‌اند و باید با مشاور حقوقی تأیید شوند.
- مراجع از صفحه‌ی پروفایل داده‌هایش را دریافت می‌کند یا درخواست حذف حساب می‌دهد؛ تصمیم حذف با مدیر کلینیک است.

> نکته: درایو D با FAT32 فرمت شده؛ به همین دلیل npm workspaces (که symlink لازم دارد) استفاده نشده
> و داده‌ی PostgreSQL در `%USERPROFILE%\.mindos` روی درایو C نگه‌داری می‌شود.

## Hardening and pilot readiness (Phase 7)
- Production requires Vault (keys), MinIO (recordings), TURN, a real payment gateway and a real SMS provider (**the SMS adapter is not written yet**); the API refuses to start otherwise. See `docs/runbooks/deployment.md`.
- Recording, speech-to-text and AI are switched on only with recorded legal and clinical approval references (platform panel). The clinic manager can always switch them off.
- Backups: `scripts/backup.ts` (encrypted) and `scripts/restore-test.ts`. Load test: `scripts/load-test.ts` (synthetic data).
- Before every release, run:
  ```
  node scripts/release-gate.mjs --with-restore --with-load
  ```
  Human gates are listed in `docs/release/manual-gates.md`.
- Runbooks: `docs/runbooks/` (incident response, backup and restore, deployment, pilot onboarding).

## Attachments, playback and CI (Phase 8)
- Patients and therapists can attach files to messages and homework: PDF, images, or plain text, up to 10 MB. Each file is type-checked from its bytes, virus-scanned (ClamAV in production; uploads are refused while the scanner is down), then stored encrypted. Only the two parties of the case can download it.
- Therapists can listen to complete session recordings inside the case; every play is audited.
- Patients can change an appointment's time themselves, outside the clinic's cancellation window.
- CI: `.github/workflows/ci.yml` runs `node scripts/release-gate.mjs --automated-only`.

## Push notifications (Phase 9)
- Patients and therapists can turn on notifications per device (profile screen). Texts are always neutral; push services only relay encrypted payloads (RFC 8291, VAPID), implemented without extra libraries.
- A delivered push replaces reminder SMS; if push is unavailable (e.g. iPhone without the home-screen app), the SMS is sent. Crisis alerts always go by both.
- Optional configuration: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (`npx tsx scripts/vapid-keys.ts`).

## Job worker, Jalali reports (Phase 10)
- Background jobs (reminders, push/SMS, AI/STT, retention) can run in their own process: `npm run worker` in `apps/api`, with `RUN_JOBS=off` on API instances. Safe with several copies; platform health shows each job's last success.
- Manager reports group by Jalali month by default (Gregorian on request).
- Recording playback is streamed from the server, without a size limit.

## پرداخت واقعی، بازپرداخت، ورود دومرحله‌ای و استقرار (فاز ۱۱)
- درگاه زرین‌پال (`PAYMENT_PROVIDER=zarinpal`): هر کلینیک کد پذیرنده‌ی خودش را در تنظیمات وارد می‌کند و پول مستقیم به حساب کلینیک می‌رود. در توسعه همان درگاه آزمایشی (`mock`) فعال است.
- اگر مراجع پرداخت کند و به سایت برنگردد، سامانه خودش از درگاه می‌پرسد و نوبت را قطعی می‌کند.
- بازپرداخت: MindOS پولی جابه‌جا نمی‌کند؛ مدیر مبلغ را برمی‌گرداند و نتیجه را در بخش «بازپرداخت‌ها» ثبت می‌کند.
- پنل پلتفرم ورود دومرحله‌ای و مدیریت همکاران دارد.
- تقویم هفتگی و تغییر زمان نوبت توسط پذیرش، مرخصی درمانگر، لیست انتظار، نسخه‌های قبلی یادداشت و اعلان‌های داخل برنامه.
- صدای جلسه هم‌زمان با دانلود پخش می‌شود و لازم نیست کل فایل برسد.
- فایل‌های استقرار در `deploy/` و راهنما در `docs/runbooks/deployment.md`.
- **باقی‌مانده:** اتصال به سرویس پیامک. تا آن زمان محیط staging و production بالا نمی‌آید.

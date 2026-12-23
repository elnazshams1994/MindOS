# MindOS — Design System · MASTER

> Source of truth for the patient panel's visual language. Page-specific rules go in `design-system/pages/<page>.md` and override this file.
> Built with the **UI/UX Pro Max** skill (`--design-system "mental health therapy patient app calm private healthcare mobile PWA"`), then adapted to MindOS: Persian, RTL, and the product principles in `اصول-طراحی-پنل-مراجع.pdf`.

## 1. Product feeling
«فضای شخصی و امن درمان، نه نرم‌افزار اداری.» Four principles: calm and simple, full confidentiality, lower stress, accompaniment through the whole therapy path.

What this means on screen:
- One primary action per screen. Everything else is quieter.
- Warm paper background, not clinical white or hospital blue.
- Privacy is shown, not hidden in settings: a small lock line wherever therapy data appears.
- Language speaks to the patient gently ("جلسه‌ی بعدی شما", not "نوبت شماره ۱۲۴۵").

## 2. Style — *Accessible & Ethical* (from the skill)
WCAG AA minimum (AAA for body text where possible), body ≥ 16px, focus rings 3px, touch targets ≥ 48px, semantic HTML, reduced motion respected.

Skill anti-patterns we keep: no neon, no motion-heavy animation, no purple/pink "AI" gradients.

## 3. Colour
Skill suggested calm cyan (#0891B2) + health green. We keep MindOS's existing sage green instead: it is calmer for mental health, already in the app, and the cyan reads as "hospital".

| Token | Hex | Use | Contrast |
|---|---|---|---|
| `--bg` | `#F5F3EE` | page background (warm paper) | — |
| `--surface` | `#FFFFFF` | cards | — |
| `--sage-50` | `#EEF3F0` | soft cards, chips | — |
| `--sage-100` | `#DCE8E2` | progress tracks, selected | — |
| `--primary` | `#3F7D74` | primary buttons, active nav | 4.9:1 on white |
| `--primary-strong` | `#2F625B` | pressed, text links on sage | 7.0:1 on white |
| `--ink` | `#1F2A28` | body text | 14.8:1 |
| `--muted` | `#55625F` | secondary text (never lighter) | 6.2:1 |
| `--line` | `#E3E1DA` | borders, dividers | — |
| `--sand` | `#C9A66B` | warm accent (countdown, progress dot) — decoration only | — |
| `--sand-ink` | `#7A5C24` | text on sand-50 | 6.0:1 |
| `--sand-50` | `#FAF4E8` | gentle highlight cards (payment, policy) | — |
| `--danger` | `#A5473F` | errors, crisis only | 6.1:1 |

Rules: colour never carries meaning alone (always text or icon too). Red only for errors and crisis paths, never for "late homework".

## 4. Typography
Skill pairing (Lora + Raleway) has no Persian glyphs, so: **Vazirmatn** for everything (already bundled via `@fontsource/vazirmatn`).

| Role | Size / weight / line-height |
|---|---|
| Display (greeting) | 24px / 700 / 1.5 |
| H2 (screen title) | 20px / 700 / 1.5 |
| H3 (card title) | 17px / 600 / 1.6 |
| Body | 16px / 400 / 1.85 |
| Small / meta | 14px / 400 / 1.7 (minimum on mobile) |
| Label/nav | 12px / 500 (nav only) |

Persian digits everywhere (`toLocaleString('fa-IR')`). Line length ≤ 70 characters.

## 5. Shape, space, depth
- Spacing scale: 4 · 8 · 12 · 16 · 20 · 24 · 32.
- Radius: cards 20px, controls 14px, chips/pills 999px.
- Shadow: one soft level only — `0 1px 2px rgb(31 42 40 / .04), 0 4px 16px rgb(31 42 40 / .05)`. No heavy elevation.
- Mobile-first, content max-width 560px; desktop centres the column.
- z-index scale: content 0 · sticky header 10 · bottom nav 20 · sheet/dialog 30 · toast 50.

## 6. Icons
Line icons, Lucide set, 24×24 viewBox, stroke 1.75, `currentColor`. **No emoji or Unicode glyphs as icons** (the current bottom nav uses ⌂ ◷ ❋ ✉ ☺ — to be replaced). Direction-aware icons (chevrons, arrows) mirror in RTL.

## 7. Components
- **Hero card** — the one thing that matters now (start treatment / countdown / next session). Sage-tinted, primary button inside.
- **Info card** — white, title row with icon + optional "مشاهده" link (chevron-left), 1–3 lines of content.
- **Privacy line** — lock icon + "فقط شما و درمانگرتان می‌بینید", 14px muted, under therapy data.
- **Bottom nav** — 5 items, icon + label, active = primary colour + soft pill behind icon, `aria-current="page"`, 64px tall + safe area.
- **Quick actions** — 4-up grid of 48px+ tiles.
- **Status chips** — text + icon, never colour only: «انجام شد» ✓, «در انتظار», «مهلت: ۳ روز».
- **Date picker** — `components/DatePicker.tsx`, the only way to choose a day: Jalali month grid, Saturday first, opened from a field (`DatePicker`) or shown inline for booking (`MonthCalendar`). Never a native `type="date"` input, a list of days or day chips. Values stay `YYYY-MM-DD` Gregorian.
- **Timeline** — vertical line on the start side (right in RTL), dots in sand/primary.

## 8. Motion
150–250ms ease-out on colour/opacity/transform only. No auto-playing or looping animation except connection/loading states. Everything off under `prefers-reduced-motion`.

## 9. Dashboard states (from the product brief)
The system picks the state; the patient never chooses it.

| State | Condition | Hero | Bottom nav |
|---|---|---|---|
| New | no booking, no therapist | Start treatment → book first session | خانه · درمانگرها · رزرو · تماس · پروفایل |
| Pending first session | first session booked, not held | Countdown + session details, pre-session forms | same as New |
| Active | ≥ 1 session held | Next session | خانه · جلسات · حافظه درمان · پیام‌ها · پروفایل |

## 10. Pre-delivery checklist
- [ ] No emoji icons; one icon set
- [ ] Contrast ≥ 4.5:1 for text; muted text never lighter than `--muted`
- [ ] Touch targets ≥ 48px; visible focus ring
- [ ] RTL checked: chevrons point the right way, numbers in Persian
- [ ] Privacy line shown wherever therapy data appears
- [ ] Works at 375px with no horizontal scroll; bottom nav never covers content
- [ ] `prefers-reduced-motion` respected

Prototype: `design-system/prototype/patient-panel.html`

## 11. Staff, clinic manager and platform panels
Same tokens, type and icons as the patient panel (tokens now live on `:root`, so every screen shares them). Desk work needs more density, so:

- **Frame** — `components/StaffFrame.tsx` for therapist, reception, clinic manager and platform panels. ≥ 1000px: 252px sidebar (logo, clinic · role, icon + label items, logout at the bottom). Below: sticky top bar with logo and logout, and a sideways-scrolling row of section pills; the current section is scrolled into view.
- **Page title** — every section opens with an H1 (22px / 700) naming it, so people always know where they are.
- **Nav icons** — داشبورد `dashboard` · مراجعان `folder` · برنامه `calendar` · درخواست‌ها `inbox` · ساعات کاری `clock` · پروفایل `user` · ثبت نوبت `calendarPlus` · گزارش‌ها `chart` · درمانگران `users` · کارکنان `briefcase` · حریم خصوصی `shield` · تنظیمات `sliders`. Platform: کلینیک‌ها `building` · هشدارها `bell` · وضعیت فنی `activity` · دسترسی پشتیبانی `key`.
- **Grid** — cards in an auto-fit grid (min 320px), 16px gap, cards without borders, one soft shadow.
- **Tables** — 13px muted header, quiet row lines, row hover; a table never squeezes: its card scrolls sideways (min table width 560px).
- **Widgets** — big number in `--primary-strong` (32px / 700), label beside it, detail lines in 14px.
- **Alerts** — operational alerts on `--sand-50` / `--sand-ink`; crisis only in `--danger` with the alert icon and text, never colour alone.
- **AI drafts** — dashed `--sand` border on `--sand-50` with the label «پیش‌نویس هوش مصنوعی». No purple (§2 anti-pattern).
- **Voice room** — hero-style gradient stage, mic / mic-off icons on the mute button, end call in `--danger`, privacy line in the lobby.
- **Sign-in and onboarding** — `components/AuthCard.tsx`: logo + «فضای امن درمان», one title, one lead line, one primary action; privacy line under the card on the login screen. The OTP field is centred and letter-spaced.
- Persian digits for every count (dashboards, unread counts).

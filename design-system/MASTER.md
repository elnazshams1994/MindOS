# MindOS — Design System · MASTER

> Source of truth for the patient panel's visual language. Page-specific rules go in `design-system/pages/<page>.md` and override this file.
> Built with the **UI/UX Pro Max** skill (`--design-system "mental health therapy patient app calm private healthcare mobile PWA"`), then adapted to MindOS: Persian, RTL, and the product principles in `اصول-طراحی-پنل-مراجع.pdf`.

## 1. Product feeling
«فضای شخصی و امن درمان، نه نرم‌افزار اداری.» Four principles: calm and simple, full confidentiality, lower stress, accompaniment through the whole therapy path.

What this means on screen:
- One primary action per screen. Everything else is quieter.
- One quiet pale navy surface per screen (the hero) carries the next step; everything else sits on a quiet, near-neutral ground.
- Privacy is shown, not hidden in settings: a small lock line wherever therapy data appears.
- Language speaks to the patient gently ("جلسه‌ی بعدی شما", not "نوبت شماره ۱۲۴۵").

## 2. Style — *Accessible & Ethical* (from the skill)
WCAG AA minimum (AAA for body text where possible), body ≥ 16px, focus rings 3px, touch targets ≥ 48px, semantic HTML, reduced motion respected.

Skill anti-patterns we keep: no neon, no motion-heavy animation, no gradients (purple and pink are flat tints, see §3).

## 3. Colour
Chosen by the owner: the palette of Here We Go Therapy (bungalowwebdesign.com, "7 Best Color Palettes for Therapy Websites"): white `#FFFFFF`, lilac `#F8E0F8`, teal `#33808C`, navy `#3B506D`. **No teal: the owner asked for navy in its place and for less lilac.** Use white, navy and its tints; lilac only in small places. No green, coral or honey. Exception: `--danger` `#A5473F` for errors and crisis.

| Token | Hex | Use | Contrast |
|---|---|---|---|
| `--bg`, `--surface` | `#FFFFFF` | page and cards | — |
| `--calm` | `#E9EEF6` | pale navy: hero and sign-in panel only | ink 10.79:1 |
| `--calm-ink` | `#4B5B73` | secondary text on the hero | 5.92:1 |
| `--primary` | `#3B506D` | navy: buttons, logo tile, path line, chart line, active tab | 8.22:1 with white |
| `--primary-strong` | `#2C3E57` | text links, hover | 7.1:1 on sage-100 |
| `--gentle` | `#3B506D` | navy again (name kept): date block, symbol outline | 8.22:1 with white |
| `--care` | `#F0C4F0` | strong lilac, small places: time-left and deadline chips, current step, one icon circle | ink 8.3:1 |
| `--gentle-50` | `#F3F6FA` | palest navy: therapist's note, guide card | — |
| `--accent-50` | `#DFE7F2` | pale navy: own message bubble, active side-nav item, tags | — |
| `--soft` | `#EDF1F7` | soft cards, secondary buttons | — |
| `--sage-100` | `#C6D2E3` | tracks, selected | — |
| `--sky-50` | `#F8E0F8` | lilac `#F8E0F8`: goal card, the only lilac card | — |
| `--sand-50` | `#E9EDF5` | pale navy: payment and policy cards (name kept from v1) | 7.01:1 with sand-ink |
| `--ink` | `#263449` | body text | — |
| `--muted` | `#56647A` | secondary text (never lighter) | 6.0:1 |
| `--line` | `#E6E8EF` | dividers | — |

**Owner's rule: the big card stays quiet, bright colour goes into small things.** Never put the loudest colour on the hero, and do not wash the small accents out. No large dark surfaces; flat colours, no gradients.

### Landing page
`landing.html` / `src/landing.css` use the same colours: pale navy hero and bands, navy buttons and path, lilac only for chips, the current step and the AI-draft outline. It shows the product's own screens; no illustrations or symbols there (the owner found drawings on that page childish).

### Symbols
`components/Symbol.tsx` holds line symbols from psychology: a mind in profile, a tangle becoming one line, two speech bubbles (a tangle answered by a clear line), a seedling growing from a head, a workbook marked Ψ, a brain. Navy outline, lilac idea inside (`#B877BD`), a thin 2px line at every size, at most one per card, always decorative (`aria-hidden`). Not scenery, not furniture, not characters, not filled cartoons: the owner found those childish.

Rules: colour never carries meaning alone (always text or icon too). Red only for errors and crisis paths, never for "late homework".

## 4. Typography
**Vazirmatn** for everything (bundled). Hierarchy comes from weight and size. Decision by the owner: no calligraphic or Naskh display face for large text (Markazi Text was tried and rejected).

| Role | Weight, mobile → desktop |
|---|---|
| Greeting | 800, 26 → 33px |
| Session date (hero) | 800, 30 → 43px |
| Screen title | 800, 24 → 30px |
| Therapist's note | 500, 18 → 21px |
| Card title | 700, 17px |
| Body | 400, 16px / 1.85 |
| Small / meta | 400, 14px |
| Bottom nav label | 500, 11.5px (nav only) |

Persian digits everywhere (`toLocaleString('fa-IR')`). Line length ≤ 70 characters.

## 5. Shape, space, depth
- Spacing scale: 4 · 8 · 12 · 16 · 20 · 24 · 32.
- Radius: hero 24px, cards 12px, inputs 6px, buttons 5px, badges 3px. No pills.
- Depth comes from the quiet pale navy surface, not shadows: cards carry a 1px hairline (`--shadow`) and nothing else.
- Mobile-first, content max-width 640px. ≥ 1000px: white side navigation (248px) and a two-column home (1120px); reading pages keep a 760px column.
- z-index scale: content 0 · sticky header 10 · bottom nav 20 · sheet/dialog 30 · toast 50.

## 6. Icons
Line icons, Lucide set, 24×24 viewBox, stroke 1.75, `currentColor`. **No emoji or Unicode glyphs as icons**. Direction-aware icons (chevrons, arrows) mirror in RTL.

## 7. Components
- **Path line** (`components/PathLine.tsx`) — the signature. One line with the patient's real steps on it: sessions held, or what is left before the first one. Solid navy up to now, dashed after. Only real data; never a score or a percentage of "progress". Used in the hero, the sign-in panel and (vertical) the therapy timeline.
- **Hero** — pale navy; session day set large, one meta line, path line, at most two buttons.
- **No illustrations** of scenery (sun, clouds, hills): tried and rejected by the owner as childish. Cheer comes from colour only.
- **Therapist's note** — the latest approved takeaway as a quotation on palest navy.
- **Info card** — white, title without an icon tile, 1–3 lines.
- **Row list** — related links share one card with dividers instead of a grid of tiles; each has a round icon in its own palette colour.
- **Date block** — day number over month, at the start of every session row.
- **Privacy line** — lock icon + "فقط شما و درمانگرتان می‌بینید", 14px muted, under therapy data.
- **Navigation** — 5 items, icon + label, `aria-current="page"`. Mobile: bottom bar, 64px + safe area. Desktop: white side rail with emergency numbers at the foot, plus «پرداخت‌ها». The current page has a heavier word and a thick navy edge; no filled pill.
- **Status chips** — text + icon, never colour only: «انجام شد» ✓, «در انتظار», «مهلت: ۳ روز».
- **Date picker** — `components/DatePicker.tsx`, the only way to choose a day: Jalali month grid, Saturday first, opened from a field (`DatePicker`) or shown inline for booking (`MonthCalendar`). Never a native `type="date"` input, a list of days or day chips. Values stay `YYYY-MM-DD` Gregorian.
- **Timeline** — vertical line on the start side (right in RTL), dots in navy.

## 8. Motion
150–250ms ease-out on colour/opacity/transform only. No auto-playing or looping animation except connection/loading states. Everything off under `prefers-reduced-motion`.

## 9. Dashboard states (from the product brief)
The system picks the state; the patient never chooses it.

| State | Condition | Hero | Bottom nav |
|---|---|---|---|
| New | no booking, no therapist | Start treatment → book first session | خانه · درمانگرها · رزرو · تماس · پروفایل |
| Pending first session | first session booked, not held | Session date, time left, steps to the first session, pre-session forms | same as New |
| Active | ≥ 1 session held | Next session | خانه · جلسات · حافظه درمان · پیام‌ها · پروفایل |

## 10. Pre-delivery checklist
- [ ] No emoji icons; one icon set
- [ ] Contrast ≥ 4.5:1 for text; muted text never lighter than `--muted`
- [ ] Touch targets ≥ 48px; visible focus ring
- [ ] RTL checked: chevrons point the right way, numbers in Persian
- [ ] Privacy line shown wherever therapy data appears
- [ ] Works at 375px with no horizontal scroll; bottom nav never covers content
- [ ] `prefers-reduced-motion` respected

The styles live in `apps/web/src/theme.css` (look) and `styles.css` (tokens, base). The first prototype, `design-system/prototype/patient-panel.html`, shows v1 and is kept for history.

## 11. Staff, clinic manager and platform panels
Same tokens, type and icons as the patient panel (tokens now live on `:root`, so every screen shares them). Desk work needs more density, so:

- **Frame** — `components/StaffFrame.tsx` for therapist, reception, clinic manager and platform panels. ≥ 1000px: 252px white sidebar (logo, clinic · role, icon + label items, role switch and logout at the bottom). Below: sticky top bar with a «منو» button, and the same sidebar slides in from the right with every section, role switch and logout (Esc, the scrim or a choice closes it). Never a row that scrolls sideways. The current section has a heavier word and a thick navy edge.
- **Page title** — every section opens with an H1 (22px / 700) naming it, so people always know where they are.
- **Nav icons** — داشبورد `dashboard` · مراجعان `folder` · برنامه `calendar` · درخواست‌ها `inbox` · ساعات کاری `clock` · پروفایل `user` · ثبت نوبت `calendarPlus` · گزارش‌ها `chart` · درمانگران `users` · کارکنان `briefcase` · حریم خصوصی `shield` · تنظیمات `sliders`. Platform: داشبورد `dashboard` · کلینیک‌ها `building` · هشدارها `bell` · وضعیت فنی `activity` · دسترسی پشتیبانی `key`.
- **Grid** — cards in an auto-fit grid (min 320px), 16px gap, cards with a hairline.
- **Buttons** — one family for every panel (end of `theme.css`). Filled navy: the one main action. Navy outline: another action. Underlined words: small actions. 5px corners, no shadow, no pale filled button. As wide as its words on a desk screen. One of a few = a joined ruled strip (`.segmented`); several of many = words with a tick box (`.chips`). Red words only for irreversible actions.
- **Patient's account** — `pages/PatientPayments.tsx` at `/payments`: what is unpaid first, past sessions apart from coming ones, then paid sessions as a small cash book with refunds struck through. Same rule for what is due as the reception desk.
- **Rows that open a page** — a bare line icon, no coloured disc.
- **No template look** (owner, 2026-12-25: rows of pill tabs and the usual dashboard table "look like every AI-made app"). Take the form from the object the clinic knows: a patient's file, a cash book, a day's agenda.
- **Patient's file** — `CaseView` in `pages/TherapistClinical.tsx`: an index joined to the edge of one open sheet. Every entry says what the section holds now («۲ هدف فعال»); work waiting for the therapist gets the lilac mark. Entries on the sheet are divided by lines, never cards inside it. Below 860px the index folds into one line.
- **Cash book** — `CashBook` in `pages/CashDesk.tsx`: opening balance, entries in time order, ruled columns for cash and card, totals under a double rule; «تومان» only in the header. Voided entries stay, struck out with the reason.
- **Records** — `components/DataTable.tsx` for every other list: no card around it, a firm navy rule under the column names, first column as the title, no zebra or hover fill. On a phone each row becomes a block with "column: value"; no sideways scrolling.
- **Therapist's link** — `pages/TherapistLink.tsx` at `/t/<code>`: public profile in an `AuthCard`, one primary action; the address stays the same through sign-in, consents and profile, then opens booking and the waiting list.
- **Waiting list** — `pages/Waitlist.tsx`: queue order, preferred times as words, booking opens above the list between two navy rules. Phone numbers stay masked until opened one by one (recorded in the audit log).
- **Small choices** (patient's memory sections, progress measures) — plain words, the current one marked with a lilac highlighter; no pills, no tab bar.
- **Widgets** — big number in `--primary-strong` (32px / 700), label beside it, detail lines in 14px.
- **Platform dashboards** — `pages/PlatformDashboard.tsx`, first page of the platform panel. Both roles: «نیاز به رسیدگی» first, then service status (icon + text). Owner: clinics, sessions, patients, eight weekly columns (oldest at the right), clinics to follow up, team. Support: own open requests and clinics with technical trouble, each with a shortcut to request access. No clinical data and no money.
- **Alerts** — operational alerts on `--sand-50` / `--sand-ink`; crisis only in `--danger` with the alert icon and text, never colour alone.
- **AI drafts** — dashed `--sand` border on `--sand-50` with the label «پیش‌نویس هوش مصنوعی». Not lilac: that colour marks the therapist's own words.
- **Voice room** — hero-style gradient stage, mic / mic-off icons on the mute button, end call in `--danger`, privacy line in the lobby.
- **Sign-in and onboarding** — `components/AuthCard.tsx`: pale navy brand panel (beside the form on desktop, above it on mobile), one title, one lead line, one primary action; privacy line under the card on the login screen. The OTP field is centred and letter-spaced.
- Persian digits for every count (dashboards, unread counts).

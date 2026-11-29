# Calorie Counter — setup

Everything below is free. Total time: ~15 minutes.

## 1. Create a Supabase project

1. Go to https://supabase.com and sign up (GitHub login is easiest).
2. Click **New project**. Pick an org, name it (e.g. `calorie-counter`), set
   a database password (save it somewhere — you won't need it day-to-day,
   Supabase manages auth separately), pick the region closest to you.
3. Wait ~2 minutes for it to provision.
4. **Project Settings → API**. Copy:
   - **Project URL** → paste into `src/config.js` as `SUPABASE_URL`
   - **anon public** key → paste into `src/config.js` as `SUPABASE_ANON_KEY`
   (The anon key is safe to ship in client code — Row Level Security, set
   up in the next step, decides what it can actually read or write.)
5. **SQL Editor → New query**. Paste the entire contents of
   `sql/schema.sql` and click **Run**. This creates the `foods` and
   `food_logs` tables with Row Level Security policies already applied.
6. **Authentication → Providers → Email**: turn **off** "Confirm email".
   This is what makes daily sign-in reliable — with it off, creating your
   account and every sign-in after that use email + password only, and
   Supabase never needs to send an email at all. (An earlier version of
   this app used passwordless one-time-code sign-in instead, but the
   free-tier email sender has a low rate limit and isn't reliable enough
   for something you'll use multiple times a day — password auth sidesteps
   that completely while keeping the same per-user Row Level Security.)
7. Open `calorie-counter/index.html` in a browser (or visit it once it's
   deployed), click **Sign up**, and create your account with an email
   and password (6+ characters). You're signed in immediately — no email
   confirmation step.
8. Lock the app down to just you: **Authentication → Settings**, turn off
   **Allow new users to sign up**. From now on only your existing account
   can sign in.

## 2. Get a free USDA FoodData Central API key

This site is classic branch-deployed GitHub Pages with no build step, so
anything committed to `src/config.js` is served as plain client JS —
visible in the repo, its history, and to anyone who views source on the
live site. USDA (and GitHub's own secret scanning) actively scan public
repos for exactly this pattern and revoke a key within minutes of it
being pushed — which is exactly what happened the first time this app
tried committing the key directly. So the key never goes in `config.js`
at all: it's read server-side by the `usda-proxy` Supabase Edge Function
(`supabase/functions/usda-proxy/index.ts`), which the client calls
instead of hitting USDA directly.

1. Go to https://fdc.nal.usda.gov/api-key-signup.html, fill in first
   name, last name, email — no approval wait, the key is shown
   immediately and emailed to you.
2. Deploy the Edge Function, in the Supabase dashboard (no CLI needed):
   **Edge Functions → Deploy a new function → via Editor**, name it
   `usda-proxy`, and paste in the contents of
   `supabase/functions/usda-proxy/index.ts`. Deploy.
   - (If you prefer the CLI: `supabase functions deploy usda-proxy`
     after `supabase login` and `supabase link`.)
3. Set the key as a secret so the function can read it, without it ever
   appearing in the repo: **Edge Functions → Manage secrets** (or
   `supabase secrets set USDA_API_KEY=your-key-here` via the CLI) — name
   `USDA_API_KEY`, value the key from step 1.

That's it — no key, real or placeholder, belongs in `src/config.js`.
Food search picks the function up automatically the next time the app
calls it; nothing else to redeploy on the client side.

## 3. Open Food Facts

Nothing to do — it's a public API with no key required, already wired up
for both search and barcode lookup.

## 4. Import TACO / TBCA (Brazilian food composition data)

There's no live API for these, so they're imported once into the `foods`
table and then queried like any other cached food:

1. Download the source data:
   - **TACO** (UNICAMP/NEPA, 4th edition) — search "Tabela TACO 4ª edição
     download" for the current official PDF/spreadsheet link from NEPA.
   - **TBCA** (USP) — https://www.tbca.net.br lets you browse and export
     food composition data.
2. Open `sql/taco_tbca_import_template.csv` in Excel/Numbers/Google
   Sheets — it already has the exact column headers the `foods` table
   expects (`source`, `source_id`, `name`, `kcal_100g`, `protein_100g`,
   `fat_100g`, `carbs_100g`, `fiber_100g`). Delete the placeholder
   `REPLACE-WITH-...` row and fill in one row per food from the source
   spreadsheet:
   - `source`: literal `taco` or `tbca`
   - `source_id`: the food's code from the original table — must be
     unique per source
   - the rest: copy the matching nutrient values per 100g
   Leave `brand`, `barcode`, `micros` out entirely — not used for whole
   foods.
3. In Supabase: **Table Editor → foods → Insert → Import data from CSV**,
   upload your filled-in file, map the columns (they should auto-match by
   name), and import.

That's it — the app's search bar will immediately start returning TACO/TBCA
results alongside USDA and Open Food Facts once the table has rows.

## 5. Photo-to-nutrition (optional)

Lets you snap a photo of any Nutrition Facts label — a store-brand item,
a restaurant's printed label, anything with no barcode or database entry
at all — and have it read the numbers off the photo instead of typing
them in by hand. Same reasoning and pattern as the USDA key: the AI
provider's key is read server-side by the `nutrition-label-proxy` Edge
Function, never shipped in client code.

This one has an ongoing (small, per-photo) cost, unlike USDA/Open Food
Facts/TACO which are all free — skip this section entirely if that's not
worth it; everything else in the app works without it, and "Add manually"
is always there as a free fallback.

1. Go to https://console.anthropic.com, create an account, add billing,
   and create an API key under **API Keys**.
2. Deploy the Edge Function the same way as `usda-proxy`: **Edge
   Functions → Deploy a new function → via Editor**, name it
   `nutrition-label-proxy`, paste in the contents of
   `supabase/functions/nutrition-label-proxy/index.ts`, Deploy.
3. **Edge Functions → Manage secrets** — name `ANTHROPIC_API_KEY`, value
   the key from step 1.

The "Foto" button next to search picks the function up automatically —
nothing else to redeploy on the client side.

## 6. Meal photos (optional, free)

A photo of the actual plate attached to a meal — one per (slot, day),
not per item. Free (no AI/API involved, just file storage), but needs its
own table + Storage bucket. Skip this and the "📷 Adicionar foto da
refeição" buttons simply don't appear; everything else works without it.

Run this once in the Supabase SQL Editor — on a fresh project it's
already in `schema.sql`, so this is only needed for a database that
existed before meal photos were added:

1. Paste and run `sql/migrations/016_add_meal_photos.sql`. It creates the
   `meal_photos` table, the private `meal-photos` Storage bucket, and the
   policies scoping both to your own account — all via plain SQL, no
   dashboard clicking needed.

That's it — "📷 Adicionar foto da refeição" appears on every meal card
the next time Plano loads.

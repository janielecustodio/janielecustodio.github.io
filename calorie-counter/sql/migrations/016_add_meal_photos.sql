-- Run this once in the Supabase SQL Editor if your database already
-- exists from before meal photos were added. New setups get this
-- directly from schema.sql and don't need this file.

create table if not exists public.meal_photos (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  slot_id uuid not null references public.meal_plan_slots (id) on delete cascade,
  date date not null,
  photo_path text not null,
  created_at timestamptz not null default now(),
  unique (user_id, slot_id, date)
);

alter table public.meal_photos enable row level security;

drop policy if exists meal_photos_select_own on public.meal_photos;
create policy meal_photos_select_own
  on public.meal_photos for select
  to authenticated
  using (user_id = auth.uid());

drop policy if exists meal_photos_insert_own on public.meal_photos;
create policy meal_photos_insert_own
  on public.meal_photos for insert
  to authenticated
  with check (user_id = auth.uid());

drop policy if exists meal_photos_update_own on public.meal_photos;
create policy meal_photos_update_own
  on public.meal_photos for update
  to authenticated
  using (user_id = auth.uid());

drop policy if exists meal_photos_delete_own on public.meal_photos;
create policy meal_photos_delete_own
  on public.meal_photos for delete
  to authenticated
  using (user_id = auth.uid());

insert into storage.buckets (id, name, public)
values ('meal-photos', 'meal-photos', false)
on conflict (id) do nothing;

drop policy if exists meal_photos_storage_select_own on storage.objects;
create policy meal_photos_storage_select_own
  on storage.objects for select
  to authenticated
  using (bucket_id = 'meal-photos' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists meal_photos_storage_insert_own on storage.objects;
create policy meal_photos_storage_insert_own
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'meal-photos' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists meal_photos_storage_update_own on storage.objects;
create policy meal_photos_storage_update_own
  on storage.objects for update
  to authenticated
  using (bucket_id = 'meal-photos' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists meal_photos_storage_delete_own on storage.objects;
create policy meal_photos_storage_delete_own
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'meal-photos' and (storage.foldername(name))[1] = auth.uid()::text);

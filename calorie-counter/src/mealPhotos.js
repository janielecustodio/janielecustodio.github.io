import { supabase } from "./supabaseClient.js";

const BUCKET = "meal-photos";

// Local Y-M-D, not toISOString().slice(0,10) — that goes through UTC and
// shifts the calendar date for any positive UTC-offset timezone.
function toDateStr(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function objectPath(userId, slotId, dateStr) {
  // The first path segment is the uploader's own user id — every
  // storage policy (see sql/schema.sql) is scoped by exactly this, so
  // nothing else about the path matters for access control.
  return `${userId}/${slotId}/${dateStr}.jpg`;
}

// One photo per (slot, day) for every slot that has one, in a single
// round trip — not one signed-URL request per slot, which would turn
// every Plano render back into the kind of slow, multi-request reload
// already fixed once for the plan's own data.
export async function getMealPhotosForDate(date) {
  const dateStr = toDateStr(date);
  const { data, error } = await supabase.from("meal_photos").select("slot_id, photo_path").eq("date", dateStr);
  if (error) throw error;
  const rows = data || [];
  const bySlot = new Map();
  if (rows.length === 0) return bySlot;
  await Promise.all(
    rows.map(async (row) => {
      const { data: signed, error: signErr } = await supabase.storage.from(BUCKET).createSignedUrl(row.photo_path, 3600);
      if (!signErr) bySlot.set(row.slot_id, signed.signedUrl);
    })
  );
  return bySlot;
}

// Upserted, not appended — adding a photo again the same day for the
// same slot replaces the previous one (same pattern as saveNote).
export async function saveMealPhoto(slotId, date, file) {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const dateStr = toDateStr(date);
  const path = objectPath(user.id, slotId, dateStr);
  const { error: uploadErr } = await supabase.storage
    .from(BUCKET)
    .upload(path, file, { upsert: true, contentType: file.type || "image/jpeg" });
  if (uploadErr) throw uploadErr;
  const { error } = await supabase
    .from("meal_photos")
    .upsert({ user_id: user.id, slot_id: slotId, date: dateStr, photo_path: path }, { onConflict: "user_id,slot_id,date" });
  if (error) throw error;
}

export async function deleteMealPhoto(slotId, date) {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const dateStr = toDateStr(date);
  const path = objectPath(user.id, slotId, dateStr);
  await supabase.storage.from(BUCKET).remove([path]);
  const { error } = await supabase.from("meal_photos").delete().eq("slot_id", slotId).eq("date", dateStr);
  if (error) throw error;
}

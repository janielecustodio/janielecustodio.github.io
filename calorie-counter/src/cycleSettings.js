import { supabase } from "./supabaseClient.js";

// One settings row per user, not day-scoped — same pattern as
// targets.js. Powers the "Ciclo das sementes" slot's auto-selected tab.
export async function getCycleStartDate() {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const { data, error } = await supabase
    .from("cycle_settings")
    .select("cycle_start_date")
    .eq("user_id", user.id)
    .limit(1);
  if (error) throw error;
  return (data && data[0]?.cycle_start_date) || null;
}

export async function saveCycleStartDate(dateStr) {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const { error } = await supabase.from("cycle_settings").upsert(
    { user_id: user.id, cycle_start_date: dateStr, updated_at: new Date().toISOString() },
    { onConflict: "user_id" }
  );
  if (error) throw error;
}

// Day 1 = cycleStartDate itself, repeating every 28 days from there —
// phase 1 covers days 1-14 (the PDF's "dia que menstrua" start), phase 2
// covers days 15-28. Returns null if no start date has been entered yet.
// Shared by planView.js (which phase's tab to default to) and
// shoppingList.js (which phase's seed-pair to shop for this week).
export function cyclePhaseForDate(date, cycleStartDate) {
  if (!cycleStartDate) return null;
  const start = new Date(cycleStartDate + "T00:00:00");
  const target = new Date(date);
  target.setHours(0, 0, 0, 0);
  start.setHours(0, 0, 0, 0);
  const msPerDay = 24 * 60 * 60 * 1000;
  const diffDays = Math.round((target - start) / msPerDay);
  const dayOfCycle = (((diffDays % 28) + 28) % 28) + 1;
  return { dayOfCycle, phase: dayOfCycle <= 14 ? 1 : 2 };
}

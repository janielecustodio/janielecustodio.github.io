import { getMealPlan, logMealPlanItem, unlogMealPlanItem, relogMealPlanItem, getNotesForDate, saveNote } from "./mealPlan.js";
import { getCycleStartDate, saveCycleStartDate } from "./cycleSettings.js";
import { getDayEdits, setItemExcluded, setItemMultiplier, setConfirmed, resetDayEdits } from "./mealPlanDayEdits.js";
import { getEntriesForDate, deleteEntry } from "./log.js";
import { getMealPhotosForDate, saveMealPhoto, deleteMealPhoto } from "./mealPhotos.js";
import { isLocalMode } from "./supabaseClient.js";

const CYCLE_SLOT_TITLE = "Ciclo das sementes";

// The plan's slot/option/item structure is the nutritionist's fixed plan
// — it doesn't change within a session, so there's no reason every tab
// switch or "Registrar tudo" tap (each of which calls renderPlan again)
// should re-fetch the whole thing over the network. Against local mode
// this was never noticeable (no real round trip), but against a real
// Supabase project it was the single biggest chunk of the delay behind
// every interaction feeling like a full reload. A page reload still gets
// a fresh copy, same as main.js's own cache of this same data.
let planStructureCache = null;
async function getCachedMealPlan() {
  if (!planStructureCache) planStructureCache = await getMealPlan();
  return planStructureCache;
}

// Photos are date-scoped (unlike the plan structure above), but still
// not worth re-fetching — each one needs its own signed-URL request on
// top of the row lookup — on every tab switch or confirm for the SAME
// date. Cached per date string; invalidated by date change or by this
// module's own save/delete so the view updates immediately either way.
let photoCacheDateStr = null;
let photoCache = new Map();
async function getCachedMealPhotos(date) {
  const dateStr = toDateStr(date);
  if (photoCacheDateStr !== dateStr) {
    photoCache = await getMealPhotosForDate(date);
    photoCacheDateStr = dateStr;
  }
  return photoCache;
}
function invalidatePhotoCache() {
  photoCacheDateStr = null;
}

function escapeHtml(s) {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

// Local Y-M-D, not toISOString().slice(0,10) — that goes through UTC and
// shifts the calendar date for any positive UTC-offset timezone.
function toDateStr(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Bridges into main.js's existing add-food / edit-entry modals (there's
// only one of each, already fully built for the regular daily log) —
// set once at startup via setAddFoodHandler/setEditFoodLogHandler, so
// this module never has to duplicate that UI. See main.js's call to
// these near its own setAddTarget/openEditModal definitions.
let onAddFoodRequested = null;
let onEditFoodLogRequested = null;
export function setAddFoodHandler(fn) {
  onAddFoodRequested = fn;
}
export function setEditFoodLogHandler(fn) {
  onEditFoodLogRequested = fn;
}

// Which option tab is showing per slot — UI-only state, not persisted.
// Keyed by slot id so it survives the full re-render every action causes
// (same re-render-the-whole-container pattern as renderSummary/renderLog).
// Cleared whenever the viewed date changes (see resetForDate below) so a
// manual tab pick on one day doesn't leak into another — this matters
// most for the cycle slot, whose correct tab is date-dependent.
const activeOptionBySlot = new Map();
// Which alternative is showing for an item-level substitution group (see
// groupItems below) — same lifecycle as activeOptionBySlot: UI-only,
// reset on date change. Keyed by `${option_id}::${substitution_group}`.
const activeSubstituteByGroup = new Map();
// Which substitution groups currently have their "+N opções" picker open.
const expandedGroups = new Set();
// A slot auto-collapses once everything in its active option is logged
// (less scrolling past meals already done), but tapping the header
// always overrides that for the rest of the session — recorded here so
// the auto-collapse doesn't immediately re-hide a slot the person just
// chose to reopen, or vice versa.
const collapseOverrideBySlot = new Map();
// Blocks a second "Registrar tudo" from starting on an option that's
// already mid-log — the disabled DOM attribute alone isn't a reliable
// enough guard against a fast double-tap on a touch device beating the
// first click's re-render, which would otherwise log every item twice.
const loggingInProgress = new Set();
let lastRenderedDateStr = null;
function resetForDate(dateStr) {
  if (dateStr !== lastRenderedDateStr) {
    activeOptionBySlot.clear();
    activeSubstituteByGroup.clear();
    expandedGroups.clear();
    collapseOverrideBySlot.clear();
    lastRenderedDateStr = dateStr;
  }
}

// A single shared file input (declared once in index.html, outside this
// module's own re-rendered container) services every slot's "add photo"
// button — wiring its change handler here, once at module load, rather
// than inside renderPlan's own per-render querySelectorAll wiring, is
// what keeps it from accumulating a duplicate listener on every render:
// that pattern is only safe for elements INSIDE the container, since
// replacing its innerHTML discards their old listeners along with them.
let pendingPhotoSlotId = null;
let pendingPhotoDate = null;
let pendingPhotoContainer = null;
const mealPhotoInput = document.getElementById("meal-photo-input");
mealPhotoInput?.addEventListener("change", async () => {
  const file = mealPhotoInput.files?.[0];
  const slotId = pendingPhotoSlotId;
  const date = pendingPhotoDate;
  const container = pendingPhotoContainer;
  mealPhotoInput.value = "";
  pendingPhotoSlotId = null;
  if (!file || !slotId || !container) return;
  try {
    await saveMealPhoto(slotId, date, file);
    invalidatePhotoCache();
  } catch (err) {
    reportActionError("salvar a foto", err);
  } finally {
    renderPlan(container, date);
  }
});

// Every plan-item action below used to let a thrown error vanish into an
// unhandled promise rejection — the tap visually did nothing (no log, no
// green state) with zero feedback, which is exactly the shape of bug
// reports we couldn't otherwise reproduce. Surfacing it, even crudely,
// turns the next one into an actual error message instead of a guess.
function reportActionError(action, err) {
  console.error(`Plano: ${action} falhou`, err);
  window.alert(`Não foi possível ${action}.\n\n${err?.message || err}`);
}

function groupKey(item) {
  return `${item.option_id}::${item.substitution_group}`;
}

// Splits an option's food items into single rows and substitution
// groups (items sharing a substitution_group, e.g. "Salmão grelhado" /
// "Peito de frango grelhado"). Order follows each group's first
// appearance by order_index.
function groupItems(items) {
  const result = [];
  const seen = new Set();
  for (const item of items) {
    if (!item.substitution_group) {
      result.push({ type: "single", item });
      continue;
    }
    const key = groupKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    const siblings = items.filter((i) => i.substitution_group === item.substitution_group).sort((a, b) => a.order_index - b.order_index);
    result.push({ type: "group", items: siblings });
  }
  return result;
}

// Where a supplement renders, relative to the food items: "inline"
// means it's an ingredient of the recipe it's listed under (e.g.
// collagen blended into a shake, or glutamina dissolved into the
// "Shot") and stays in its normal order_index position among the food
// items — still tagged "Suplemento", just not physically separated.
// "before"/"after" means it's taken as its own dose outside the meal
// and renders in a dedicated block above/below the food items.
function supplementPlacement(item) {
  if (!item.is_supplement) return "inline";
  if (item.supplement_timing === "antes") return "before";
  if (item.supplement_timing === "depois") return "after";
  return "inline";
}

// Applies today's customization (see mealPlanDayEdits.js) to an
// option's template items: items the person swiped away today are
// dropped entirely, and items with a quantity multiplier get their
// macros scaled — everything downstream (grouping, the "all logged"
// check, "Registrar tudo") just sees the resulting list, same as if the
// plan had always been this way for today.
function applyDayEdits(items, dayEdits) {
  return items
    .filter((i) => !dayEdits.excluded_item_ids.includes(i.id))
    .map((i) => {
      const mult = dayEdits.quantity_multipliers[i.id];
      if (!mult || mult === 1) return i;
      return {
        ...i,
        kcal: i.kcal * mult,
        protein_g: i.protein_g * mult,
        fat_g: i.fat_g * mult,
        carbs_g: i.carbs_g * mult,
        _multiplier: mult,
      };
    });
}

// The item actually counted for "all logged" / "Registrar tudo" per
// group: whichever alternative is currently active (default: the one
// with the lowest order_index, i.e. the plan's primary pick) — never
// every alternative, since only one of them is ever meant to be eaten.
function effectiveItems(option) {
  const inline = option.items.filter((i) => supplementPlacement(i) === "inline");
  const before = option.items.filter((i) => supplementPlacement(i) === "before");
  const after = option.items.filter((i) => supplementPlacement(i) === "after");
  const inlineGroups = groupItems(inline);
  const activeInline = inlineGroups.map((g) => {
    if (g.type === "single") return g.item;
    const activeId = activeSubstituteByGroup.get(groupKey(g.items[0]));
    return g.items.find((i) => i.id === activeId) || g.items[0];
  });
  return [...before, ...activeInline, ...after];
}

// Day 1 = cycleStartDate itself, repeating every 28 days from there —
// phase 1 covers days 1-14 (the PDF's "dia que menstrua" start), phase 2
// covers days 15-28. Returns null if no start date has been entered yet.
function cyclePhaseForDate(date, cycleStartDate) {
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

// Picks a sensible default tab the first time a slot is rendered:
// whichever option was already confirmed today, else the lowest option
// number, else just the first option (covers the single-fixed-option
// case where option_number is null).
function defaultActiveOption(slot, dayEditsByOption) {
  const confirmedOption = slot.options.find((o) => dayEditsByOption.get(o.id)?.confirmed);
  if (confirmedOption) return confirmedOption.id;
  const sorted = [...slot.options].sort((a, b) => (a.option_number || 0) - (b.option_number || 0));
  return sorted[0]?.id;
}

// A plan item's row — being listed here already means "part of today's
// menu" (see Registrar tudo for how logging itself works; whether this
// specific item has its own food_logs row is deliberately not tracked
// or shown here — "confirmed" on the whole option is the only state
// that matters, see logAllButton). A pencil button edits its quantity
// (via setItemMultiplier), an X button excludes it from today.
//
// `excludeIds` is every id the X button should exclude at once — for a
// substitution group this is ALL the alternatives, not just the one
// currently showing: otherwise deleting "removes" the active pick only
// to immediately reveal the next alternative in its place (the picker
// already covers "I want a different one" — X means "not eating this
// food slot at all today").
function itemRow(item, { badgeHtml = "", excludeIds = [item.id] } = {}) {
  const supplementTag = item.is_supplement ? `<span class="plan-item-tag">Suplemento</span>` : "";
  const multTag = item._multiplier ? `<span class="plan-item-mult">× ${item._multiplier}</span>` : "";
  // Plan items carry their own kcal/macros already (set once when the
  // plan was built, not looked up fresh at log time) — showing them here
  // too, same as extraItemRow() already does for manually-added foods, so
  // it's visible per item that these numbers exist and get counted, not
  // just a trust-me-it's-in-there total at the end of the day.
  const macros = `${Math.round(item.kcal || 0)} kcal · P ${(item.protein_g || 0).toFixed(0)} · C ${(item.carbs_g || 0).toFixed(0)} · F ${(item.fat_g || 0).toFixed(0)}`;
  return `
    <div class="plan-item-row" data-item-id="${item.id}">
      <div class="plan-item">
        <span class="plan-item-info">
          <span class="plan-item-name">${escapeHtml(item.name)}${supplementTag}</span>
          ${item.quantity_label ? `<span class="plan-item-qty">${escapeHtml(item.quantity_label)}${multTag} · ${macros}</span>` : `<span class="plan-item-qty">${multTag} ${macros}</span>`}
        </span>
        ${badgeHtml}
        <span class="plan-item-actions">
          <button type="button" class="plan-item-edit-btn" data-item-id="${item.id}" aria-label="Editar quantidade" title="Editar quantidade">✎</button>
          <button type="button" class="plan-item-del-btn" data-item-id="${item.id}" data-exclude-ids="${excludeIds.join(",")}" aria-label="Excluir" title="Excluir">✕</button>
        </span>
      </div>
    </div>`;
}

// An "extra" row: something logged for this meal that isn't part of the
// plan at all (added via the "+" button, or from the regular daily log
// while browsing this same date) — same look, but its buttons act on
// the real food_log entry via the bridges into main.js. Always actually
// logged the instant it's added, independent of the option's own
// confirmed state.
function extraItemRow(entry) {
  // A food whose source didn't report a given nutrient (some TACO/recipe
  // rows lack one) stores that macro as null — .toFixed() on null/undefined
  // throws and previously took down the ENTIRE Plano render with it (every
  // slot, every button, no error shown), not just this one row.
  const macros = `P ${(entry.protein_g || 0).toFixed(0)} · C ${(entry.carbs_g || 0).toFixed(0)} · F ${(entry.fat_g || 0).toFixed(0)}`;
  return `
    <div class="plan-item-row" data-entry-id="${entry.id}">
      <div class="plan-item">
        <span class="plan-item-info">
          <span class="plan-item-name">${escapeHtml(entry.foods?.name || "Item")}<span class="plan-item-tag plan-item-tag-extra">Extra</span></span>
          <span class="plan-item-qty">${escapeHtml(entry.quantity_label || `${entry.quantity_g} g`)} · ${Math.round(entry.kcal || 0)} kcal · ${macros}</span>
        </span>
        <span class="plan-item-actions">
          <button type="button" class="plan-extra-edit-btn" data-entry-id="${entry.id}" aria-label="Editar" title="Editar">✎</button>
          <button type="button" class="plan-extra-del-btn" data-entry-id="${entry.id}" aria-label="Excluir" title="Excluir">✕</button>
        </span>
      </div>
    </div>`;
}

// Renders a substitution group: the active alternative as a normal
// logging row, plus a "+N opções" toggle that expands a small picker
// below it listing the others — tapping one makes it the active row.
function substitutionGroupRow(groupItemsList) {
  const key = groupKey(groupItemsList[0]);
  const activeId = activeSubstituteByGroup.get(key);
  const activeItem = groupItemsList.find((i) => i.id === activeId) || groupItemsList[0];
  const altCount = groupItemsList.length - 1;
  const altLabel = altCount === 1 ? "+1 opção" : `+${altCount} opções`;
  const badge = `<button type="button" class="plan-sub-badge" data-group-key="${key}">${altLabel}</button>`;
  const row = itemRow(activeItem, {
    badgeHtml: badge,
    excludeIds: groupItemsList.map((i) => i.id),
  });

  if (!expandedGroups.has(key)) return row;

  const options = groupItemsList
    .filter((i) => i.id !== activeItem.id)
    .map(
      (i) => `
        <button type="button" class="plan-sub-option" data-group-key="${key}" data-item-id="${i.id}">
          <span class="plan-sub-option-name">${escapeHtml(i.name)}</span>
          ${i.quantity_label ? `<span class="plan-sub-option-qty">${escapeHtml(i.quantity_label)}</span>` : ""}
        </button>`
    )
    .join("");
  return `
    ${row}
    <div class="plan-sub-picker">
      <div class="plan-sub-picker-label">Opções disponíveis</div>
      ${options}
    </div>`;
}

function optionBody(option, extraEntries) {
  if (option.items.length === 0 && extraEntries.length === 0) {
    return `<div class="plan-empty">Ainda não cadastrado — envie o print dessa opção.</div>`;
  }
  const before = option.items.filter((i) => supplementPlacement(i) === "before");
  const after = option.items.filter((i) => supplementPlacement(i) === "after");
  const inlineGroups = groupItems(option.items.filter((i) => supplementPlacement(i) === "inline"));

  const beforeList = before.length
    ? `<div class="plan-supplement-divider">Antes da refeição</div>
       <div class="plan-items">${before.map((i) => itemRow(i)).join("")}</div>`
    : "";
  const mainRows = [
    ...inlineGroups.map((g) => (g.type === "single" ? itemRow(g.item) : substitutionGroupRow(g.items))),
    ...extraEntries.map((e) => extraItemRow(e)),
  ];
  const mainList = mainRows.length
    ? `${before.length ? `<div class="plan-supplement-divider">Refeição</div>` : ""}
       <div class="plan-items">${mainRows.join("")}</div>`
    : "";
  const afterList = after.length
    ? `<div class="plan-supplement-divider">Depois da refeição</div>
       <div class="plan-items">${after.map((i) => itemRow(i)).join("")}</div>`
    : "";
  const observations = option.observations
    ? `<div class="plan-observations"><div class="plan-observations-label">Observações</div>${escapeHtml(option.observations)}</div>`
    : "";
  return `
    ${option.option_label ? `<div class="plan-option-label">Opção ${escapeHtml(option.option_label)}</div>` : ""}
    ${beforeList}
    ${mainList}
    ${afterList}
    ${observations}`;
}

// The header button's green/disabled state is driven purely by
// `confirmed` — never by checking whether each item has its own
// food_logs row, which is what let the two silently disagree. Once
// confirmed, a separate "Editar" button appears alongside it — tapping
// that is the only way back into editing a day already registered
// (today's or a past one): it un-confirms so the menu is editable
// again, and the green state only comes back once "Registrar tudo" is
// tapped again, deliberately, to resubmit.
function logAllButton(option, confirmed) {
  if (option.items.length === 0) return "";
  const label = confirmed ? "Tudo registrado" : "Registrar tudo";
  const checkBtn = `
    <button class="plan-log-all-btn" data-option-id="${option.id}" ${confirmed ? "disabled" : ""} title="${label}" aria-label="${label}">
      ✓
    </button>`;
  const editBtn = confirmed
    ? `<button type="button" class="plan-edit-all-btn" data-option-id="${option.id}" title="Editar refeição registrada" aria-label="Editar refeição registrada">✎</button>`
    : "";
  return editBtn + checkBtn;
}

function addFoodButton(slot) {
  return `
    <button type="button" class="plan-add-food-btn" data-meal-type="${slot.meal_type}" title="Adicionar outro alimento" aria-label="Adicionar outro alimento">
      +
    </button>`;
}

// Undoes every exclusion/quantity edit made today for this option, back
// to exactly what the plan says — disabled when there's nothing to undo.
function resetButton(option, dayEdits) {
  const hasEdits = dayEdits.excluded_item_ids.length > 0 || Object.keys(dayEdits.quantity_multipliers).length > 0;
  return `
    <button type="button" class="plan-reset-btn" data-option-id="${option.id}" ${hasEdits ? "" : "disabled"} title="Restaurar plano original" aria-label="Restaurar plano original">
      ↺
    </button>`;
}

function notesSection(slot, note) {
  return `
    <div class="plan-notes">
      <div class="plan-notes-label">Notas</div>
      <textarea class="plan-note-input" data-slot-id="${slot.id}" placeholder="Algum detalhe sobre esta refeição hoje?">${escapeHtml(
        note || ""
      )}</textarea>
    </div>`;
}

// One photo per (slot, day) — a visual record of the actual plate,
// alongside the logged numbers (see mealPhotos.js). Storage isn't
// emulated in local mode (unlike every other table, which localClient
// does emulate), so this is simply left out there rather than offering a
// control that can't actually do anything.
// The add/replace trigger lives in the header now (see photoHeaderButton)
// — this just displays an already-attached photo (with a way to remove
// it); nothing renders here at all until one exists, so a meal with no
// photo doesn't get an empty section taking up space.
function photoSection(slot, photoUrl) {
  if (isLocalMode || !photoUrl) return "";
  return `
    <div class="plan-photo">
      <a href="${photoUrl}" target="_blank" rel="noopener"><img class="plan-photo-img" src="${photoUrl}" alt="Foto da refeição"></a>
      <button type="button" class="plan-photo-del-btn" data-slot-id="${slot.id}">Remover foto</button>
    </div>`;
}

// Small icon-only trigger in the slot header's action row — tapping it
// opens the camera/photo picker directly, no label text, per the
// explicit ask to keep this out of the way at the bottom of the card.
function photoHeaderButton(slot, hasPhoto) {
  if (isLocalMode) return "";
  const label = hasPhoto ? "Trocar foto da refeição" : "Adicionar foto da refeição";
  return `
    <button type="button" class="plan-photo-header-btn" data-slot-id="${slot.id}" title="${label}" aria-label="${label}">
      📷
    </button>`;
}

function cycleDateControl(slot, cycleStartDate, cycleInfo) {
  const phaseText = cycleInfo
    ? `Hoje: dia ${cycleInfo.dayOfCycle} do ciclo — Fase ${cycleInfo.phase}.`
    : "Informe a data de início do ciclo para selecionar a fase automaticamente.";
  return `
    <div class="plan-cycle-tracker">
      <label class="plan-cycle-label">Início do ciclo (dia que menstruou)</label>
      <input type="date" class="plan-cycle-date-input" data-slot-id="${slot.id}" value="${cycleStartDate || ""}">
      <div class="plan-cycle-phase-info">${escapeHtml(phaseText)}</div>
    </div>`;
}

// Picks which of a slot's options is "active" (shown) right now — same
// logic used both to decide what to prefetch day-edits for, and inside
// slotCard itself.
function activeOptionForSlot(slot, dayEditsByOption, cycleStartDate, viewDate) {
  const isCycleSlot = slot.title === CYCLE_SLOT_TITLE;
  const cycleInfo = isCycleSlot ? cyclePhaseForDate(viewDate, cycleStartDate) : null;
  if (!activeOptionBySlot.has(slot.id)) {
    const cycleOptionId = cycleInfo ? slot.options.find((o) => o.option_number === cycleInfo.phase)?.id : null;
    activeOptionBySlot.set(slot.id, cycleOptionId || defaultActiveOption(slot, dayEditsByOption));
  }
  const activeId = activeOptionBySlot.get(slot.id);
  return slot.options.find((o) => o.id === activeId) || slot.options[0];
}

function slotCard(slot, notesBySlot, cycleStartDate, viewDate, dayEditsByOption, extraEntriesBySlotId, photosBySlot) {
  const isCycleSlot = slot.title === CYCLE_SLOT_TITLE;
  const hasTabs = slot.options.length > 1 && slot.options.some((o) => o.option_number != null);
  const cycleInfo = isCycleSlot ? cyclePhaseForDate(viewDate, cycleStartDate) : null;
  const rawActiveOption = activeOptionForSlot(slot, dayEditsByOption, cycleStartDate, viewDate);
  const activeId = rawActiveOption?.id;
  const dayEdits = (rawActiveOption && dayEditsByOption.get(rawActiveOption.id)) || { excluded_item_ids: [], quantity_multipliers: {}, confirmed: false };
  const activeOption = rawActiveOption ? { ...rawActiveOption, items: applyDayEdits(rawActiveOption.items, dayEdits) } : null;
  const extraEntries = extraEntriesBySlotId.get(slot.id) || [];

  // Auto-collapses once the active option has been confirmed, so a
  // finished meal doesn't take up scroll space — tapping the header
  // always overrides this for the rest of the session (see
  // collapseOverrideBySlot above).
  const collapsed = collapseOverrideBySlot.has(slot.id) ? collapseOverrideBySlot.get(slot.id) : dayEdits.confirmed;

  const tabs = hasTabs
    ? `<div class="plan-option-tabs" data-slot-id="${slot.id}">
        ${slot.options
          .map(
            (o) =>
              `<button class="plan-tab ${o.id === activeId ? "active" : ""}" data-option-id="${o.id}">Opção ${o.option_number}</button>`
          )
          .join("")}
      </div>`
    : "";

  const body = collapsed
    ? ""
    : `
      ${isCycleSlot ? cycleDateControl(slot, cycleStartDate, cycleInfo) : ""}
      ${tabs}
      <div class="plan-option-body">${activeOption ? optionBody(activeOption, extraEntries) : ""}</div>
      ${notesSection(slot, notesBySlot.get(slot.id))}
      ${photoSection(slot, photosBySlot.get(slot.id))}`;

  return `
    <div class="plan-slot ${collapsed ? "is-collapsed" : ""}">
      <div class="plan-slot-header">
        <button type="button" class="plan-slot-header-toggle" data-slot-id="${slot.id}" aria-label="${collapsed ? "Expandir" : "Recolher"}">
          <span class="plan-slot-chevron">${collapsed ? "›" : "⌄"}</span>
          <span class="plan-slot-header-text">
            ${slot.time_label ? `<span class="plan-slot-time">${escapeHtml(slot.time_label)}</span>` : ""}
            <span class="plan-slot-title">${escapeHtml(slot.title)}</span>
          </span>
        </button>
        <span class="plan-slot-header-actions">
          ${rawActiveOption ? resetButton(rawActiveOption, dayEdits) : ""}
          ${addFoodButton(slot)}
          ${photoHeaderButton(slot, !!photosBySlot.get(slot.id))}
          ${activeOption ? logAllButton(activeOption, dayEdits.confirmed) : ""}
        </span>
      </div>
      ${body}
    </div>`;
}

export async function renderPlan(container, date) {
  // Only show the loading placeholder on a genuinely empty container
  // (the very first render) — every later call (switching an option tab,
  // confirming, excluding an item, ...) also goes through here, and
  // blanking already-visible content on each of those made the whole
  // view look like it was reloading from scratch on every tap, even
  // though most of what's on screen hasn't changed. Keeping the current
  // content up until the new content is ready reads as instant instead.
  if (!container.firstElementChild) {
    container.innerHTML = `<div class="no-entries">Carregando…</div>`;
  }
  resetForDate(toDateStr(date));

  // A failure here used to leave "Carregando…" on screen forever —
  // nothing past this point ever ran to replace it, so a real backend
  // error (e.g. a database schema out of date on a real Supabase project
  // vs. local mode, which always has the latest tables) looked
  // indistinguishable from "still loading." Same reasoning as the
  // render-step try/catch below: a visible error is strictly better than
  // an indefinite spinner.
  let slots, entries, notesBySlot, cycleStartDate, dayEditsByOption, photosBySlot;
  try {
    // Isolated with its own catch, separate from the rest of this
    // Promise.all — meal_photos is the newest table here, so an account
    // that hasn't run its migration yet would otherwise take the WHOLE
    // Plano view down over a feature it isn't even trying to use, the
    // exact failure mode the outer try/catch exists to surface instead
    // of hide. Degrading to "no photos yet" keeps everything else working
    // regardless of whether that migration has been run.
    const photosPromise = isLocalMode
      ? Promise.resolve(new Map())
      : getCachedMealPhotos(date).catch((err) => {
          console.warn("Plano: meal_photos indisponível (migração pendente?)", err);
          return new Map();
        });
    [slots, entries, notesBySlot, cycleStartDate, photosBySlot] = await Promise.all([
      getCachedMealPlan(),
      getEntriesForDate(date),
      getNotesForDate(date),
      getCycleStartDate(),
      photosPromise,
    ]);

    if (slots.length === 0) {
      container.innerHTML = `<div class="no-entries">Nenhum plano cadastrado ainda.</div>`;
      return;
    }

    // Day-edits (including `confirmed`) are fetched for EVERY option up
    // front, not just the active one — defaultActiveOption needs to know
    // which option (if any) was already confirmed today, to keep showing
    // that one on return visits instead of resetting to the first tab.
    const allOptions = slots.flatMap((slot) => slot.options.map((o) => ({ ...o, slot })));
    dayEditsByOption = new Map();
    await Promise.all(
      allOptions.map(async (opt) => {
        dayEditsByOption.set(opt.id, await getDayEdits(opt.id, date));
      })
    );
  } catch (err) {
    console.error("Plano: não foi possível carregar os dados", err);
    container.innerHTML = `<div class="no-entries">Não foi possível carregar o plano.\n\n${escapeHtml(err?.message || String(err))}</div>`;
    return;
  }

  // Rows logged for a slot's meal_type that aren't one of this plan's
  // own synthetic items — added via "+" (or from the regular daily log
  // while browsing this date) — rendered inline as "extra" rows. When
  // several slots share one meal_type (e.g. "Ciclo das sementes"/"Em
  // jejum"/"Shot"/"Café da manhã" are all breakfast), these used to be
  // keyed by meal_type alone and so rendered redundantly inside EVERY
  // one of those slots' own cards — the same "Peanuts" row showing up
  // under all 4 breakfast cards, not just one, which read as the app
  // double (or quadruple) counting it even though the real total (summed
  // once from food_logs) was always correct. Attributed to just the last
  // slot of that meal_type instead — same convention main.js's daily log
  // uses for the same reason.
  const slotsByMealType = new Map();
  for (const slot of slots) {
    if (!slotsByMealType.has(slot.meal_type)) slotsByMealType.set(slot.meal_type, []);
    slotsByMealType.get(slot.meal_type).push(slot);
  }
  const lastSlotIdByMealType = new Map();
  for (const [mealType, slotList] of slotsByMealType) {
    const last = [...slotList].sort((a, b) => a.order_index - b.order_index).at(-1);
    lastSlotIdByMealType.set(mealType, last.id);
  }
  const extraEntriesBySlotId = new Map();
  for (const e of entries) {
    if (e.foods?.source === "mealplan") continue;
    const slotId = lastSlotIdByMealType.get(e.meal_type);
    if (!slotId) continue;
    if (!extraEntriesBySlotId.has(slotId)) extraEntriesBySlotId.set(slotId, []);
    extraEntriesBySlotId.get(slotId).push(e);
  }

  // A bad row anywhere in here (e.g. a logged food missing a macro field)
  // used to throw mid-render and leave the view frozen on whatever it
  // last showed, with nothing to tell you it had actually crashed — a
  // visible error, however ugly, is strictly better than silence.
  try {
    container.innerHTML = slots
      .map((slot) => slotCard(slot, notesBySlot, cycleStartDate, date, dayEditsByOption, extraEntriesBySlotId, photosBySlot))
      .join("");
  } catch (err) {
    console.error("Plano: render falhou", err);
    container.innerHTML = `<div class="no-entries">Não foi possível exibir o plano.\n\n${escapeHtml(err?.message || String(err))}</div>`;
    return;
  }

  container.querySelectorAll(".plan-slot-header-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const collapsedNow = btn.closest(".plan-slot").classList.contains("is-collapsed");
      collapseOverrideBySlot.set(btn.dataset.slotId, !collapsedNow);
      renderPlan(container, date);
    });
  });

  container.querySelectorAll(".plan-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const slotId = btn.closest(".plan-option-tabs").dataset.slotId;
      activeOptionBySlot.set(slotId, btn.dataset.optionId);
      renderPlan(container, date);
    });
  });

  const itemById = new Map();
  for (const slot of slots) {
    for (const option of slot.options) {
      for (const item of option.items) itemById.set(item.id, { item, slot, option });
    }
  }

  container.querySelectorAll(".plan-log-all-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const option = slots.flatMap((s) => s.options.map((o) => ({ ...o, slot: s }))).find((o) => o.id === btn.dataset.optionId);
      if (!option) return;
      // Synchronous re-entrancy guard, checked and set before anything
      // else — this is what actually prevents a double-tap from logging
      // everything twice, not just the (slower, less reliable) disabled
      // attribute on the button itself.
      if (loggingInProgress.has(option.id)) return;
      loggingInProgress.add(option.id);
      const dayEdits = dayEditsByOption.get(option.id) || { excluded_item_ids: [], quantity_multipliers: {}, confirmed: false };
      const effectiveOption = { ...option, items: applyDayEdits(option.items, dayEdits) };
      btn.disabled = true;
      try {
        // A true reconcile, not just "log whatever's missing" — relogMealPlanItem
        // logs fresh if an item was never logged, or corrects the existing row
        // in place if it was (e.g. edited to a different quantity while this
        // option sat un-confirmed after tapping "Editar"). Either way it's
        // idempotent and safe to call unconditionally for every effective item.
        for (const item of effectiveItems(effectiveOption)) {
          await relogMealPlanItem(item, option.slot.meal_type, date);
        }
        await setConfirmed(option.id, date, true);
      } catch (err) {
        reportActionError("registrar tudo", err);
      } finally {
        loggingInProgress.delete(option.id);
        renderPlan(container, date);
      }
    });
  });

  container.querySelectorAll(".plan-edit-all-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const option = slots.flatMap((s) => s.options.map((o) => ({ ...o, slot: s }))).find((o) => o.id === btn.dataset.optionId);
      if (!option) return;
      try {
        // Un-confirming is the only way back into editing an already-
        // registered meal (today's or a past day's) — the slot stays
        // expanded afterward so the per-item pencil/X buttons and the
        // now-active "Registrar tudo" are immediately visible, not
        // hidden behind the auto-collapse.
        await setConfirmed(option.id, date, false);
        collapseOverrideBySlot.set(option.slot.id, false);
      } catch (err) {
        reportActionError("editar a refeição", err);
      } finally {
        renderPlan(container, date);
      }
    });
  });

  container.querySelectorAll(".plan-add-food-btn").forEach((btn) => {
    btn.addEventListener("click", () => onAddFoodRequested?.(btn.dataset.mealType));
  });

  container.querySelectorAll(".plan-reset-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (btn.disabled) return;
      const option = slots.flatMap((s) => s.options.map((o) => ({ ...o, slot: s }))).find((o) => o.id === btn.dataset.optionId);
      if (!option) return;
      const dayEdits = dayEditsByOption.get(option.id) || { quantity_multipliers: {}, confirmed: false };
      btn.disabled = true;
      try {
        // Items logged at a scaled quantity get relogged at the plan's
        // original amount, but only if this option was actually
        // confirmed (nothing to correct otherwise). Excluded items just
        // reappear — resetDayEdits also clears `confirmed`, since the
        // menu just changed back and needs a fresh confirm either way.
        if (dayEdits.confirmed) {
          for (const [itemId, mult] of Object.entries(dayEdits.quantity_multipliers)) {
            if (mult === 1) continue;
            const found = itemById.get(itemId);
            if (found) await relogMealPlanItem(found.item, option.slot.meal_type, date);
          }
        }
        await resetDayEdits(option.id, date);
      } catch (err) {
        reportActionError("restaurar o plano", err);
      } finally {
        renderPlan(container, date);
      }
    });
  });

  container.querySelectorAll(".plan-sub-badge").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.groupKey;
      if (expandedGroups.has(key)) expandedGroups.delete(key);
      else expandedGroups.add(key);
      renderPlan(container, date);
    });
  });

  container.querySelectorAll(".plan-sub-option").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.groupKey;
      activeSubstituteByGroup.set(key, btn.dataset.itemId);
      expandedGroups.delete(key);
      renderPlan(container, date);
    });
  });

  // Saved on blur, not on every keystroke — a full renderPlan() on each
  // keystroke would be wasteful and risks yanking focus mid-sentence.
  container.querySelectorAll(".plan-note-input").forEach((textarea) => {
    const initial = textarea.value;
    textarea.addEventListener("blur", () => {
      if (textarea.value === initial) return;
      saveNote(textarea.dataset.slotId, date, textarea.value);
    });
  });

  container.querySelectorAll(".plan-cycle-date-input").forEach((input) => {
    input.addEventListener("change", async () => {
      // Clear this slot's cached tab so the new date re-derives the
      // phase fresh, instead of keeping whatever was selected before.
      activeOptionBySlot.delete(input.dataset.slotId);
      await saveCycleStartDate(input.value || null);
      renderPlan(container, date);
    });
  });

  container.querySelectorAll(".plan-photo-header-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      pendingPhotoSlotId = btn.dataset.slotId;
      pendingPhotoDate = date;
      pendingPhotoContainer = container;
      mealPhotoInput?.click();
    });
  });
  container.querySelectorAll(".plan-photo-del-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await deleteMealPhoto(btn.dataset.slotId, date);
        invalidatePhotoCache();
      } catch (err) {
        reportActionError("remover a foto", err);
      } finally {
        renderPlan(container, date);
      }
    });
  });

  // ── Plan item actions (edit quantity / exclude) ─────────────────────
  container.querySelectorAll(".plan-item-del-btn").forEach((btn) => {
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const itemId = btn.dataset.itemId;
      const found = itemById.get(itemId);
      if (!found) return;
      const { item, option } = found;
      // A substitution group's X excludes every alternative, not just
      // the one currently showing — otherwise "deleting" it just
      // reveals the next alternative in its place (see itemRow).
      const excludeIds = (btn.dataset.excludeIds || itemId).split(",");
      try {
        for (const id of excludeIds) await setItemExcluded(option.id, date, id, true);
        // Safe no-op if it was never logged — removes the need to track
        // a separate "is this logged" state just to decide whether to
        // bother calling this.
        await unlogMealPlanItem(item, date);
      } catch (err) {
        reportActionError("excluir o item", err);
      } finally {
        renderPlan(container, date);
      }
    });
  });

  container.querySelectorAll(".plan-item-edit-btn").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const itemId = btn.dataset.itemId;
      const found = itemById.get(itemId);
      if (!found) return;
      const { item, slot, option } = found;
      const dayEdits = dayEditsByOption.get(option.id) || { quantity_multipliers: {}, confirmed: false };
      const current = dayEdits.quantity_multipliers[itemId] || 1;
      const input = window.prompt(
        `${item.name}${item.quantity_label ? ` — ${item.quantity_label}` : ""}\n\nQuantas vezes a porção do plano? (ex.: 2 para dobro, 0.5 para metade)`,
        String(current)
      );
      if (input === null) return;
      const mult = Number(input.replace(",", "."));
      if (!Number.isFinite(mult) || mult <= 0) return;
      (async () => {
        try {
          await setItemMultiplier(option.id, date, itemId, mult);
          // Only correct the real log entry if this option was already
          // confirmed (i.e. actually logged) — otherwise there's nothing
          // to update yet, and the new amount takes effect whenever
          // "Registrar tudo" is next confirmed.
          if (dayEdits.confirmed) {
            const scaled = { ...item, kcal: item.kcal * mult, protein_g: item.protein_g * mult, fat_g: item.fat_g * mult, carbs_g: item.carbs_g * mult };
            await relogMealPlanItem(scaled, slot.meal_type, date);
          }
        } catch (err) {
          reportActionError("editar a quantidade", err);
        } finally {
          renderPlan(container, date);
        }
      })();
    });
  });

  // ── Extra item actions (edit / delete the real food_log entry) ─────
  const entryById = new Map(entries.map((e) => [e.id, e]));
  container.querySelectorAll(".plan-extra-del-btn").forEach((btn) => {
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      try {
        await deleteEntry(btn.dataset.entryId);
      } catch (err) {
        reportActionError("excluir o item", err);
      } finally {
        renderPlan(container, date);
      }
    });
  });

  container.querySelectorAll(".plan-extra-edit-btn").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const entry = entryById.get(btn.dataset.entryId);
      if (entry) onEditFoodLogRequested?.(entry);
    });
  });
}

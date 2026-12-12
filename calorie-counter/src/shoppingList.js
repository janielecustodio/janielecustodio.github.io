import { getMealPlan } from "./mealPlan.js";
import { getCycleStartDate, cyclePhaseForDate } from "./cycleSettings.js";

const CYCLE_SLOT_TITLE = "Ciclo das sementes";

// Exact item-name → category lookup, built by hand from the plan's real
// content (see mealPlanSeed.js/seed_meal_plan_xv.sql) — there's no
// category field in the schema, and a keyword guess would mis-sort
// things like "Leite de amêndoas" (not dairy). Anything not listed here
// (a future plan edit) falls back to "Outros" instead of crashing, so a
// gap just shows up in the wrong bucket rather than breaking the page.
const CATEGORY_BY_NAME = {
  "Frutas vermelhas": "Frutas",
  "Morangos (e frutas vermelhas)": "Frutas",
  Morango: "Frutas",
  Morangos: "Frutas",
  Uva: "Frutas",
  Uvas: "Frutas",
  Banana: "Frutas",
  Kiwi: "Frutas",
  Maçã: "Frutas",
  "Maçã pequena": "Frutas",
  Laranja: "Frutas",
  Tangerina: "Frutas",
  Abacaxi: "Frutas",
  Manga: "Frutas",
  Melancia: "Frutas",
  Melão: "Frutas",

  "Salada de folhas": "Vegetais e legumes",
  "Beterraba, cenoura, abóbora...": "Vegetais e legumes",
  "Batata inglesa cozida": "Vegetais e legumes",
  "Batata doce cozida": "Vegetais e legumes",
  "Sopa de legumes, abóbora, brócolis etc": "Vegetais e legumes",
  "Folha de espinafre crua": "Vegetais e legumes",
  Espinafre: "Vegetais e legumes",
  Couve: "Vegetais e legumes",
  Cebola: "Vegetais e legumes",

  "Iogurte Oikos Triple Zero Plain EUA": "Laticínios e ovos",
  "Queijo gouda": "Laticínios e ovos",
  "Queijo cottage": "Laticínios e ovos",
  "Ovo cozido/mexido": "Laticínios e ovos",
  Ovo: "Laticínios e ovos",

  "Salmão grelhado": "Carnes, peixes e aves",
  "Peito de frango grelhado": "Carnes, peixes e aves",
  "Frango desfiado": "Carnes, peixes e aves",
  "Filé de tilápia grelhado": "Carnes, peixes e aves",

  "Farelo de aveia": "Grãos, cereais e pães",
  "Pão sem glúten": "Grãos, cereais e pães",
  "Arroz branco": "Grãos, cereais e pães",
  "Quinoa em grão cozida": "Grãos, cereais e pães",

  "Semente de abóbora": "Sementes, castanhas e oleaginosas",
  "Semente de abóbora inteira torrada": "Sementes, castanhas e oleaginosas",
  "Semente de linhaça": "Sementes, castanhas e oleaginosas",
  "Semente de girassol": "Sementes, castanhas e oleaginosas",
  "Semente de gergelim": "Sementes, castanhas e oleaginosas",
  "Chia (semente)": "Sementes, castanhas e oleaginosas",
  "Hemp Seeds (semente de cânhamo)": "Sementes, castanhas e oleaginosas",
  "Pasta de Castanha de Caju": "Sementes, castanhas e oleaginosas",
  "Nibs de cacau": "Sementes, castanhas e oleaginosas",

  "Leite de amêndoas": "Bebidas vegetais e shakes",
  "Leite de cânhamo": "Bebidas vegetais e shakes",
  "Orgain Vegan Protein Shake": "Bebidas vegetais e shakes",
  "Suco prensado (rosa, verde, laranja...)": "Bebidas vegetais e shakes",

  "Azeite de oliva": "Temperos e óleos",
  "Canela em pó": "Temperos e óleos",
  Mel: "Temperos e óleos",

  "Barra de proteína RX Bar": "Outros",
  "Pipoca doce ou salgada": "Outros",
};

const CATEGORY_ORDER = [
  "Frutas",
  "Vegetais e legumes",
  "Laticínios e ovos",
  "Carnes, peixes e aves",
  "Grãos, cereais e pães",
  "Sementes, castanhas e oleaginosas",
  "Bebidas vegetais e shakes",
  "Temperos e óleos",
  "Outros",
];

function categoryFor(name) {
  return CATEGORY_BY_NAME[name] || "Outros";
}

// Same "pick the primary alternative" rule used everywhere else an
// option's items are logged/displayed (see planView.js's effectiveItems):
// only one item per substitution_group is ever actually eaten, so only
// the lowest order_index one goes on the shopping list. Supplements and
// plain water are left off here too — they're surfaced separately (see
// supplementNames below) or not at all.
function groceryItems(items) {
  const result = [];
  const seenGroups = new Set();
  for (const item of items.slice().sort((a, b) => a.order_index - b.order_index)) {
    if (item.is_supplement || item.name === "Água") continue;
    if (item.substitution_group) {
      if (seenGroups.has(item.substitution_group)) continue;
      seenGroups.add(item.substitution_group);
    }
    result.push(item);
  }
  return result;
}

// Pulls the per-serving gram/mL amount out of a quantity_label like
// "1 Fatia (38 g)" or "130 g" — the parenthesized form always already
// holds the *total* for that serving, so no further multiplication by
// the "1 Fatia" count is needed. Labels with no parseable amount (e.g.
// "À vontade") return null; the caller shows those without a total.
function parseQuantity(label) {
  if (!label) return null;
  const m = label.match(/\(([\d.,]+)\s*(g|ml)\)/i) || label.match(/^([\d.,]+)\s*(g|ml)\b/i);
  if (!m) return null;
  const amount = parseFloat(m[1].replace(",", "."));
  if (!Number.isFinite(amount)) return null;
  return { amount, unit: m[2].toLowerCase() === "ml" ? "mL" : "g" };
}

function formatAmount(amount, unit) {
  if (amount >= 1000) return `≈${(amount / 1000).toFixed(amount % 1000 === 0 ? 0 : 1)} ${unit === "mL" ? "L" : "kg"}`;
  return `≈${Math.round(amount)} ${unit}`;
}

// Builds a "what do I need to buy this week" list from the plan's own
// template (not today's logged/edited state) — the point is the plan as
// prescribed, same spirit as "assuming I eat every single item".
//
// Slots with more than one option (Café da manhã, Lanche I, Jantar) are
// written as variety across the week, not eaten several times a day
// each, so every option there counts once; a slot with a single option
// (Almoço, Pós-treino) is eaten daily and counts ×7. Ciclo das sementes
// is neither — it's two mutually-exclusive 14-day phases, so only
// whichever phase covers today is used, also ×7 (a week rarely crosses
// the phase boundary). Supplements aren't weekly groceries in the same
// sense (bought in bulk, dosed, not perishable) so they're listed
// separately with no quantity, and plain water is left off entirely.
export async function getShoppingList() {
  const slots = await getMealPlan();
  const cycleStartDate = await getCycleStartDate().catch(() => null);
  const cyclePhase = cyclePhaseForDate(new Date(), cycleStartDate)?.phase ?? 1;

  const totals = new Map(); // name -> { category, amount, unit, vague }
  const supplementNames = new Set();

  for (const slot of slots) {
    for (const option of slot.options) {
      for (const item of option.items) {
        if (item.is_supplement) supplementNames.add(item.name);
      }
    }

    const isCycleSlot = slot.title === CYCLE_SLOT_TITLE;
    const options = isCycleSlot ? slot.options.filter((o) => o.option_number === cyclePhase) : slot.options;
    const timesPerWeek = isCycleSlot ? 7 : options.length > 1 ? 1 : 7;

    for (const option of options) {
      for (const item of groceryItems(option.items)) {
        const category = categoryFor(item.name);
        const qty = parseQuantity(item.quantity_label);
        const entry = totals.get(item.name) || { category, amount: 0, unit: qty?.unit || null, vague: false };
        if (qty && (!entry.unit || entry.unit === qty.unit)) {
          entry.amount += qty.amount * timesPerWeek;
          entry.unit = qty.unit;
        } else {
          entry.vague = true;
        }
        totals.set(item.name, entry);
      }
    }
  }

  const byCategory = new Map();
  for (const [name, entry] of totals) {
    if (!byCategory.has(entry.category)) byCategory.set(entry.category, []);
    byCategory.get(entry.category).push({
      name,
      amountLabel: entry.amount > 0 ? formatAmount(entry.amount, entry.unit) : "à vontade",
    });
  }

  const categories = CATEGORY_ORDER.filter((name) => byCategory.has(name)).map((name) => ({
    name,
    items: byCategory.get(name).sort((a, b) => a.name.localeCompare(b.name, "pt-BR")),
  }));

  return { categories, supplements: [...supplementNames].sort((a, b) => a.localeCompare(b, "pt-BR")) };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function categoryBlock(category) {
  return `
    <div class="shop-category">
      <div class="shop-category-title">${escapeHtml(category.name)}</div>
      ${category.items
        .map(
          (item) => `
        <div class="shop-item-row">
          <span class="shop-item-name">${escapeHtml(item.name)}</span>
          <span class="shop-item-qty">${escapeHtml(item.amountLabel)}</span>
        </div>`
        )
        .join("")}
    </div>`;
}

export async function renderShoppingList(container) {
  container.innerHTML = `<div class="shop-loading">Carregando…</div>`;
  let list;
  try {
    list = await getShoppingList();
  } catch (err) {
    console.error("Lista de compras: falha ao carregar", err);
    container.innerHTML = `<div class="shop-loading">Não foi possível carregar a lista.</div>`;
    return;
  }

  const supplementsBlock = list.supplements.length
    ? `
    <div class="shop-category shop-supplements">
      <div class="shop-category-title">Suplementos (compra avulsa, não semanal)</div>
      ${list.supplements.map((name) => `<div class="shop-item-row"><span class="shop-item-name">${escapeHtml(name)}</span></div>`).join("")}
    </div>`
    : "";

  container.innerHTML = `
    <div class="shop-note">
      Baseado no cardápio do plano para uma semana. Café da manhã, Lanche I e Jantar têm
      várias opções — cada uma conta 1x na semana. Almoço, Pós-treino e Ciclo das
      sementes (fase atual) contam 7x. Itens "à vontade" não têm quantidade definida.
    </div>
    ${list.categories.map(categoryBlock).join("")}
    ${supplementsBlock}
  `;
}

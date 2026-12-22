import fs from "node:fs";

function parseIsoMinutes(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return Math.round(val);
  const s = String(val || "");
  const h = Number((s.match(/(\d+)H/i) || [])[1] || 0);
  const m = Number((s.match(/(\d+)M/i) || [])[1] || 0);
  const total = h * 60 + m;
  return total > 0 ? total : null;
}

function parseServings(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return Math.round(val);
  const n = Number((String(val || "").match(/\d+/) || [])[0]);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 2;
}

function estimateBxlPrice(recipe) {
  const servings = parseServings(recipe.servings ?? recipe.recipeYield);
  const count = Array.isArray(recipe.ingredients) ? recipe.ingredients.length : 0;
  const baseMin = Math.max(3.5, servings * 1.8 + count * 0.25);
  const baseMax = Math.max(baseMin + 1.5, baseMin * 1.35);
  return {
    priceBxlMin: Number(baseMin.toFixed(2)),
    priceBxlMax: Number(baseMax.toFixed(2))
  };
}

export function normalizeRecipe(raw) {
  const url = String(raw.sourceUrl || raw.url || "").toLowerCase();
  const source = raw.source
    || (url.includes("hellofresh") ? "hellofresh"
      : url.includes("marmiton") ? "marmiton"
      : url.includes("750g") ? "750g"
      : url.includes("cuisineaz") ? "cuisineaz"
      : url.includes("delhaize") ? "delhaize"
      : url.includes("colruyt") ? "colruyt"
      : raw.syncStatus ? "hellofresh" : "perso");

  const rawTime = Number(raw.timeMin);
  const timeMin = Number.isFinite(rawTime) && rawTime > 0
    ? Math.round(rawTime)
    : (parseIsoMinutes(raw.totalTime) ?? parseIsoMinutes(raw.prepTime) ?? 25);

  const servings = parseServings(raw.servings ?? raw.recipeYield);

  const nutrition = raw.nutrition || {};
  const macros = {
    kcal: Number(raw.macros?.kcal ?? parseFloat(nutrition.calories) ?? 0) || 0,
    p: Number(raw.macros?.p ?? parseFloat(nutrition.proteinContent) ?? 0) || 0,
    c: Number(raw.macros?.c ?? parseFloat(nutrition.carbohydrateContent) ?? 0) || 0,
    f: Number(raw.macros?.f ?? parseFloat(nutrition.fatContent) ?? 0) || 0
  };

  const minVal = Number(raw.priceBxlMin);
  const maxVal = Number(raw.priceBxlMax);
  const hasPrices = Number.isFinite(minVal) && Number.isFinite(maxVal);
  const prices = hasPrices
    ? { priceBxlMin: minVal, priceBxlMax: maxVal }
    : estimateBxlPrice({ ...raw, servings });

  return {
    ...raw,
    source,
    timeMin,
    servings,
    macros,
    micros: raw.micros || { fibres: "—", fer: "—", potassium: "—" },
    ...prices
  };
}

export function normalizeRecipesFile(filePath = "recipes.json") {
  const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!Array.isArray(data)) throw new Error("recipes.json doit contenir un tableau");
  const normalized = data.map(normalizeRecipe);
  fs.writeFileSync(filePath, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  return normalized.length;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const count = normalizeRecipesFile(process.argv[2] || "recipes.json");
  console.log(`Normalisées : ${count} recettes.`);
}

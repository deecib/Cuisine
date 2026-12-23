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

function detectSourceFromRaw(safeRaw, url) {
  if (url.includes("hellofresh")) return "hellofresh";
  if (url.includes("marmiton")) return "marmiton";
  if (url.includes("bbcgoodfood")) return "bbcgoodfood";
  if (url.includes("750g")) return "750g";
  if (url.includes("cuisineaz")) return "cuisineaz";
  if (url.includes("delhaize")) return "delhaize";
  if (url.includes("colruyt")) return "colruyt";
  if (url.includes("basicfit")) return "basicfit";
  if (safeRaw.source) return String(safeRaw.source);
  if (url) return "web";
  return safeRaw.syncStatus ? "hellofresh" : "perso";
}

function estimateMacrosFromIngredients(ingredients, servings) {
  const safeServings = Math.max(1, Number(servings) || 2);
  const lines = Array.isArray(ingredients) ? ingredients : [];
  let kcal = 0, p = 0, c = 0, f = 0;

  for (const rawLine of lines) {
    const line = String(rawLine || "").toLowerCase();
    const qtyMatch = line.match(/(\d+(?:[.,]\d+)?)\s*(kg|g|ml|cl|l)?/i);
    let qty = qtyMatch ? parseFloat(qtyMatch[1].replace(",", ".")) : 100;
    const unit = (qtyMatch?.[2] || "").toLowerCase();
    if (unit === "kg" || unit === "l") qty *= 1000;
    if (unit === "cl") qty *= 10;
    const factor = Math.min(Math.max(qty / 100, 0.25), 8);

    if (/(poulet|dinde|volaille)/.test(line)) { kcal += 165 * factor; p += 31 * factor; f += 3.6 * factor; }
    else if (/(bœuf|boeuf|steak|haché)/.test(line)) { kcal += 230 * factor; p += 26 * factor; f += 14 * factor; }
    else if (/(saumon|cabillaud|thon|poisson|crevette)/.test(line)) { kcal += 160 * factor; p += 24 * factor; f += 7 * factor; }
    else if (/(œuf|oeuf)/.test(line)) { const n = qtyMatch && !unit ? qty : 1; kcal += 72 * n; p += 6.3 * n; f += 4.8 * n; }
    else if (/(lentille|pois chiche|haricot|tofu)/.test(line)) { kcal += 130 * factor; p += 9 * factor; c += 18 * factor; f += 2.5 * factor; }
    else if (/(riz|pâtes|pates|spaghetti|penne|quinoa|semoule|boulgour)/.test(line)) { kcal += 350 * factor; p += 12 * factor; c += 72 * factor; f += 1.5 * factor; }
    else if (/(pomme de terre|patate)/.test(line)) { kcal += 85 * factor; p += 2 * factor; c += 19 * factor; }
    else if (/(fromage|feta|mozzarella|parmesan|cheddar|chèvre|chevre)/.test(line)) { kcal += 340 * factor; p += 22 * factor; f += 27 * factor; }
    else if (/(huile|beurre|crème|creme)/.test(line)) { kcal += 650 * factor; f += 72 * factor; }
  }

  return {
    kcal: Math.round(kcal / safeServings),
    p: Math.round(p / safeServings),
    c: Math.round(c / safeServings),
    f: Math.round(f / safeServings)
  };
}

function estimateBxlPrice(recipe) {
  const servings = parseServings(recipe.servings ?? recipe.recipeYield);
  const ingredients = Array.isArray(recipe.ingredients) ? recipe.ingredients : [];
  const text = ingredients.join(" ").toLowerCase();

  let extra = 0;
  if (/(saumon|cabillaud|thon|crevette|bœuf|boeuf|steak|agneau|canard)/.test(text)) {
    extra += 2.2;
  } else if (/(poulet|dinde|porc|jambon|lardons|tofu|seitan|steak végétarien)/.test(text)) {
    extra += 1.2;
  }
  if (/(avocat|burrata|feta|parmesan|fromage|noix|pignon|huile d'olive)/.test(text)) {
    extra += 0.8;
  }

  const baseMin = Math.max(4.2, servings * 2.0 + ingredients.length * 0.2 + extra);
  const baseMax = Math.max(baseMin + 1.8, baseMin * 1.32);

  return {
    priceBxlMin: Number(baseMin.toFixed(2)),
    priceBxlMax: Number(baseMax.toFixed(2))
  };
}

export function normalizeRecipe(raw) {
  const safeRaw = raw && typeof raw === "object" ? raw : {};
  const rawUrl = String(safeRaw.sourceUrl || safeRaw.url || "").trim();
  const url = rawUrl.toLowerCase();
  const source = detectSourceFromRaw(safeRaw, url);
  const urlValidated = Boolean(safeRaw.urlValidated);

  const tagsSet = new Set(
    (Array.isArray(safeRaw.tags) ? safeRaw.tags : [])
      .map((t) => String(t || "").trim().toLowerCase())
      .filter(Boolean)
  );
  tagsSet.add(source);
  if (urlValidated) tagsSet.add("url-validee");

  const rawTime = Number(safeRaw.timeMin);
  const timeMin = Number.isFinite(rawTime) && rawTime > 0
    ? Math.round(rawTime)
    : (parseIsoMinutes(safeRaw.totalTime) ?? parseIsoMinutes(safeRaw.prepTime) ?? 25);

  const servings = parseServings(safeRaw.servings ?? safeRaw.recipeYield);
  const nutrition = safeRaw.nutrition || {};

  const rawKcal = Number(safeRaw.macros?.kcal ?? parseFloat(nutrition.calories) ?? 0) || 0;
  const rawP = Number(safeRaw.macros?.p ?? parseFloat(nutrition.proteinContent) ?? 0) || 0;
  const rawC = Number(safeRaw.macros?.c ?? parseFloat(nutrition.carbohydrateContent) ?? 0) || 0;
  const rawF = Number(safeRaw.macros?.f ?? parseFloat(nutrition.fatContent) ?? 0) || 0;

  const hasExistingMacros = (rawKcal + rawP + rawC + rawF) > 0;
  const macros = hasExistingMacros
    ? { kcal: rawKcal, p: rawP, c: rawC, f: rawF }
    : estimateMacrosFromIngredients(safeRaw.ingredients, servings);

  const minVal = Number(safeRaw.priceBxlMin);
  const maxVal = Number(safeRaw.priceBxlMax);
  const hasPrices =
    Number.isFinite(minVal) &&
    Number.isFinite(maxVal) &&
    minVal > 0 &&
    maxVal >= minVal;

  const prices = hasPrices
    ? { priceBxlMin: minVal, priceBxlMax: maxVal }
    : estimateBxlPrice({ ...safeRaw, servings });

  return {
    ...safeRaw,
    source,
    urlValidated,
    validatedUrl: urlValidated ? String(safeRaw.validatedUrl || rawUrl) : "",
    tags: [...tagsSet],
    timeMin,
    servings,
    macros,
    macrosEstimated: hasExistingMacros ? Boolean(safeRaw.macrosEstimated) : true,
    micros: safeRaw.micros || { fibres: "—", fer: "—", potassium: "—" },
    ...prices
  };
}

export function normalizeRecipesFile(filePath = "recipes.json") {
  const rawText = fs.readFileSync(filePath, "utf8");
  const data = JSON.parse(rawText);
  if (!Array.isArray(data)) throw new Error("recipes.json doit contenir un tableau");
  const normalized = data.map(normalizeRecipe);
  fs.writeFileSync(filePath, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  return normalized.length;
}

const isDirectRun =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isDirectRun) {
  const count = normalizeRecipesFile(process.argv[2] || "recipes.json");
  console.log(`Normalisées : ${count} recettes.`);
}

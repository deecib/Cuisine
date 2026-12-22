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
  const url = String(safeRaw.sourceUrl || safeRaw.url || "").toLowerCase();
  const source = detectSourceFromRaw(safeRaw, url);

  const tagsSet = new Set(
    (Array.isArray(safeRaw.tags) ? safeRaw.tags : [])
      .map((t) => String(t || "").trim().toLowerCase())
      .filter(Boolean)
  );
  tagsSet.add(source);

  const rawTime = Number(safeRaw.timeMin);
  const timeMin = Number.isFinite(rawTime) && rawTime > 0
    ? Math.round(rawTime)
    : (parseIsoMinutes(safeRaw.totalTime) ?? parseIsoMinutes(safeRaw.prepTime) ?? 25);

  const servings = parseServings(safeRaw.servings ?? safeRaw.recipeYield);

  const nutrition = safeRaw.nutrition || {};
  const macros = {
    kcal: Number(safeRaw.macros?.kcal ?? parseFloat(nutrition.calories) ?? 0) || 0,
    p: Number(safeRaw.macros?.p ?? parseFloat(nutrition.proteinContent) ?? 0) || 0,
    c: Number(safeRaw.macros?.c ?? parseFloat(nutrition.carbohydrateContent) ?? 0) || 0,
    f: Number(safeRaw.macros?.f ?? parseFloat(nutrition.fatContent) ?? 0) || 0
  };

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
    tags: [...tagsSet],
    timeMin,
    servings,
    macros,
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

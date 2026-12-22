import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const SOURCES_PATH = path.join(ROOT, "sources.txt");
const RECIPES_PATH = path.join(ROOT, "recipes.json");
const MANUAL_LOG_PATH = path.join(ROOT, "needs-manual-paste.log");

// ---------------------------------------------------------------------------
// Nettoyage URL, IDs & source par site
// ---------------------------------------------------------------------------

export function cleanSourceUrl(rawLine) {
  if (!rawLine) return "";
  let s = String(rawLine)
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim();

  const mdMatch = s.match(/\[[^\]]*\]\((https?:\/\/[^)\s]+)/i);
  if (mdMatch) s = mdMatch[1];

  s = s.replace(/^[<\[\(]+|[>\]\)]+$/g, "").trim();

  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      u.hash = "";
      return u.toString();
    } catch {
      return s;
    }
  }
  return "";
}

export function recipeIdFromUrl(rawUrl) {
  const normalized = cleanSourceUrl(rawUrl);
  const digest = crypto
    .createHash("sha256")
    .update(normalized)
    .digest("hex")
    .slice(0, 12);
  return `r-${digest}`;
}

export function detectSource(urlOrObj) {
  const raw =
    typeof urlOrObj === "string"
      ? urlOrObj
      : String(urlOrObj?.sourceUrl || urlOrObj?.url || urlOrObj?.source || "");
  const u = raw.toLowerCase();

  if (u.includes("hellofresh")) return "hellofresh";
  if (u.includes("marmiton")) return "marmiton";
  if (u.includes("bbcgoodfood")) return "bbcgoodfood";
  if (u.includes("750g")) return "750g";
  if (u.includes("delhaize")) return "delhaize";
  if (u.includes("colruyt")) return "colruyt";
  if (u.includes("cuisineaz")) return "cuisineaz";
  if (u.includes("basicfit")) return "basicfit";
  if (/^https?:\/\//.test(u)) return "web";
  if (typeof urlOrObj === "object" && urlOrObj?.source) return String(urlOrObj.source);
  return "perso";
}

// ---------------------------------------------------------------------------
// Nettoyage HTML & entités
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
  "&rsquo;": "’",
  "&lsquo;": "‘",
  "&rdquo;": "”",
  "&ldquo;": "“",
  "&ndash;": "–",
  "&mdash;": "—",
};

function decodeHtmlEntities(str) {
  return String(str)
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(
      /&(?:amp|lt|gt|quot|#39|apos|nbsp|rsquo|lsquo|rdquo|ldquo|ndash|mdash);/gi,
      (m) => NAMED_ENTITIES[m.toLowerCase()] ?? m
    );
}

function stripHtmlToLines(htmlOrText) {
  if (!htmlOrText) return [];
  const raw = Array.isArray(htmlOrText) ? htmlOrText.join("\n") : String(htmlOrText);

  const withBreaks = raw
    .replace(/<\s*li[^>]*>/gi, "\n- ")
    .replace(/<\/\s*(p|li|ul|ol|div|h[1-6])\s*>/gi, "\n")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const decoded = decodeHtmlEntities(withBreaks);

  return decoded
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").replace(/^-\s*/, "").trim())
    .filter(Boolean);
}

function cleanText(val) {
  return stripHtmlToLines(val).join(" ").trim();
}

// ---------------------------------------------------------------------------
// Garde-fou qualité : recettes complètes & en français
// ---------------------------------------------------------------------------

const EN_MARKERS =
  /\b(tbsp|tsp|tablespoons?|teaspoons?|ounces?|shredded|preheat|simmer|boil the|handful of|cup of|chopped|sliced|diced|stir fry)\b/i;
const FR_MARKERS =
  /\b(cuillère|cuilleres|cuillères|ail|oignon|poivre|sel|huile|beurre|eau|pâte|pates|pâtes|four|casserole|poêle|poele|faire revenir|mélanger|melanger|ajouter|égoutter|egoutter)\b/i;

export function validateFrenchCompleteRecipe(recipe, ldLanguage = "") {
  const title = String(recipe?.title || "").trim();
  const ingredients = Array.isArray(recipe?.ingredients) ? recipe.ingredients : [];
  const steps = Array.isArray(recipe?.steps) ? recipe.steps : [];
  const timeMin = Number(recipe?.timeMin) || 0;

  if (!title || title.length < 3 || /^https?:\/\//i.test(title)) {
    return { ok: false, reason: "missing_title" };
  }
  if (ingredients.length < 3) {
    return { ok: false, reason: "incomplete_ingredients" };
  }
  if (steps.length < 2) {
    return { ok: false, reason: "incomplete_steps" };
  }
  if (timeMin <= 0) {
    return { ok: false, reason: "missing_time" };
  }

  const lang = String(ldLanguage || "").toLowerCase();
  if (lang && !lang.startsWith("fr")) {
    return { ok: false, reason: `non_fr_language:${lang}` };
  }

  const corpus = `${title} ${ingredients.join(" ")} ${steps.join(" ")}`;
  const enHits = (corpus.match(new RegExp(EN_MARKERS.source, "gi")) || []).length;
  const frHits = (corpus.match(new RegExp(FR_MARKERS.source, "gi")) || []).length;

  if (enHits >= 2 && frHits === 0) {
    return { ok: false, reason: "non_fr_content" };
  }

  return { ok: true, reason: null };
}

function mergeTags(existingTags, source) {
  const set = new Set(
    (Array.isArray(existingTags) ? existingTags : [])
      .map((t) => String(t || "").trim().toLowerCase())
      .filter(Boolean)
  );
  if (source) set.add(source);
  return [...set];
}

// ---------------------------------------------------------------------------
// Extraction JSON-LD Recipe
// ---------------------------------------------------------------------------

function extractJsonLdRecipes(html) {
  const results = [];
  const scriptRegex =
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    const jsonText = decodeHtmlEntities(match[1]).trim();
    if (!jsonText) continue;

    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      continue;
    }

    const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
    while (queue.length > 0) {
      const node = queue.shift();
      if (!node || typeof node !== "object") continue;

      if (Array.isArray(node["@graph"])) {
        queue.push(...node["@graph"]);
      }

      const type = node["@type"];
      const isRecipe =
        type === "Recipe" ||
        (Array.isArray(type) && type.includes("Recipe"));

      if (isRecipe) {
        results.push(node);
      }
    }
  }

  return results;
}

function parseIsoDurationMinutes(iso) {
  if (!iso || typeof iso !== "string") return null;
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?/i);
  if (!m) return null;
  const hours = Number(m[1] || 0);
  const mins = Number(m[2] || 0);
  const total = hours * 60 + mins;
  return total > 0 ? total : null;
}

function parseServings(yieldVal) {
  if (!yieldVal) return 2;
  const str = Array.isArray(yieldVal) ? yieldVal.join(" ") : String(yieldVal);
  const m = str.match(/(\d+)/);
  return m ? Math.max(1, Number(m[1])) : 2;
}

function parseInstructions(instructions) {
  if (!instructions) return [];
  const items = Array.isArray(instructions) ? instructions : [instructions];
  const steps = [];

  for (const item of items) {
    if (typeof item === "string") {
      steps.push(...stripHtmlToLines(item));
    } else if (item && typeof item === "object") {
      if (item["@type"] === "HowToSection" && Array.isArray(item.itemListElement)) {
        for (const sub of item.itemListElement) {
          steps.push(...parseInstructions(sub));
        }
      } else if (item.text) {
        steps.push(...stripHtmlToLines(item.text));
      } else if (item.name) {
        steps.push(...stripHtmlToLines(item.name));
      }
    }
  }

  return steps.filter(Boolean);
}

async function fetchRecipeFromUrl(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; CuisineSyncBot/1.0; +https://github.com/deecib/Cuisine)",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "fr-BE,fr;q=0.9",
      },
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const html = await res.text();
    const recipes = extractJsonLdRecipes(html);
    const ld = recipes[0];
    if (!ld) {
      throw new Error("No JSON-LD Recipe found");
    }

    const title = cleanText(ld.name);
    const ingredients = (Array.isArray(ld.recipeIngredient) ? ld.recipeIngredient : [])
      .map((i) => cleanText(i))
      .filter(Boolean);
    const steps = parseInstructions(ld.recipeInstructions);

    const prep = parseIsoDurationMinutes(ld.prepTime) || 0;
    const cook = parseIsoDurationMinutes(ld.cookTime) || 0;
    const total = parseIsoDurationMinutes(ld.totalTime) || prep + cook || 0;
    const servings = parseServings(ld.recipeYield);

    const nutrition = ld.nutrition && typeof ld.nutrition === "object" ? ld.nutrition : {};
    const kcal = parseInt(String(nutrition.calories || "0").replace(/[^\d]/g, ""), 10) || 0;
    const p = parseInt(String(nutrition.proteinContent || "0").replace(/[^\d]/g, ""), 10) || 0;
    const c = parseInt(String(nutrition.carbohydrateContent || "0").replace(/[^\d]/g, ""), 10) || 0;
    const f = parseInt(String(nutrition.fatContent || "0").replace(/[^\d]/g, ""), 10) || 0;

    const source = detectSource(url);
    const candidate = {
      id: recipeIdFromUrl(url),
      title,
      source,
      sourceUrl: url,
      timeMin: total,
      servings,
      priceBxlMin: 4.5,
      priceBxlMax: 7.5,
      favorite: false,
      tags: mergeTags([source], source),
      macros: { kcal, p, c, f },
      micros: {
        fibres: "—",
        fer: "—",
        potassium: "—",
      },
      ingredients,
      steps,
      syncStatus: "auto_ldjson",
      syncError: null,
    };

    const check = validateFrenchCompleteRecipe(candidate, ld.inLanguage);
    if (!check.ok) {
      throw new Error(`Rejected (${check.reason})`);
    }

    return candidate;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Lecture sources.txt & fusion sécurisée avec recipes.json
// ---------------------------------------------------------------------------

async function readSources() {
  const raw = await fs.readFile(SOURCES_PATH, "utf8");
  const lines = raw.split(/\r?\n/);
  const urls = [];
  const seen = new Set();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const cleaned = cleanSourceUrl(trimmed);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    urls.push(cleaned);
  }

  return urls;
}

function isMalformedEntry(entry) {
  if (!entry || typeof entry !== "object") return true;
  if (entry.syncStatus === "needs_manual_paste") return true;
  const hasIngredients = Array.isArray(entry.ingredients) && entry.ingredients.length >= 3;
  const hasSteps = Array.isArray(entry.steps) && entry.steps.length >= 2;
  return !hasIngredients || !hasSteps;
}

function sanitizeExistingEntry(entry) {
  const cleanedUrl = entry.sourceUrl ? cleanSourceUrl(entry.sourceUrl) : "";
  const next = { ...entry };

  if (cleanedUrl) {
    next.sourceUrl = cleanedUrl;
    if (next.id === "r-aHR0cHM6" || next.id === "r-4oCLW2h0") {
      next.id = recipeIdFromUrl(cleanedUrl);
    }
  }

  next.source = detectSource(next);
  next.tags = mergeTags(next.tags, next.source);

  if (Array.isArray(next.steps)) {
    next.steps = next.steps.flatMap((s) => stripHtmlToLines(s));
  }
  if (Array.isArray(next.ingredients)) {
    next.ingredients = next.ingredients.map((i) => cleanText(i)).filter(Boolean);
  }

  return next;
}

async function main() {
  const urls = await readSources();

  let existing = [];
  try {
    const content = await fs.readFile(RECIPES_PATH, "utf8");
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed)) existing = parsed;
  } catch {
    existing = [];
  }

  const cleanedExisting = [];
  const seenIds = new Set();
  const seenUrls = new Set();

  for (const item of existing) {
    const sanitized = sanitizeExistingEntry(item);
    if (isMalformedEntry(sanitized)) continue;
    if (seenIds.has(sanitized.id)) continue;
    if (sanitized.sourceUrl && seenUrls.has(sanitized.sourceUrl)) continue;

    seenIds.add(sanitized.id);
    if (sanitized.sourceUrl) seenUrls.add(sanitized.sourceUrl);
    cleanedExisting.push(sanitized);
  }

  const manualFailures = [];
  let addedCount = 0;

  for (const url of urls) {
    const id = recipeIdFromUrl(url);
    if (seenIds.has(id) || seenUrls.has(url)) {
      continue;
    }

    try {
      const recipe = await fetchRecipeFromUrl(url);
      if (seenIds.has(recipe.id)) continue;

      cleanedExisting.push(recipe);
      seenIds.add(recipe.id);
      seenUrls.add(url);
      addedCount += 1;
      console.log(`[OK] ${recipe.id} (${recipe.source}) — ${recipe.title}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      manualFailures.push(`${url} # ${reason}`);
      console.warn(`[SKIP] ${url} (${reason})`);
    }
  }

  await fs.writeFile(
    RECIPES_PATH,
    `${JSON.stringify(cleanedExisting, null, 2)}\n`,
    "utf8"
  );

  if (manualFailures.length > 0) {
    await fs.writeFile(
      MANUAL_LOG_PATH,
      `${manualFailures.join("\n")}\n`,
      "utf8"
    );
  }

  console.log(
    `Done. Total recipes: ${cleanedExisting.length} (added: ${addedCount}, failed: ${manualFailures.length})`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

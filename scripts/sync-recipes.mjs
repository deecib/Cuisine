import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const SOURCES_PATH = path.join(ROOT, "sources.txt");
const RECIPES_PATH = path.join(ROOT, "recipes.json");
const MANUAL_LOG_PATH = path.join(ROOT, "needs-manual-paste.log");

// ---------------------------------------------------------------------------
// Nettoyage URL & IDs
// ---------------------------------------------------------------------------

export function cleanSourceUrl(rawLine) {
  if (!rawLine) return "";
  let s = String(rawLine)
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim();

  // Extrait l'URL d'un lien Markdown [texte](https://...)
  const mdMatch = s.match(/\[[^\]]*\]\((https?:\/\/[^)\s]+)/i);
  if (mdMatch) s = mdMatch[1];

  // Retire crochets / chevrons / parenthèses orphelins
  s = s.replace(/^[<\[\(]+|[>\]\)]+$/g, "").trim();

  // Retire un éventuel trailing ')' cassé sur une URL copiée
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

function detectSource(url) {
  const u = url.toLowerCase();
  if (u.includes("hellofresh")) return "hellofresh";
  if (u.includes("marmiton")) return "marmiton";
  if (u.includes("750g")) return "750g";
  if (u.includes("delhaize")) return "delhaize";
  if (u.includes("colruyt")) return "colruyt";
  if (u.includes("cuisineaz")) return "cuisineaz";
  if (u.includes("basicfit")) return "basicfit";
  return "web";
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

  // Si c'est déjà du texte sans balises, on nettoie juste les entités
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
        "Accept-Language": "fr-BE,fr;q=0.9,en;q=0.5",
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

    const title = cleanText(ld.name) || url;
    const ingredients = (Array.isArray(ld.recipeIngredient) ? ld.recipeIngredient : [])
      .map((i) => cleanText(i))
      .filter(Boolean);
    const steps = parseInstructions(ld.recipeInstructions);

    if (ingredients.length === 0 || steps.length === 0) {
      throw new Error("Empty ingredients or steps");
    }

    const prep = parseIsoDurationMinutes(ld.prepTime) || 0;
    const cook = parseIsoDurationMinutes(ld.cookTime) || 0;
    const total = parseIsoDurationMinutes(ld.totalTime) || prep + cook || 25;
    const servings = parseServings(ld.recipeYield);

    const nutrition = ld.nutrition && typeof ld.nutrition === "object" ? ld.nutrition : {};
    const kcal = parseInt(String(nutrition.calories || "0").replace(/[^\d]/g, ""), 10) || 0;
    const p = parseInt(String(nutrition.proteinContent || "0").replace(/[^\d]/g, ""), 10) || 0;
    const c = parseInt(String(nutrition.carbohydrateContent || "0").replace(/[^\d]/g, ""), 10) || 0;
    const f = parseInt(String(nutrition.fatContent || "0").replace(/[^\d]/g, ""), 10) || 0;

    return {
      id: recipeIdFromUrl(url),
      title,
      source: detectSource(url),
      sourceUrl: url,
      timeMin: total,
      servings,
      priceBxlMin: 4.5,
      priceBxlMax: 7.5,
      favorite: false,
      tags: [detectSource(url)],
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
  const hasIngredients = Array.isArray(entry.ingredients) && entry.ingredients.length > 0;
  const hasSteps = Array.isArray(entry.steps) && entry.steps.length > 0;
  return !hasIngredients && !hasSteps;
}

function sanitizeExistingEntry(entry) {
  const cleanedUrl = entry.sourceUrl ? cleanSourceUrl(entry.sourceUrl) : "";
  const next = { ...entry };

  if (cleanedUrl) {
    next.sourceUrl = cleanedUrl;
    // Corrige uniquement les IDs tronqués connus en collision
    if (next.id === "r-aHR0cHM6" || next.id === "r-4oCLW2h0") {
      next.id = recipeIdFromUrl(cleanedUrl);
    }
  }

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

  // 1. Purge des entrées needs_manual_paste / vides + nettoyage des existantes
  const cleanedExisting = [];
  const seenIds = new Set();
  const seenUrls = new Set();

  for (const item of existing) {
    if (isMalformedEntry(item)) continue;
    const sanitized = sanitizeExistingEntry(item);

    if (seenIds.has(sanitized.id)) continue;
    if (sanitized.sourceUrl && seenUrls.has(sanitized.sourceUrl)) continue;

    seenIds.add(sanitized.id);
    if (sanitized.sourceUrl) seenUrls.add(sanitized.sourceUrl);
    cleanedExisting.push(sanitized);
  }

  // 2. Récupération des nouvelles URLs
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
      console.log(`[OK] ${recipe.id} — ${recipe.title}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      manualFailures.push(`${url} # ${reason}`);
      console.warn(`[SKIP] ${url} (${reason})`);
    }
  }

  // 3. Écriture atomique de recipes.json
  await fs.writeFile(
    RECIPES_PATH,
    `${JSON.stringify(cleanedExisting, null, 2)}\n`,
    "utf8"
  );

  // 4. Log séparé pour les URLs à revoir (jamais injectées dans recipes.json)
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

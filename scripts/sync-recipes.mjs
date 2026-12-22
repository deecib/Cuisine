import fs from "node:fs/promises";

const urls = (await fs.readFile("sources.txt", "utf8"))
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter((s) => s && !s.startsWith("#"));

let existing = [];
try {
  existing = JSON.parse(await fs.readFile("recipes.json", "utf8"));
  if (!Array.isArray(existing)) existing = [];
} catch {
  existing = [];
}

const byUrl = new Map(existing.filter((r) => r?.sourceUrl).map((r) => [r.sourceUrl, r]));
const withoutUrl = existing.filter((r) => !r?.sourceUrl);

for (const url of urls) {
  const prev = byUrl.get(url) ?? {};
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; CuisineSync/1.0)",
        "Accept-Language": "fr-BE,fr;q=0.9",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const html = await res.text();
    const blocks = [
      ...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi),
    ];

    let recipe = null;
    for (const m of blocks) {
      try {
        const data = JSON.parse(m[1].trim());
        const items = Array.isArray(data)
          ? data
          : Array.isArray(data?.["@graph"])
            ? data["@graph"]
            : [data];
        recipe = items.find((x) => {
          const t = x?.["@type"];
          return t === "Recipe" || (Array.isArray(t) && t.includes("Recipe"));
        });
        if (recipe) break;
      } catch {
        // Ignore malformed JSON-LD blocks
      }
    }

    if (!recipe) throw new Error("No JSON-LD Recipe");

    const ingredients = (Array.isArray(recipe.recipeIngredient) ? recipe.recipeIngredient : [])
      .map((x) => String(x).trim())
      .filter(Boolean);

    const rawSteps = Array.isArray(recipe.recipeInstructions) ? recipe.recipeInstructions : [];
    const steps = rawSteps
      .flatMap((s) => {
        if (typeof s === "string") return [s];
        if (Array.isArray(s?.itemListElement)) {
          return s.itemListElement.map((el) => el?.text ?? el?.name ?? "");
        }
        return [s?.text ?? s?.name ?? ""];
      })
      .map((t) => String(t).trim())
      .filter(Boolean);

    byUrl.set(url, {
      ...prev,
      id: prev.id ?? `r-${Buffer.from(url).toString("base64url").slice(0, 8)}`,
      title: String(recipe.name ?? prev.title ?? url).trim(),
      sourceUrl: url,
      ingredients,
      steps,
      syncStatus: "auto_ldjson",
      syncError: null,
    });
  } catch (err) {
    byUrl.set(url, {
      ...prev,
      id: prev.id ?? `r-${Buffer.from(url).toString("base64url").slice(0, 8)}`,
      title: prev.title ?? url,
      sourceUrl: url,
      ingredients: Array.isArray(prev.ingredients) ? prev.ingredients : [],
      steps: Array.isArray(prev.steps) ? prev.steps : [],
      syncStatus: "needs_manual_paste",
      syncError: String(err?.message ?? err),
    });
  }
}

const output = [...withoutUrl, ...byUrl.values()];
await fs.writeFile("recipes.json", JSON.stringify(output, null, 2) + "\n", "utf8");

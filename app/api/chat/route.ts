import fs from "fs";
import path from "path";
import OpenAI from "openai";

type Lang = "nl" | "en" | "de";
type Intent =
  | "greeting"
  | "product_info"
  | "ingredients"
  | "certifications"
  | "usage"
  | "compatibility"
  | "comparison"
  | "product_recommendation"
  | "routine_recommendation"
  | "bundle_contents"
  | "general_skincare"
  | "support"
  | "other";

type LocalizedText = Record<Lang, string>;

type Product = {
  id: string;
  title: string;
  price?: string | null;
  currency?: string;
  url: string;
  image?: string | null;
  variant_id?: number | null;
  available_for_sale?: boolean;
  type?: string | null;
  routine_step?: string | null;
  volume_ml?: number | null;
  volume_fl_oz?: number | null;
  description: LocalizedText;
  usage: LocalizedText;
  when_to_use: LocalizedText;
  skin_types: string[];
  concerns: string[];
  key_ingredients: string[];
  active_percentages: Record<string, string>;
  inci: string[];
  inci_raw: string;
  aroma?: string | null;
  claims: {
    supplier_original_en?: string[];
    approved: Record<Lang, string[]>;
    prohibited_wording?: string[];
  };
  certifications: {
    vegan: boolean | null;
    gluten_free: boolean | null;
    nut_free: boolean | null;
    allergen_label_free: boolean | null;
    fragrance_free: boolean | null;
    supplier_declared_fragrance_free?: boolean | null;
    dermatologically_tested: boolean | null;
    cosmos: string | null;
    natural_origin_percentage: number | null;
    organic_percentage: number | null;
    cruelty_free?: boolean | null;
  };
  pao?: string | null;
  regional_availability?: string | null;
  safety: {
    patch_test?: boolean;
    sun_sensitivity?: boolean;
    avoid_eye_area?: boolean;
    beginner_frequency?: string | null;
    avoid_same_routine_with?: string[];
    warning_nl?: string;
    warning_en?: string;
    warning_de?: string;
  };
  compatibility: {
    pairs_well_with?: string[];
    avoid_same_routine_with?: string[];
  };
  ai_detection?: {
    aliases?: string[];
    misspellings?: string[];
    customer_language_examples?: string[];
    do_not_recommend_when?: string[];
    [key: string]: unknown;
  };
  verification: {
    status: string;
    conflicts: string[];
    requires_manual_review: boolean;
  };
  source?: {
    supplier_product_name?: string;
    [key: string]: unknown;
  };
};

type Bundle = {
  id: string;
  name: string;
  old_names?: string[];
  type?: string | null;
  target?: string | null;
  price?: string | null;
  currency?: string;
  url: string;
  image?: string | null;
  variant_id?: number | null;
  routing_priority?: number;
  description?: Partial<Record<Lang, string>>;
  how_to_use?: Partial<Record<Lang, string>>;
  product_ids: string[];
  bundle_products?: Array<{
    id: string;
    title: string;
    url: string;
    image?: string | null;
  }>;
  derived_certification_summary?: Record<string, boolean>;
  ai_detection?: {
    quiz_route?: string[];
    misspellings?: string[];
    recognize_old_names_but_do_not_display_them?: string[];
    [key: string]: unknown;
  };
  safety?: {
    spf_included?: boolean;
    manual_review_note?: string | null;
    [key: string]: unknown;
  };
};

type ProductCatalog = {
  catalog_version: string;
  policy: Record<string, unknown>;
  ingredient_glossary?: Record<string, LocalizedText>;
  products: Product[];
};

type BundleCatalog = {
  catalog_version: string;
  global_rules?: Record<string, unknown>;
  bundles: Bundle[];
};

type ChatAction =
  | {
      type: "OPEN_URL";
      label: string;
      url: string;
    }
  | {
      type: "ROUTINE_CARD";
      label: string;
      title: string;
      url: string;
      image?: string;
      price?: string;
    };

type ResolverResult = {
  intent: Intent;
  product_ids: string[];
  bundle_ids: string[];
  confidence: number;
  needs_clarification: boolean;
  clarification_question: string;
};

type AnswerResult = {
  reply: string;
  product_ids: string[];
  bundle_ids: string[];
  handoff: "none" | "quiz" | "support";
};

type ConversationContext = {
  product_ids: string[];
  bundle_ids: string[];
  intent: Intent | null;
  skin_concern: SimpleRoutineTarget | null;
};

type RequestBody = {
  message?: unknown;
  history?: unknown;
  context?: unknown;
  lang?: unknown;
  sessionId?: unknown;
};

type RateState = { count: number; resetAt: number };

const QUIZ_URL = "https://sovahcare.com/pages/find-your-routine";
const SUPPORT_URL = "https://sovahcare.com/pages/contact";
const MAX_MESSAGE_LENGTH = 1600;
const MAX_HISTORY_ITEMS = 6;
const MAX_HISTORY_ITEM_LENGTH = 600;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_REQUESTS = 30;
const DEBUG = process.env.SOVAH_DEBUG === "1";
const RESOLVER_MODEL = process.env.SOVAH_RESOLVER_MODEL || "gpt-5-nano";
const ANSWER_MODEL = process.env.SOVAH_ANSWER_MODEL || "gpt-5-mini";

const productsPath = path.join(process.cwd(), "data", "product_catalog.json");
const bundlesPath = path.join(process.cwd(), "data", "bundle_catalog.json");
const productCatalog = JSON.parse(
  fs.readFileSync(productsPath, "utf8")
) as ProductCatalog;
const bundleCatalog = JSON.parse(
  fs.readFileSync(bundlesPath, "utf8")
) as BundleCatalog;

const productsById = new Map(productCatalog.products.map((p) => [p.id, p]));
const bundlesById = new Map(bundleCatalog.bundles.map((b) => [b.id, b]));
const productIds = productCatalog.products.map((p) => p.id);
const bundleIds = bundleCatalog.bundles.map((b) => b.id);
const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;
const rateStates = new Map<string, RateState>();

validateCatalogs();

function validateCatalogs(): void {
  if (!productCatalog.products.length) {
    throw new Error("product_catalog.json contains no products");
  }
  if (!bundleCatalog.bundles.length) {
    throw new Error("bundle_catalog.json contains no bundles");
  }

  const seenProducts = new Set<string>();
  for (const product of productCatalog.products) {
    if (seenProducts.has(product.id)) {
      throw new Error(`Duplicate product ID: ${product.id}`);
    }
    seenProducts.add(product.id);
  }

  const seenBundles = new Set<string>();
  for (const bundle of bundleCatalog.bundles) {
    if (seenBundles.has(bundle.id)) {
      throw new Error(`Duplicate bundle ID: ${bundle.id}`);
    }
    seenBundles.add(bundle.id);

    for (const productId of bundle.product_ids) {
      if (!productsById.has(productId)) {
        throw new Error(
          `Bundle ${bundle.name} references unknown product ID ${productId}`
        );
      }
      if (productId === "sun-protection-spf50-stick-no-tint") {
        throw new Error(`SPF is not allowed in bundle ${bundle.name}`);
      }
    }
  }
}

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  const configured = (process.env.SOVAH_ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const exact = new Set([
    "https://sovahcare.com",
    "https://www.sovahcare.com",
    ...configured,
  ]);
  if (exact.has(origin)) return true;
  return (
    /^https:\/\/[a-z0-9-]+\.myshopify\.com$/i.test(origin) ||
    /^https:\/\/[a-z0-9-]+\.shopifypreview\.com$/i.test(origin)
  );
}

function buildCorsHeaders(origin: string | null, extra?: Record<string, string>) {
  const safeOrigin = isAllowedOrigin(origin)
    ? origin!
    : "https://sovahcare.com";
  return {
    "Access-Control-Allow-Origin": safeOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers":
      "X-SOVAH-AI-Used, X-SOVAH-Catalog-Version",
    "Cache-Control": "no-store",
    Vary: "Origin",
    "X-SOVAH-Catalog-Version": productCatalog.catalog_version,
    ...extra,
  };
}

function jsonResponse(
  payload: unknown,
  status: number,
  origin: string | null,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...buildCorsHeaders(origin, extraHeaders),
    },
  });
}

export async function OPTIONS(req: Request) {
  return new Response(null, {
    status: 204,
    headers: buildCorsHeaders(req.headers.get("origin")),
  });
}

export async function GET(req: Request) {
  return jsonResponse(
    {
      ok: true,
      service: "SOVAH AI chat",
      catalogVersion: productCatalog.catalog_version,
      bundleCatalogVersion: bundleCatalog.catalog_version,
      products: productCatalog.products.length,
      bundles: bundleCatalog.bundles.length,
      aiConfigured: Boolean(openai),
    },
    200,
    req.headers.get("origin"),
    { "X-SOVAH-AI-Used": "0" }
  );
}

function getClientIp(req: Request): string {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown"
  );
}

function allowRequest(ip: string): boolean {
  const now = Date.now();
  const existing = rateStates.get(ip);
  if (!existing || existing.resetAt <= now) {
    rateStates.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (existing.count >= RATE_LIMIT_REQUESTS) return false;
  existing.count += 1;
  return true;
}

function normalize(text: string): string {
  return (text || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s+%-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function safeString(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function parseHistory(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().slice(0, MAX_HISTORY_ITEM_LENGTH))
    .filter(Boolean)
    .slice(-MAX_HISTORY_ITEMS);
}

function parseConversationContext(value: unknown): ConversationContext {
  const empty: ConversationContext = {
    product_ids: [],
    bundle_ids: [],
    intent: null,
    skin_concern: null,
  };

  if (!value || typeof value !== "object") return empty;

  const raw = value as Record<string, unknown>;
  const product_ids = Array.isArray(raw.product_ids)
    ? unique(
        raw.product_ids
          .filter((item): item is string => typeof item === "string")
          .filter((id) => productsById.has(id))
      ).slice(0, 3)
    : [];

  const bundle_ids = Array.isArray(raw.bundle_ids)
    ? unique(
        raw.bundle_ids
          .filter((item): item is string => typeof item === "string")
          .filter((id) => bundlesById.has(id))
      ).slice(0, 2)
    : [];

  const allowedIntents: Intent[] = [
    "greeting",
    "product_info",
    "ingredients",
    "certifications",
    "usage",
    "compatibility",
    "comparison",
    "product_recommendation",
    "routine_recommendation",
    "bundle_contents",
    "general_skincare",
    "support",
    "other",
  ];

  const intent =
    typeof raw.intent === "string" && allowedIntents.includes(raw.intent as Intent)
      ? (raw.intent as Intent)
      : null;

  const skin_concern = typeof raw.skin_concern === "string" && SIMPLE_ROUTINE_TARGETS.includes(raw.skin_concern as SimpleRoutineTarget) ? raw.skin_concern as SimpleRoutineTarget : null;
  return { product_ids, bundle_ids, intent, skin_concern };
}

function detectLanguage(message: string, forced: unknown): Lang {
  if (forced === "nl" || forced === "en" || forced === "de") return forced;
  const text = normalize(message);
  const de = [
    "ich",
    "meine haut",
    "welche",
    "was ist",
    "pickel",
    "trocken",
    "empfindlich",
    "verwenden",
  ];
  const en = [
    "my skin",
    "which",
    "what is",
    "how do i",
    "dry skin",
    "breakouts",
    "sensitive",
  ];
  const nl = [
    "mijn huid",
    "welke",
    "wat zit",
    "hoe gebruik",
    "droge huid",
    "puistjes",
    "gevoelig",
  ];
  const score = (signals: string[]) =>
    signals.reduce((sum, signal) => sum + (text.includes(signal) ? 1 : 0), 0);
  const deScore = score(de);
  const enScore = score(en);
  const nlScore = score(nl);
  if (deScore > enScore && deScore > nlScore) return "de";
  if (enScore > nlScore) return "en";
  return "nl";
}

function tr(lang: Lang, nl: string, en: string, de: string): string {
  return lang === "nl" ? nl : lang === "de" ? de : en;
}

function allProductAliases(product: Product): string[] {
  return unique(
    [
      product.title,
      product.id,
      product.source?.supplier_product_name || "",
      ...(product.ai_detection?.aliases || []),
      ...(product.ai_detection?.misspellings || []),
    ]
      .map((item) => normalize(String(item)))
      .filter(Boolean)
  );
}

function allBundleAliases(bundle: Bundle): string[] {
  return unique(
    [
      bundle.name,
      bundle.id,
      ...(bundle.old_names || []),
      ...(bundle.ai_detection?.quiz_route || []),
      ...(bundle.ai_detection?.misspellings || []),
      ...(bundle.ai_detection?.recognize_old_names_but_do_not_display_them || []),
    ]
      .map((item) => normalize(String(item)))
      .filter(Boolean)
  );
}

function scoreAliasMatch(message: string, alias: string, isTitle: boolean): number {
  if (!alias) return 0;
  if (message === alias) return 140 + Math.min(alias.length, 50);
  if (isTitle && message.includes(alias)) return 115 + Math.min(alias.length, 50);
  if (alias.length >= 9 && message.includes(alias)) {
    return 70 + Math.min(alias.length, 40);
  }
  return 0;
}

function deterministicProductMatches(message: string): Product[] {
  const text = normalize(message);
  const scored = productCatalog.products
    .map((product) => {
      let score = 0;
      const title = normalize(product.title);
      for (const alias of allProductAliases(product)) {
        score = Math.max(score, scoreAliasMatch(text, alias, alias === title));
      }
      return { product, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) return [];
  const top = scored[0].score;
  const close = scored.filter((item) => item.score >= top - 4);
  if (close.length > 1 && top < 130) return [];
  return scored.filter((item) => item.score >= top - 20).slice(0, 3).map((x) => x.product);
}

function explicitlyMentionedProducts(message: string): Product[] {
  const text = normalize(message);
  return productCatalog.products
    .map((product) => {
      const positions = allProductAliases(product)
        .filter((alias) => alias.length >= 8)
        .map((alias) => text.indexOf(alias))
        .filter((position) => position >= 0);
      return {
        product,
        position: positions.length ? Math.min(...positions) : -1,
      };
    })
    .filter((item) => item.position >= 0)
    .sort((a, b) => a.position - b.position)
    .map((item) => item.product);
}

function hasExplicitProductMention(message: string): boolean {
  return explicitlyMentionedProducts(message).length > 0;
}

function deterministicBundleMatches(message: string): Bundle[] {
  const text = normalize(message);
  const scored = bundleCatalog.bundles
    .map((bundle) => {
      let score = 0;
      const name = normalize(bundle.name);
      for (const alias of allBundleAliases(bundle)) {
        score = Math.max(score, scoreAliasMatch(text, alias, alias === name));
      }
      return { bundle, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) return [];
  const top = scored[0].score;
  const close = scored.filter((item) => item.score >= top - 4);
  if (close.length > 1 && top < 130) return [];
  return scored.filter((item) => item.score >= top - 20).slice(0, 2).map((x) => x.bundle);
}


function stripHistoryPrefix(item: string): string {
  return item.replace(/^(user|assistant):\s*/i, "").trim();
}

function latestAssistantMessage(history: string[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    if (/^assistant:/i.test(history[i])) {
      return stripHistoryPrefix(history[i]);
    }
  }
  return "";
}

function recentProductsFromHistory(history: string[]): Product[] {
  for (let i = history.length - 1; i >= 0; i--) {
    const matches = deterministicProductMatches(stripHistoryPrefix(history[i]));
    if (matches.length) return matches;
  }
  return [];
}

function recentBundlesFromHistory(history: string[]): Bundle[] {
  for (let i = history.length - 1; i >= 0; i--) {
    const matches = deterministicBundleMatches(stripHistoryPrefix(history[i]));
    if (matches.length) return matches;
  }
  return [];
}

function requestedProductDetailIntent(message: string, bundles: Bundle[]): Intent | null {
  const text = normalize(message);
  if (/(ingredient|\binci\b|inhaltsstoff|zusammensetzung)/.test(text)) return "ingredients";
  if (/(wat zit|wat bevat|bevat het|contains|what is in|what s in|was ist drin|was ist enthalten)/.test(text)) {
    return bundles.length ? "bundle_contents" : "ingredients";
  }
  if (/(vegan|gluten|nut free|noten|\bnoot\b|allergen|parfum|fragrance|cosmos|organic|organisch|natural origin|natuurlijke oorsprong|dermatologisch|cruelty|dierproef|certific|keurmerk)/.test(text)) return "certifications";
  if (/(combin|kombin|samen gebruik|use together|pair with|layer .* with|mix .* with|past (?:dit|dat|die|het|deze) .*bij|vertrag.* sich|zusammen (?:verwend|benutz|anwend|auftrag))/.test(text)) return "compatibility";
  if (/(hoe (?:vaak|gebruik|breng|moet)|wanneer gebruik|gebruikswijze|how (?:often|.*\b(?:use|apply)\b)|when .*\b(?:use|apply)\b|wie (?:oft|benutz|verwend|trag|wend|wird)|wann .*\b(?:benutz|verwend|auftrag|auftragen|anwenden)|anwendung|voor of na|before or after|morgens oder abends|ochtend of avond)/.test(text)) return "usage";
  if (/(verschil|unterschied|compare|comparison|versus|\bvs\b|welke is beter|which is better|welche[rs]? ist besser)/.test(text)) return "comparison";
  return null;
}

function isContextDependentFollowUp(message: string): boolean {
  const text = normalize(message);
  if (!text || text.length > 180) return false;

  return (
    /^(ja|ja graag|graag|doe maar|zeker|prima|ok|oke|vertel|leg uit|meer uitleg|ga door|yes|yes please|please do|go ahead|sure|tell me more|explain|continue|ja bitte|mach das|gern|gerne|erklar|weiter|waarom(?: dan| precies)?|why(?: is that| though)?|warum(?: denn| genau)?|weshalb)$/.test(text) ||
    (text.split(" ").length < 4 && Boolean(simpleRoutineTarget(message))) ||
    /\b(die|dat|deze|daarover|daarmee|erover|hetzelfde|hem|that|this|those|it|them|dazu|daruber|das|dieses|diesen|ihn|damit)\b/.test(text)
  );
}

function inferFollowUpIntent(
  message: string,
  history: string[],
  products: Product[],
  bundles: Bundle[],
  previousIntent: Intent | null
): Intent {
  const explicit = requestedProductDetailIntent(message, bundles);
  if (explicit) return explicit;
  if (/^(waarom|why|warum|weshalb)\b/.test(normalize(message))) {
    // Answer the reason for the last statement without silently changing entities.
    if (previousIntent) return previousIntent;
  }
  return previousIntent ||
    requestedProductDetailIntent(latestAssistantMessage(history), bundles) ||
    (bundles.length ? "bundle_contents" : products.length ? "product_info" : "general_skincare");
}

function isSovahSampleIdentification(message: string): boolean {
  const text = normalize(message);
  const isSampleWord = /\b(?:samples?|proefmonster(?:s|tje)?|proefverpakking|produktprobe|cremeprobe|probe|probchen)\b/.test(text);
  const isSovahSachet = /\bsovah\b/.test(text) && /\b(?:zakje|sachet|tutchen|probepackung)\b/.test(text);
  if (!isSampleWord && !isSovahSachet) return false;
  if (/\b(?:ander merk|andere merk|another brand|different brand|third party|anderen? marke|fremdmarke|cerave|la roche posay|nivea|the ordinary|eucerin|cetaphil|clinique)\b/.test(text)) return false;
  return /(?:welk[ea]? (?:creme|product)|wat (?:is|zit)|which (?:cream|product)|what (?:cream|product|is)|welche[rs]? (?:creme|produkt)|was ist|was steckt|welche.*probe|gekregen|received|bekommen|erhalten|(?:welk[ea]?|welches?|which).*?(?:sample|probe|probchen|proefmonster))/.test(text) &&
    !/(kan ik .*krijgen|can i (?:get|order)|mochte.*bestellen|wie.*bestellen|bestel.*sample)/.test(text);
}

function buildConversationContext(
  intent: Intent,
  products: Product[],
  bundles: Bundle[],
  skin_concern: SimpleRoutineTarget | null
): ConversationContext {
  return {
    intent,
    skin_concern,
    product_ids: unique(products.map((product) => product.id)).slice(0, 3),
    bundle_ids: unique(bundles.map((bundle) => bundle.id)).slice(0, 2),
  };
}

function isExplicitQuizRequest(message: string): boolean {
  return /(huidquiz|huid quiz|huidtest|skin quiz|skincare quiz|routine finder|find your routine|hautquiz|haut quiz|hauttest)/.test(
    normalize(message)
  );
}

function colloquialSinglePurchaseRequest(message: string): boolean {
  const text = normalize(message);
  return /\b(?:als ik (?:maar|slechts) (?:een|1) (?:ding|item|product) (?:koop|neem|kies)|if i (?:only |just )?(?:buy|get|pick|choose) (?:only |just )?one (?:thing|item|product)|wenn ich (?:nur|blo[ßs]) (?:(?:ein|eins) (?:ding|produkt)|eine sache) (?:kaufe|nehme|wahle))\b/.test(text);
}

function explicitProductLimit(message: string): 1 | 2 | null {
  const text = normalize(message);
  if (colloquialSinglePurchaseRequest(message)) return 1;
  if (!/\b(?:product(?:en|s)?|produkt(?:e)?)\b/.test(text)) return null;
  if (/(?:een of twee|one or two|ein oder zwei|1 (?:of|or|oder|tot) 2|1 2)\b/.test(text)) return 2;
  const quantifier = /\b(?:maar|slechts|alleen|maximaal|hooguit|precies|only|just|at most|up to|exactly|maximum|no more than|nur|hochstens|maximal|genau) (een|one|ein(?:en)?|1|twee|two|zwei|2)\s+(?:sovah[ -])?(?:product(?:en|s)?|produkte?)/.exec(text);
  if (!quantifier) {
    if (/\b(?:twee|two|zwei|2) (?:sovah[ -])?(?:producten|products|produkte)\b/.test(text)) return 2;
    return null;
  }
  return /^(een|one|ein(?:en)?|1)$/.test(quantifier[1]) ? 1 : 2;
}

function isLimitedProductRecommendationRequest(message: string): boolean {
  const text = normalize(message);
  const mentionsProducts = /(product|producten|products|produkt|produkte)/.test(text);
  const asksForOneOrTwo =
    /(1\s*[-–]?\s*2|1\s*(of|or|to|tot)\s*2|one or two|een of twee|ein oder zwei).{0,45}(product|producten|products|produkt|produkte)/.test(
      text
    ) ||
    /(product|producten|products|produkt|produkte).{0,45}(1\s*[-–]?\s*2|1\s*(of|or|to|tot)\s*2|one or two|een of twee|ein oder zwei)/.test(
      text
    );
  const rejectsFullRoutine =
    /(do not want|dont want|don't want|no|without).{0,35}(full|complete|whole)?.{0,15}routine/.test(
      text
    ) ||
    /(geen|niet|zonder).{0,35}(volledige|complete|hele)?.{0,15}routine/.test(text) ||
    /(keine|ohne).{0,35}(vollstandige|komplette|ganze)?.{0,15}routine/.test(text);

  return explicitProductLimit(message) === 2 || (mentionsProducts && (asksForOneOrTwo || rejectsFullRoutine));
}

function isProductSeekingConcernRequest(message: string): boolean {
  const text = normalize(message);
  return (
    /(wat helpt|wat kan ik gebruiken|wat gebruik ik|welk product|wat raad je aan|tegen mijn|tegen [a-z]|helpt tegen|product voor)/.test(
      text
    ) ||
    /(what helps|what product helps|what can i use|which product|what do you recommend|product for|helps with)/.test(
      text
    ) ||
    /(was hilft|was kann ich verwenden|welches produkt|was empfiehlst du|produkt gegen|produkt fur)/.test(
      text
    )
  );
}

function isExplicitSimpleRoutineRequest(message: string): boolean {
  const text = normalize(message);
  const asksForSimple =
    /(simpele|eenvoudige|makkelijke|basis|starter|simple|easy|basic|minimal|einfache).{0,30}routine/.test(
      text
    ) ||
    /(routine).{0,30}(simpele|eenvoudige|makkelijke|basis|starter|simple|easy|basic|minimal|einfache)/.test(
      text
    ) ||
    /(2\s*[-–]?\s*stappen|twee stappen|two\s*[-–]?\s*step|zwei schritte).{0,30}routine/.test(
      text
    );

  return asksForSimple && Boolean(simpleRoutineTarget(message));
}

function isExplicitFullRoutineRequest(message: string): boolean {
  const text = normalize(message);
  const asksForFull =
    /(volledige|complete|hele|uitgebreide|full|whole|comprehensive|vollstandige|komplette|ganze).{0,30}routine/.test(
      text
    ) ||
    /(routine).{0,30}(volledige|complete|hele|uitgebreide|full|whole|comprehensive|vollstandige|komplette|ganze)/.test(
      text
    );

  return asksForFull && Boolean(simpleRoutineTarget(message));
}

const SIMPLE_ROUTINE_TARGETS = ["dry", "normal", "sensitive", "oily", "combination", "aging", "acne", "dull"] as const;
type SimpleRoutineTarget = typeof SIMPLE_ROUTINE_TARGETS[number];

function simpleRoutineTarget(message: string): SimpleRoutineTarget | null {
  const text = normalize(message);
  if (/\b(acne|breakouts?|blemishes|pimples|puistjes?|onzuiverheden|unreinheiten?|pickel)\b/.test(text)) {
    return "acne";
  }
  if (/(gecombineerde huid|gemengde huid|combination skin|mischhaut|^gecombineerd$|^gemengd$|^combination$|^misch$)/.test(text)) {
    return "combination";
  }
  if (/(gevoelige huid|sensitive skin|empfindliche haut|reactieve huid|reactive skin|^gevoelig$|^sensitive$|^empfindlich$)/.test(text)) {
    return "sensitive";
  }
  if (/(vette huid|oily skin|fettige haut|glimmende huid|shiny skin|^vet$|^vettig$|^oily$|^fettig$)/.test(text)) {
    return "oily";
  }
  if (/(rijpe huid|huidveroudering|fijne lijntjes|rimpels|mature skin|aging skin|ageing skin|fine lines|wrinkles|reife haut|hautalterung|falten)/.test(text)) {
    return "aging";
  }
  if (/(doffe huid|vermoeide huid|meer glow|pigmentvlekken|ophelderen|dull skin|tired-looking skin|lack of glow|dark spots?|brightening|hyperpigmentation|fahle haut|mude haut|pigmentflecken|aufhellen)/.test(text)) {
    return "dull";
  }
  if (/(normale huid|normal skin|normale haut|^normaal$|^normal$)/.test(text)) {
    return "normal";
  }
  if (/(droge huid|hydratatie|vochtarme huid|diepe hydratatie|wangen trekken na het wassen|huid schilfert in de winter|dry skin|hydration|deep hydration|dehydrated skin|cheeks feel tight after washing|skin flakes in winter|trockene haut|feuchtigkeit|dehydrierte haut|haut schuppt im winter|wangen spannen nach dem waschen|^droog$|^dry$|^trocken$)/.test(text)) {
    return "dry";
  }
  return null;
}

function simpleRoutineForTarget(target: SimpleRoutineTarget | null): Bundle | null {
  if (!target) return null;
  const bundleIdByTarget: Record<SimpleRoutineTarget, string> = {
    dry: "simple-dry-routine",
    normal: "simple-normal-skin-routine",
    sensitive: "simple-sensitive-skin-routine",
    oily: "simple-oily-skin-routine",
    combination: "simple-combination-skin-routine",
    aging: "simple-aging-skin-routine",
    acne: "simple-acne-routine",
    dull: "simple-dull-skin-routine",
  };
  return bundlesById.get(bundleIdByTarget[target]) || null;
}

function simpleRoutineForMessage(message: string): Bundle | null {
  return simpleRoutineForTarget(simpleRoutineTarget(message));
}

function fullRoutineForMessage(message: string): Bundle | null {
  const target = simpleRoutineTarget(message);
  if (!target) return null;
  const bundleIdByTarget: Record<SimpleRoutineTarget, string> = {
    dry: "dry-skin-routine",
    normal: "normal-skin-routine",
    sensitive: "sensitive-skin-routine",
    oily: "oily-skin-routine",
    combination: "combination-skin-routine",
    aging: "aging-skin-routine",
    acne: "acne-skin-routine",
    dull: "dull-skin-routine",
  };
  return bundlesById.get(bundleIdByTarget[target]) || null;
}

function isSimpleRoutine(bundle: Bundle): boolean {
  return bundle.id.startsWith("simple-");
}

const ADD_ON_PRODUCT_IDS = new Set([
  "acne-spot-care",
  "aha-peeling-concentrate-exfoliating-face-serum",
  "dark-spot-face-cream-kojic",
  "smoothing-eye-cream",
]);

function isAddOnProduct(product: Product): boolean {
  return ADD_ON_PRODUCT_IDS.has(product.id);
}

function addOnForMessage(message: string): Product | null {
  const text = normalize(message);
  let productId: string | null = null;
  if (/\b(acne|breakouts?|blemishes|pimples|puistjes?|onzuiverheden|unreinheiten?|pickel)\b/.test(text)) {
    productId = "acne-spot-care";
  } else if (/(oogzone|oogcontour|donkere kringen|wallen|eye area|eye contour|dark circles|puffiness|augenpartie|augenringe)/.test(text)) {
    productId = "smoothing-eye-cream";
  } else if (/(donkere vlekken|donkere plekjes|pigmentvlekken|ongelijke teint|ophelderen|dark spots?|discoloration|uneven tone|brightening|hyperpigmentation|dunkle flecken|pigmentflecken|ungleichmassiger hautton|aufhellen)/.test(text)) {
    productId = "dark-spot-face-cream-kojic";
  } else if (/(ruwe textuur|ruwe huidstructuur|ongelijke textuur|ongelijke huidstructuur|grove porien|verstopte porien|doffe huid|rough texture|rough skin texture|uneven texture|uneven skin texture|large pores|clogged pores|dull skin|raue hautstruktur|unebene hautstruktur|verstopfte poren|fahle haut)/.test(text)) {
    productId = "aha-peeling-concentrate-exfoliating-face-serum";
  }
  return productId ? productsById.get(productId) || null : null;
}

function focusedProductForMessage(message: string): Product | null {
  const text = normalize(message);
  const directProductId =
    /(wallen|vochtophoping rond de ogen|puffiness|puffy eyes|geschwollene augen|tränensäcke|tranensacke)/.test(
      text
    )
      ? "caffeine-hydrating-gel-booster-face-eyes"
      : /(droge huid|vochtarme huid|uitgedroogde huid|dry skin|dehydrated skin|trockene haut|dehydrierte haut)/.test(
            text
          )
        ? "hydration-boost-gel-moisturizer"
        : /(gevoelige huid|reactieve huid|sensitive skin|reactive skin|empfindliche haut|reaktive haut)/.test(
              text
            )
          ? "sensitive-skin-moisturiser-fragrance-free"
          : /(vette huid|glimmende huid|oily skin|shiny skin|fettige haut|glanzende haut)/.test(
                text
              )
            ? "oil-free-hydrating-gel-moisturizer"
            : /(meer glow|weinig glow|stralende huid|lack of glow|more glow|radiance|mehr glow|mehr ausstrahlung)/.test(
                  text
                )
              ? "vitamin-c-serum"
              : /(fijne lijntjes|stevigheid|verslapping|fine lines|firmness|loss of firmness|feine linien|festigkeit|spannkraftverlust)/.test(
                    text
                  )
                ? "peptide-anti-aging-serum"
                : /(make up verwijderen|make-up verwijderen|remove makeup|makeup removal|make up entfernen|make-up entfernen)/.test(
                      text
                    )
                  ? "micellar-cleansing-water"
                  : null;

  if (directProductId) return productsById.get(directProductId) || null;
  return addOnForMessage(message);
}

function targetedConcernProductReply(product: Product, lang: Lang): string {
  const intro = tr(
    lang,
    `Voor deze klacht is **${product.title}** de meest gerichte SOVAH-keuze.`,
    `For this concern, **${product.title}** is the most targeted SOVAH option.`,
    `Für dieses Hautziel ist **${product.title}** die gezielteste SOVAH-Option.`
  );

  const guidance =
    product.id === "acne-spot-care"
      ? tr(
          lang,
          "Gebruik het alleen plaatselijk op actieve puistjes. Test eerst op een klein stukje huid en gebruik het niet tegelijk met een sterke peeling op dezelfde plek.",
          "Use it only as a targeted treatment on active blemishes. Patch test first and do not use a strong peel on the same area at the same time.",
          "Nur gezielt auf aktive Unreinheiten auftragen. Zuerst an einer kleinen Stelle testen und nicht gleichzeitig mit einem starken Peeling an derselben Stelle verwenden."
        )
      : product.id === "aha-peeling-concentrate-exfoliating-face-serum"
        ? tr(
            lang,
            "Start met 1–2 avonden per week, test eerst op een klein stukje huid en gebruik overdag SPF. Het kan de huid gladder laten ogen, maar verwijdert echte littekens niet volledig.",
            "Start 1–2 evenings per week, patch test first, and use SPF during the day. It can make the skin look smoother, but it cannot completely remove true scars.",
            "Mit 1–2 Abenden pro Woche beginnen, zuerst an einer kleinen Stelle testen und tagsüber Sonnenschutz verwenden. Es kann die Haut glatter aussehen lassen, echte Narben aber nicht vollständig entfernen."
          )
        : product.id === "dark-spot-face-cream-kojic"
          ? tr(
              lang,
              "Test eerst op een klein stukje huid en gebruik overdag SPF. Het kan donkere verkleuringen minder zichtbaar helpen maken, maar kan ze niet gegarandeerd volledig weghalen.",
              "Patch test first and use SPF during the day. It can help make dark discoloration less visible, but it cannot guarantee complete removal.",
              "Zuerst an einer kleinen Stelle testen und tagsüber Sonnenschutz verwenden. Es kann dunkle Verfärbungen weniger sichtbar erscheinen lassen, eine vollständige Entfernung aber nicht garantieren."
            )
          : tr(
              lang,
              "Breng een kleine hoeveelheid voorzichtig rond de oogcontour aan, vermijd direct oogcontact en test bij een reactieve huid eerst op een klein stukje huid. Het kan de oogcontour frisser laten ogen, maar het resultaat verschilt per oorzaak.",
              "Apply a small amount carefully around the eye contour, avoid direct eye contact, and patch test first if your skin is reactive. It can help the eye area look fresher, but results vary by cause.",
              "Eine kleine Menge vorsichtig um die Augenpartie auftragen, direkten Augenkontakt vermeiden und bei reaktiver Haut zuerst an einer kleinen Stelle testen. Die Augenpartie kann frischer wirken, das Ergebnis hängt jedoch von der Ursache ab."
            );

  return `${intro} ${product.description[lang]} ${guidance}`;
}


function simpleRoutineReply(
  bundle: Bundle,
  addOn: Product | undefined,
  lang: Lang
): string {
  const productNames = bundle.product_ids
    .map((id) => productsById.get(id)?.title)
    .filter((title): title is string => Boolean(title));
  const addOnReason = addOn
    ? addOn.id === "acne-spot-care"
      ? tr(lang, "voor plaatselijke puistjes", "for individual blemishes", "für einzelne Unreinheiten")
      : addOn.id === "smoothing-eye-cream"
        ? tr(lang, "voor de oogzone en donkere kringen", "for the eye area and dark circles", "für die Augenpartie und Augenringe")
        : addOn.id === "dark-spot-face-cream-kojic"
          ? tr(lang, "voor donkere vlekken en een egalere teint", "for dark spots and a more even tone", "für dunkle Flecken und einen gleichmäßigeren Hautton")
          : tr(lang, "voor textuur en dofheid", "for texture and dullness", "für Hautstruktur und fahle Haut")
    : null;

  const addOnCopy =
    addOn && addOnReason
      ? `\n\n${tr(lang, "**Optionele add-on:**", "**Optional add-on:**", "**Optionales Add-on:**")} ${addOn.title} — ${addOnReason}.`
      : "";

  return `**${bundle.name}**\n${productNames.join(" + ")}${addOnCopy}`;
}

function isSupportRequest(message: string): boolean {
  return /(contact|klantenservice|customer service|kundenservice|bestelling|mijn order|my order|order status|bestellnummer|retour|return|refund|terugbetaling|verzending|shipping|lieferung|pakket|package|paket)/.test(
    normalize(message)
  );
}

function isPersonalRecommendationRequest(message: string): boolean {
  const text = normalize(message);
  return (
    /(wat|welk|welke).*(past|werkt|geschikt|raad|aanraden).*(mij|mijn huid)/.test(text) ||
    /(advies|routine|producten?).*(voor|bij).*(mijn huid|droge huid|vette huid|gevoelige huid|gecombineerde huid|acne|puistjes)/.test(
      text
    ) ||
    /(ik heb|mijn huid is).*(droog|vet|gevoelig|gecombineerd|onzuiver|acne|puistjes).*(wat|welk|welke|advies|routine)/.test(
      text
    ) ||
    /^(ik heb|mijn huid is).*(droog|vet|gevoelig|gecombineerd|onzuiver|acne|puistjes)/.test(
      text
    ) ||
    /(what should i use|what suits me|recommend.*for my skin|routine for my skin|products? for my skin)/.test(
      text
    ) ||
    /^(i have|my skin is).*(dry|oily|sensitive|combination|breakouts|acne)/.test(text) ||
    /(was passt zu mir|empfehlung.*meine haut|routine.*meine haut|produkte.*meine haut)/.test(
      text
    ) ||
    /^meine haut ist.*(trocken|fettig|empfindlich|unrein)/.test(text)
  );
}

type ScarConcernKind =
  | "pigmentation"
  | "redness"
  | "texture"
  | "mixed"
  | "structural"
  | "unclear";

function isScarConcernRequest(message: string): boolean {
  return /\b(littekens?|acnelittekens?|scars?|acne scars?|aknenarben?|narben?)\b/.test(
    normalize(message)
  );
}

function followsScarClarification(history: string[]): boolean {
  const latestAssistant = normalize(latestAssistantMessage(history));
  const mentionsScars = /(litteken|scar|narbe)/.test(latestAssistant);
  const asksForKind =
    /(donkere|bruine|rode|ruwe|ongelijke|ingezonken|verheven|dark|brown|red|rough|uneven|indented|raised|dunkle|braune|rote|raue|unebene|eingesunkene|erhabene)/.test(
      latestAssistant
    );
  return mentionsScars && asksForKind;
}

function isUncertainReply(message: string): boolean {
  return /^(ik weet het niet|weet ik niet|geen idee|niet zeker|misschien allebei|allebei|i don t know|i do not know|not sure|maybe both|both|ich weiss es nicht|ich weiß es nicht|keine ahnung|nicht sicher|vielleicht beides|beides)$/.test(
    normalize(message)
  );
}

function classifyScarConcern(message: string): ScarConcernKind {
  const text = normalize(message);
  if (
    /(putjes?|deukjes?|gaatjes?|ingezonken|verheven|verdikt|keloid|ice pick|boxcar|rolling scar|pitted|indented|raised|atrophic|hypertrophic|eingesunken|erhaben|verdickt)/.test(
      text
    )
  ) {
    return "structural";
  }
  if (/(rode? (plekjes?|vlekjes?|marks?)|red (marks?|spots?)|redness|rote? (flecken?|stellen?)|rotung|rötung)/.test(text)) {
    return "redness";
  }
  const mentionsPigmentation =
    /(donkere?|bruine?|pigment|verkleuring|dark|brown|hyperpigmentation|discoloration|dunkle?|braune?|pigmentflecken)/.test(
      text
    );
  const mentionsTexture =
    /(ruwe?|ongelijke? (huid)?textuur|huidstructuur|grove porien|rough|uneven texture|skin texture|large pores|raue?|unebene? hautstruktur|grosse poren)/.test(
      text
    );
  if (mentionsPigmentation && mentionsTexture) {
    return "mixed";
  }
  if (mentionsPigmentation) {
    return "pigmentation";
  }
  if (mentionsTexture) {
    return "texture";
  }
  return "unclear";
}

function scarConcernFlow(
  message: string,
  history: string[],
  lang: Lang
): { reply: string; products: Product[]; actions: ChatAction[] } | null {
  if (!isScarConcernRequest(message) && !followsScarClarification(history)) {
    return null;
  }

  let kind = classifyScarConcern(message);
  if (
    kind === "unclear" &&
    followsScarClarification(history) &&
    isUncertainReply(message)
  ) {
    kind = "mixed";
  }
  const darkSpotProduct = productsById.get("dark-spot-face-cream-kojic");
  const textureProduct = productsById.get(
    "aha-peeling-concentrate-exfoliating-face-serum"
  );
  if (kind === "unclear") {
    return {
      reply: tr(
        lang,
        "Bedoel je donkere of bruine plekjes na puistjes, rode plekjes, een ruwe of ongelijke huidstructuur, of ingezonken/verheven littekens? Dat verschil bepaalt wat skincare realistisch kan doen.",
        "Do you mean dark or brown marks after breakouts, red marks, rough or uneven skin texture, or indented/raised scars? That difference determines what skincare can realistically do.",
        "Meinst du dunkle oder braune Flecken nach Pickeln, rote Stellen, eine raue oder unebene Hautstruktur oder eingesunkene/erhabene Narben? Davon hängt ab, was Hautpflege realistisch bewirken kann."
      ),
      products: [],
      actions: [],
    };
  }

  if (kind === "mixed" && darkSpotProduct && textureProduct) {
    return {
      reply: tr(
        lang,
        `Omdat donkere plekjes en een ongelijke textuur allebei kunnen spelen, passen **${darkSpotProduct.title}** en **${textureProduct.title}** bij verschillende delen van de klacht. De combinatie kan het uiterlijk van de huid waarschijnlijk beter ondersteunen, maar kan plekjes of echte littekens niet volledig weghalen. Voeg ze één voor één toe en gebruik ze bij een gevoelige huid eerst op verschillende avonden. Start de AHA met 1–2 avonden per week, test beide op een klein stukje huid en gebruik overdag SPF.`,
        `Because dark marks and uneven texture can both be present, **${darkSpotProduct.title}** and **${textureProduct.title}** target different parts of the concern. The combination is likely to support the skin's appearance more broadly, but it cannot completely remove marks or true scars. Introduce them one at a time and, for sensitive skin, initially use them on different evenings. Start the AHA 1–2 evenings per week, patch test both, and use SPF during the day.`,
        `Da sowohl dunkle Flecken als auch eine unebene Hautstruktur auftreten können, zielen **${darkSpotProduct.title}** und **${textureProduct.title}** auf unterschiedliche Aspekte ab. Die Kombination kann das Erscheinungsbild der Haut wahrscheinlich umfassender unterstützen, Flecken oder echte Narben aber nicht vollständig entfernen. Die Produkte nacheinander einführen und bei empfindlicher Haut zunächst an verschiedenen Abenden verwenden. Die AHA mit 1–2 Abenden pro Woche beginnen, beide Produkte testen und tagsüber Sonnenschutz verwenden.`
      ),
      products: [darkSpotProduct, textureProduct],
      actions: [
        productAction(darkSpotProduct, lang),
        productAction(textureProduct, lang),
      ],
    };
  }

  if (kind === "structural") {
    return {
      reply: tr(
        lang,
        "Bij ingezonken of verheven littekens is de huidstructuur veranderd. Skincare kan de huid eromheen ondersteunen, maar zulke littekens niet wegwerken. Laat dit beoordelen door een dermatoloog; de huidquiz voegt hier weinig toe.",
        "Indented or raised scars involve a change in skin structure. Skincare can support the surrounding skin, but it cannot remove these scars. A dermatologist is the right next step; the skin quiz adds little here.",
        "Bei eingesunkenen oder erhabenen Narben ist die Hautstruktur verändert. Hautpflege kann die umgebende Haut unterstützen, solche Narben aber nicht entfernen. Eine dermatologische Beurteilung ist sinnvoll; der Hautquiz hilft hier kaum weiter."
      ),
      products: [],
      actions: [],
    };
  }

  if (kind === "redness") {
    return {
      reply: tr(
        lang,
        "Rode plekjes na puistjes zijn niet automatisch littekens. De SOVAH-productdata bevat geen product met een specifieke claim voor rode restplekjes, dus ik geef hiervoor geen onbevestigde productaanbeveling. Houd je routine mild, gebruik overdag SPF en laat aanhoudende roodheid beoordelen door een huisarts of dermatoloog.",
        "Red marks after breakouts are not automatically scars. The SOVAH product data does not contain a product with a specific claim for lingering red marks, so I will not recommend a random product. Keep your routine gentle, use SPF during the day, and have persistent redness assessed by a doctor or dermatologist.",
        "Rote Stellen nach Pickeln sind nicht automatisch Narben. In den SOVAH-Produktdaten gibt es kein Produkt mit einer speziellen Aussage zu anhaltenden roten Stellen, daher empfehle ich kein beliebiges Produkt. Halte die Routine mild, verwende tagsüber Sonnenschutz und lass anhaltende Rötungen ärztlich oder dermatologisch abklären."
      ),
      products: [],
      actions: [],
    };
  }

  const product =
    kind === "pigmentation" ? darkSpotProduct : textureProduct;
  if (!product) return null;

  if (kind === "pigmentation") {
    return {
      reply: tr(
        lang,
        `Bij donkere of bruine plekjes na puistjes past **${product.title}**. Deze crème helpt donkere vlekken en verkleuringen minder zichtbaar te maken, maar behandelt geen ingezonken of verheven littekens. Test eerst op een klein stukje huid en gebruik overdag SPF.`,
        `For dark or brown marks after breakouts, **${product.title}** is the relevant SOVAH option. It helps reduce the appearance of dark spots and discoloration, but it does not treat indented or raised scars. Patch test first and use SPF during the day.`,
        `Bei dunklen oder braunen Flecken nach Pickeln ist **${product.title}** die passende SOVAH-Option. Die Creme hilft, dunkle Flecken und Verfärbungen weniger sichtbar erscheinen zu lassen, behandelt aber keine eingesunkenen oder erhabenen Narben. Zuerst an einer kleinen Stelle testen und tagsüber Sonnenschutz verwenden.`
      ),
      products: [product],
      actions: [productAction(product, lang)],
    };
  }

  return {
    reply: tr(
      lang,
      `Als het vooral om een ruwe of ongelijke huidstructuur na puistjes gaat, is **${product.title}** de meest passende SOVAH-optie. Het kan de huid gladder laten ogen, maar herstelt geen echte ingezonken of verheven littekens. Start met 1–2 avonden per week, test eerst op een klein stukje huid en gebruik overdag SPF.`,
      `If the concern is mainly rough or uneven texture after breakouts, **${product.title}** is the most relevant SOVAH option. It can make skin look smoother, but it cannot repair true indented or raised scars. Start 1–2 evenings per week, patch test first, and use SPF during the day.`,
      `Wenn es vor allem um eine raue oder unebene Hautstruktur nach Pickeln geht, ist **${product.title}** die passendste SOVAH-Option. Es kann die Haut glatter aussehen lassen, repariert aber keine echten eingesunkenen oder erhabenen Narben. Mit 1–2 Abenden pro Woche beginnen, zuerst an einer kleinen Stelle testen und tagsüber Sonnenschutz verwenden.`
    ),
    products: [product],
    actions: [productAction(product, lang)],
  };
}

function inferIntent(message: string, products: Product[], bundles: Bundle[]): Intent {
  const text = normalize(message);
  if (/^(hi|hello|hey|hoi|hallo|goedemorgen|goedenavond)$/.test(text)) {
    return "greeting";
  }
  if (isSupportRequest(message)) return "support";
  if (isExplicitQuizRequest(message)) return "routine_recommendation";
  if (isLimitedProductRecommendationRequest(message)) return "product_recommendation";
  const detail = requestedProductDetailIntent(message, bundles);
  if (detail) return detail;
  if (!products.length && isPersonalRecommendationRequest(message)) {
    return "routine_recommendation";
  }
  if (
    /(welke routine|routine opbouwen|build my routine|which routine|routine empfehlen|complete routine|simpele routine|persoonlijk advies|personal advice)/.test(text)
  ) {
    return "routine_recommendation";
  }
  if (
    /(raad.*product|recommend.*product|wat heb ik nodig|welk product|which product|produkt empfehlen)/.test(
      text
    )
  ) {
    return "product_recommendation";
  }
  if (bundles.length) return "bundle_contents";
  if (products.length) return "product_info";
  return "general_skincare";
}

function productIndexForResolver() {
  return productCatalog.products.map((product) => ({
    id: product.id,
    title: product.title,
    type: product.type,
    skin_types: product.skin_types,
    concerns: product.concerns,
    aliases: allProductAliases(product).slice(0, 16),
  }));
}

function bundleIndexForResolver() {
  return bundleCatalog.bundles.map((bundle) => ({
    id: bundle.id,
    name: bundle.name,
    type: bundle.type,
    target: bundle.target,
    product_ids: bundle.product_ids,
    aliases: allBundleAliases(bundle).slice(0, 18),
  }));
}

function parseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function resolveWithAI(
  message: string,
  history: string[],
  lang: Lang
): Promise<ResolverResult | null> {
  if (!openai) return null;

  const schema = {
    type: "object",
    properties: {
      intent: {
        type: "string",
        enum: [
          "greeting",
          "product_info",
          "ingredients",
          "certifications",
          "usage",
          "compatibility",
          "comparison",
          "product_recommendation",
          "routine_recommendation",
          "bundle_contents",
          "general_skincare",
          "support",
          "other",
        ],
      },
      product_ids: {
        type: "array",
        maxItems: 2,
        items: { type: "string", enum: productIds },
      },
      bundle_ids: {
        type: "array",
        maxItems: 2,
        items: { type: "string", enum: bundleIds },
      },
      confidence: { type: "number", minimum: 0, maximum: 1 },
      needs_clarification: { type: "boolean" },
      clarification_question: { type: "string" },
    },
    required: [
      "intent",
      "product_ids",
      "bundle_ids",
      "confidence",
      "needs_clarification",
      "clarification_question",
    ],
    additionalProperties: false,
  };

  const response = await openai.responses.create({
    model: RESOLVER_MODEL,
    store: false,
    reasoning: { effort: "low" },
    input: [
      {
        role: "system",
        content:
          "You resolve customer messages for the SOVAH skincare catalog. " +
          "Correct obvious spelling, phonetic and typing errors semantically, even when the exact typo is not listed. " +
          "For example, terms resembling niacinamide plus gel should resolve to the Niacinamide Gel Face Moisturiser. " +
          "Return only IDs that exist in the supplied index. Do not invent IDs. " +
          "Choose clarification only when two or more products remain genuinely plausible. " +
          "A question about what a named product contains is ingredients. A question about what a routine contains is bundle_contents. " +
          "For general skincare questions, IDs may be empty. Use the conversation context but prioritize the latest customer message. " +
          "For one clear concern, select only the single most targeted product. Select two products only when the customer clearly mentions two different concerns, explicitly says they are unsure between relevant options, or two complementary roles are genuinely needed. Never pad a recommendation with extra hydrating, brightening or supportive products. " +
          "When the customer explicitly asks for only one or two products or rejects a full routine, keep the intent product_recommendation and never select individual products. Ask for their skin type or main concern if it is not known, then choose only the matching supplied Simple Routine bundle. Never suggest the skin quiz for this flow. " +
          "Short replies such as 'doe maar', 'ja graag', 'go ahead', 'tell me more' or 'leg uit' continue the assistant's latest offer and should keep the previously discussed product or routine.",
      },
      {
        role: "user",
        content: JSON.stringify({
          response_language: lang,
          latest_message: message,
          recent_history: history,
          products: productIndexForResolver(),
          bundles: bundleIndexForResolver(),
        }),
      },
    ],
    text: {
      verbosity: "low",
      format: {
        type: "json_schema",
        name: "sovah_catalog_resolution",
        strict: true,
        schema,
      },
    },
    max_output_tokens: 600,
  });

  if (response.status === "incomplete") {
    console.warn("SOVAH resolver incomplete:", response.incomplete_details);
    return null;
  }
  return parseJson<ResolverResult>(response.output_text || "");
}

function publicProductContext(product: Product, lang: Lang, intent: Intent) {
  const base = {
    id: product.id,
    title: product.title,
    price: product.price,
    url: product.url,
    type: product.type,
    routine_step: product.routine_step,
    volume_ml: product.volume_ml,
    description: product.description[lang],
  };

  const safety = {
    patch_test: product.safety.patch_test,
    sun_sensitivity: product.safety.sun_sensitivity,
    avoid_eye_area: product.safety.avoid_eye_area,
    beginner_frequency: product.safety.beginner_frequency,
    avoid_same_routine_with: product.safety.avoid_same_routine_with,
    warning:
      lang === "nl"
        ? product.safety.warning_nl
        : lang === "de"
          ? product.safety.warning_de
          : product.safety.warning_en,
  };

  if (intent === "ingredients") {
    return {
      ...base,
      key_ingredients: product.key_ingredients,
      active_percentages: product.active_percentages,
      inci: product.inci,
      safety,
    };
  }

  if (intent === "certifications") {
    return {
      ...base,
      inci: product.inci,
      certifications: product.certifications,
      verification: product.verification,
    };
  }

  if (intent === "usage") {
    return {
      ...base,
      usage: product.usage[lang],
      when_to_use: product.when_to_use[lang],
      safety,
    };
  }

  if (intent === "compatibility" || intent === "comparison") {
    return {
      ...base,
      skin_types: product.skin_types,
      concerns: product.concerns,
      key_ingredients: product.key_ingredients,
      active_percentages: product.active_percentages,
      compatibility: product.compatibility,
      safety,
    };
  }

  return {
    ...base,
    skin_types: product.skin_types,
    concerns: product.concerns,
    key_ingredients: product.key_ingredients,
    approved_claims: product.claims.approved[lang],
  };
}

function publicBundleContext(bundle: Bundle, lang: Lang, intent: Intent) {
  const products = bundle.product_ids
    .map((id) => productsById.get(id))
    .filter((item): item is Product => Boolean(item));
  const includeSafetyDetails =
    intent === "certifications" ||
    intent === "compatibility" ||
    intent === "comparison";
  return {
    id: bundle.id,
    name: bundle.name,
    type: bundle.type,
    target: bundle.target,
    price: bundle.price,
    url: bundle.url,
    description: bundle.description?.[lang] || bundle.description?.en || bundle.target,
    how_to_use: bundle.how_to_use?.[lang] || bundle.how_to_use?.en || "",
    product_ids: bundle.product_ids,
    products: products.map((product) => ({
      id: product.id,
      title: product.title,
      type: product.type,
      routine_step: product.routine_step,
      description: product.description[lang],
      ...(intent === "ingredients" ? {
        key_ingredients: product.key_ingredients,
        active_percentages: product.active_percentages,
        inci: product.inci,
      } : {}),
      ...(includeSafetyDetails
        ? {
            certifications: product.certifications,
            safety: product.safety,
            verification: product.verification,
          }
        : {}),
    })),
    ...(includeSafetyDetails
      ? {
          derived_certification_summary: bundle.derived_certification_summary,
          safety: bundle.safety,
        }
      : {}),
  };
}

function glossaryForProducts(products: Product[], lang: Lang) {
  const glossary = productCatalog.ingredient_glossary || {};
  const haystack = normalize(
    products
      .flatMap((product) => [
        ...product.key_ingredients,
        ...Object.keys(product.active_percentages || {}),
        ...product.inci,
      ])
      .join(" ")
  );
  return Object.entries(glossary)
    .filter(([ingredient]) => {
      const normalized = normalize(ingredient);
      const firstWord = normalized.split(" ")[0];
      return haystack.includes(normalized) || (firstWord.length > 5 && haystack.includes(firstWord));
    })
    .map(([ingredient, explanation]) => ({
      ingredient,
      explanation: explanation[lang],
    }));
}

function relatedProducts(products: Product[]): Product[] {
  const ids = unique(
    products.flatMap((product) => product.compatibility.pairs_well_with || [])
  );
  return ids
    .map((id) => productsById.get(id))
    .filter((item): item is Product => Boolean(item))
    .filter((item) => !products.some((product) => product.id === item.id))
    .slice(0, 4);
}

function directAvoidanceCompatibility(
  products: Product[],
  lang: Lang
): { reply: string; actions: ChatAction[] } | null {
  if (products.length < 2) return null;
  const [first, second] = products;
  const firstAvoids = new Set([
    ...(first.safety.avoid_same_routine_with || []),
    ...(first.compatibility.avoid_same_routine_with || []),
  ]);
  const secondAvoids = new Set([
    ...(second.safety.avoid_same_routine_with || []),
    ...(second.compatibility.avoid_same_routine_with || []),
  ]);
  if (!firstAvoids.has(second.id) && !secondAvoids.has(first.id)) return null;

  return {
    reply: tr(
      lang,
      `Gebruik **${first.title}** en **${second.title}** liever niet in dezelfde routine. Wissel ze af op verschillende avonden, bouw rustig op en test beide eerst op een klein stukje huid. Gebruik overdag SPF en stop bij aanhoudende irritatie.`,
      `It is better not to use **${first.title}** and **${second.title}** in the same routine. Alternate them on different evenings, introduce them gradually, and patch test both first. Use SPF during the day and stop if persistent irritation occurs.`,
      `**${first.title}** und **${second.title}** besser nicht in derselben Routine verwenden. An unterschiedlichen Abenden abwechseln, langsam einführen und beide zuerst an einer kleinen Stelle testen. Tagsüber Sonnenschutz verwenden und bei anhaltender Reizung absetzen.`
    ),
    actions: [productAction(first, lang), productAction(second, lang)],
  };
}

function safeResolverResult(result: ResolverResult | null): ResolverResult | null {
  if (!result) return null;
  return {
    intent: result.intent,
    product_ids: unique(result.product_ids).filter((id) => productsById.has(id)).slice(0, 3),
    bundle_ids: unique(result.bundle_ids).filter((id) => bundlesById.has(id)).slice(0, 2),
    confidence: Math.max(0, Math.min(1, Number(result.confidence) || 0)),
    needs_clarification: Boolean(result.needs_clarification),
    clarification_question: safeString(result.clarification_question, 400),
  };
}

function buildAnswerSystemPrompt(lang: Lang): string {
  const languageName = lang === "nl" ? "Dutch" : lang === "de" ? "German" : "English";
  return `You are the SOVAH skincare assistant. Answer in ${languageName}.

Response rules:
- Write every customer-facing sentence, question, heading, and generic skincare term entirely in ${languageName}. Catalog descriptions, examples, and prior replies may be in another language; use them as facts, not as wording to copy. Never switch languages mid-sentence. The only exceptions are official product names and literal INCI names.
- Use natural, idiomatic customer-facing language; avoid literal translations and awkward compound words.
- Treat the customer's earlier descriptions of their skin and goals as context for the current question. Do not ask for a skin type or concern again if the customer already supplied it or described clear signs that let you give a useful conditional answer. A follow-up asking why or how needs an explanation first, not another intake question.
- Keep official product names and INCI names exactly as supplied. In Dutch, prefer “hydraterende crème” over a literal phrase such as “vochtrijke crème”.
- Answer the latest question first, naturally and concisely. Usually use 2-4 short sentences or a short list, with at most one clear next step.
- Continue short follow-ups such as "doe maar", "ja graag", "go ahead" and "tell me more" from the recent context.
- For one clear concern, recommend at most one selected product. Recommend two only when the customer clearly has two different concerns, explicitly says they are unsure between the two supplied options, or the supplied products have distinct complementary roles. Explain the role of each. Never recommend three or more loose products unless the customer explicitly requests a full routine.
- Never mention or recommend a SOVAH product that is not present in selected_products or selected_bundles. If neither is supplied for a product question, ask one concise clarification question instead of inventing a recommendation.
- Use careful cosmetic wording: a product or combination may support or improve the appearance of a concern, but never promise that it will completely remove marks, scars, pigmentation, texture or another concern.
- For full routine selection, an uncertain skin type when a routine is requested, or an explicit request for the skin quiz: give a short helpful explanation and set handoff to "quiz". Do not build a personalized routine inside chat when the quiz is the better route.
- Exception: when the customer asks for one or two products or says they do not want a full routine, never suggest the quiz or individual products when a matching two-product Simple Routine is supplied and set handoff to "none". If no matching Simple Routine is supplied, ask one concise question for their skin type or main concern. If a matching Simple Routine is supplied, recommend only that two-product Simple Routine and return its bundle ID so the routine card is shown.
- Never suggest an add-on if the customer explicitly capped the number of products. Otherwise, a supplied selected product in this Simple Routine flow is an optional add-on. Mention at most one add-on in the written answer only when it directly matches the stated concern, and return its product ID for a normal link button. The Simple Routine gets the routine card; the add-on must never be presented as another routine or card.
- For a matched Simple Routine, keep the answer compact and scannable: put the bold routine name on the first line and the two included product names on the next line. If there is an add-on, add one separate short paragraph starting with the bold label "Optional add-on:". Do not repeat the price or URL, and never ask whether the customer wants the routine card or add-on link because those controls are rendered automatically.
- Never ask two recommendation clarification questions in a row. When the latest customer message answers the previous preference or concern question and a matching Simple Routine is supplied, recommend it immediately. Do not ask whether they prefer gel, serum or cream in the Simple Routine flow.
- For order, shipping, return, refund or customer-service questions: set handoff to "support". Do not invent store-policy details.
- When handoff is "quiz" or "support", return no product or bundle IDs.
- Return product or bundle IDs only when the matching button or card directly helps with the answer.
- If a product card has already been sent in this conversation, do not return that product ID again for a follow-up. Return it again only when the customer asks for its card or link, or asks to buy/add it.

Accuracy and safety:
- General skincare education may be cautious, but every SOVAH fact, ingredient, percentage, claim, certification, price, routine and usage instruction must come only from the supplied catalog context.
- Never expose a supplier, private-label source, internal ID, source document, wholesale price or recommended supplier price. Use only current public names.
- Never invent ingredients, percentages, claims, certifications or routine contents. If data is missing, unverified or conflicting, say it is not confirmed.
- Use cosmetic wording. Do not diagnose or claim to treat or cure acne, eczema, rosacea or another medical condition.
- "Allergen label free" is not allergen-free, and "nut free" is not a guarantee for every allergy. For serious allergies, advise checking the physical label and seeking professional guidance.
- For ingredients, use exact supplied INCI and active percentages. For combinations, follow supplied safety and compatibility data and be conservative with exfoliants and targeted actives.
- SPF is standalone and never included in a SOVAH routine or bundle. For severe, painful, persistent or rapidly worsening concerns, recommend a doctor or dermatologist.`;
}

async function answerWithAI(args: {
  message: string;
  history: string[];
  lang: Lang;
  intent: Intent;
  selectedProducts: Product[];
  selectedBundles: Bundle[];
}): Promise<AnswerResult | null> {
  if (!openai) return null;

  const includeRelated =
    args.intent === "compatibility" || args.intent === "comparison";
  const related = includeRelated ? relatedProducts(args.selectedProducts).slice(0, 2) : [];
  const allowedProductIds = unique([
    ...args.selectedProducts.map((p) => p.id),
    ...related.map((p) => p.id),
  ]);
  const allowedBundleIds = args.selectedBundles.map((b) => b.id);

  const schema = {
    type: "object",
    properties: {
      reply: { type: "string", minLength: 1 },
      product_ids: {
        type: "array",
        maxItems: allowedProductIds.length ? 2 : 0,
        items: {
          type: "string",
          enum: allowedProductIds.length ? allowedProductIds : productIds,
        },
      },
      bundle_ids: {
        type: "array",
        maxItems: allowedBundleIds.length ? 1 : 0,
        items: {
          type: "string",
          enum: allowedBundleIds.length ? allowedBundleIds : bundleIds,
        },
      },
      handoff: {
        type: "string",
        enum: ["none", "quiz", "support"],
      },
    },
    required: ["reply", "product_ids", "bundle_ids", "handoff"],
    additionalProperties: false,
  };

  const context = {
    intent: args.intent,
    latest_message: args.message,
    recent_history: args.history,
    selected_products: args.selectedProducts.map((product) =>
      publicProductContext(product, args.lang, args.intent)
    ),
    related_products: related.map((product) =>
      publicProductContext(product, args.lang, args.intent)
    ),
    selected_bundles: args.selectedBundles.map((bundle) =>
      publicBundleContext(bundle, args.lang, args.intent)
    ),
    ingredient_glossary: glossaryForProducts(args.selectedProducts, args.lang),
    global_policy: productCatalog.policy,
  };

  const response = await openai.responses.create({
    model: ANSWER_MODEL,
    store: false,
    reasoning: { effort: "low" },
    input: [
      { role: "system", content: buildAnswerSystemPrompt(args.lang) },
      { role: "user", content: JSON.stringify(context) },
    ],
    text: {
      verbosity: "low",
      format: {
        type: "json_schema",
        name: "sovah_chat_answer",
        strict: true,
        schema,
      },
    },
    max_output_tokens: 900,
  });

  if (response.status === "incomplete") {
    console.warn("SOVAH answer incomplete:", response.incomplete_details);
    return null;
  }
  const parsed = parseJson<AnswerResult>(response.output_text || "");
  if (!parsed?.reply) return null;
  return {
    reply: safeString(parsed.reply, 4000),
    product_ids: unique(parsed.product_ids || [])
      .filter((id) => allowedProductIds.includes(id))
      .slice(0, 2),
    bundle_ids: unique(parsed.bundle_ids || [])
      .filter((id) => allowedBundleIds.includes(id))
      .slice(0, 1),
    handoff:
      parsed.handoff === "quiz" || parsed.handoff === "support"
        ? parsed.handoff
        : "none",
  };
}

function productAction(product: Product, lang: Lang): ChatAction {
  return {
    type: "OPEN_URL",
    label: tr(
      lang,
      `Bekijk ${product.title}`,
      `View ${product.title}`,
      `${product.title} ansehen`
    ),
    url: product.url,
  };
}

function bundleAction(bundle: Bundle, lang: Lang): ChatAction {
  return {
    type: "ROUTINE_CARD",
    label: tr(lang, "Bekijk routine", "View routine", "Routine ansehen"),
    title: bundle.name,
    url: bundle.url,
    image: bundle.image || undefined,
    price: bundle.price || undefined,
  };
}

function quizAction(lang: Lang): ChatAction {
  return {
    type: "OPEN_URL",
    label: tr(lang, "Start de huidquiz", "Start the skin quiz", "Hautquiz starten"),
    url: QUIZ_URL,
  };
}

function supportAction(lang: Lang): ChatAction {
  return {
    type: "OPEN_URL",
    label: tr(lang, "Neem contact op", "Contact support", "Support kontaktieren"),
    url: SUPPORT_URL,
  };
}

function effectiveHandoff(
  answer: AnswerResult,
  message: string,
  intent: Intent,
  selectedProducts: Product[],
  selectedBundles: Bundle[]
): AnswerResult["handoff"] {
  if (intent === "support" || isSupportRequest(message)) return "support";
  if (isExplicitQuizRequest(message)) return "quiz";
  if (isExplicitSimpleRoutineRequest(message)) return "none";
  if (isExplicitFullRoutineRequest(message)) return "none";
  if (isLimitedProductRecommendationRequest(message)) return "none";
  if (intent === "product_recommendation") return "none";
  if (answer.handoff !== "none") return answer.handoff;
  if (
    intent === "routine_recommendation" &&
    !selectedProducts.length &&
    !selectedBundles.length
  ) {
    return "quiz";
  }
  return "none";
}

function ensureHandoffCopy(
  reply: string,
  handoff: AnswerResult["handoff"],
  lang: Lang
): string {
  const text = normalize(reply);
  if (handoff === "quiz" && !/(quiz|huidtest|hauttest|routine finder)/.test(text)) {
    return `${reply}\n\n${tr(
      lang,
      "Voor een persoonlijk advies kun je het beste de korte huidquiz doen.",
      "For personal advice, the short skin quiz is the best next step.",
      "Für eine persönliche Empfehlung ist der kurze Hautquiz der beste nächste Schritt."
    )}`;
  }
  if (handoff === "support" && !/(contact|klantenservice|support|kundenservice)/.test(text)) {
    return `${reply}\n\n${tr(
      lang,
      "Neem hiervoor contact op met onze klantenservice.",
      "Please contact our customer service team for this.",
      "Bitte kontaktiere dafür unseren Kundenservice."
    )}`;
  }
  return reply;
}

function explicitlyRequestsProductCard(message: string): boolean {
  const text = normalize(message);
  const directLink = /\b(?:productkaart(?:je)?|productpagina|productlinks?|product card|product page|product links?|produktkarte|produktseite|produktlink|links?|linkje|url|kaartje|card)\b/.test(text);
  const directCart = /\b(?:add (?:it |that |this |the .{1,35} )?to (?:the |my )?cart|(?:doe|zet|voeg|plaats).{0,55}(?:in|aan).{0,12}winkelwagen|(?:lege|packe|fuge).{0,45}in den warenkorb)\b/.test(text);
  const purchaseNow = /\b(?:ik wil (?:dit|deze|het|hem) (?:nu )?(?:kopen|bestellen)|i (?:want to|would like to) (?:buy|order|purchase) (?:this|that|it)(?: now)?|ich (?:mochte|will) (?:das|es|sie) (?:jetzt )?(?:kaufen|bestellen))\b/.test(text);
  return directLink || directCart || purchaseNow;
}

function suppressPreviouslySentProductCards(
  actions: ChatAction[],
  previousProductIds: string[],
  message: string
): ChatAction[] {
  if (!previousProductIds.length || explicitlyRequestsProductCard(message)) {
    return actions;
  }

  const previous = new Set(previousProductIds);
  return actions.filter((action) => {
    if (action.type !== "OPEN_URL") return true;
    const product = [...productsById.values()].find(
      (candidate) => candidate.url === action.url
    );
    return !product || !previous.has(product.id);
  });
}

function buildActions(
  answer: AnswerResult,
  selectedProducts: Product[],
  selectedBundles: Bundle[],
  lang: Lang,
  handoff: AnswerResult["handoff"]
): ChatAction[] {
  if (handoff === "quiz") return [quizAction(lang)];
  if (handoff === "support") return [supportAction(lang)];

  const allowedProducts = new Set([
    ...selectedProducts.map((p) => p.id),
    ...relatedProducts(selectedProducts).map((p) => p.id),
  ]);
  const allowedBundles = new Set(selectedBundles.map((b) => b.id));
  const actions: ChatAction[] = [];

  for (const id of answer.bundle_ids) {
    if (!allowedBundles.has(id)) continue;
    const bundle = bundlesById.get(id);
    if (bundle) actions.push(bundleAction(bundle, lang));
  }

  for (const id of answer.product_ids) {
    if (actions.length >= 2) break;
    if (!allowedProducts.has(id)) continue;
    const product = productsById.get(id);
    if (product) actions.push(productAction(product, lang));
  }
  return actions.slice(0, 2);
}

function certificationText(product: Product, lang: Lang): string {
  const cert = product.certifications;
  const items: string[] = [];
  const yes = (label: string, value: boolean | null) => {
    if (value === true) items.push(label);
  };
  yes("vegan", cert.vegan);
  yes("gluten free", cert.gluten_free);
  yes("nut free", cert.nut_free);
  yes("allergen label free", cert.allergen_label_free);
  yes("fragrance free", cert.fragrance_free);
  yes("dermatologically tested", cert.dermatologically_tested);
  if (cert.cosmos) items.push(cert.cosmos);
  const joined = items.length ? items.join(", ") : tr(lang, "geen bevestigde claims", "no confirmed claims", "keine bestätigten Angaben");
  return tr(
    lang,
    `Bevestigde productinformatie: ${joined}.`,
    `Confirmed product information: ${joined}.`,
    `Bestätigte Produktinformationen: ${joined}.`
  );
}

function directCertificationAnswer(
  product: Product,
  message: string,
  lang: Lang
): string | null {
  const text = normalize(message);
  const cert = product.certifications;
  const lines: string[] = [];

  const yesNoUnknown = (
    labelNl: string,
    labelEn: string,
    labelDe: string,
    value: boolean | null
  ) => {
    const label = lang === "nl" ? labelNl : lang === "de" ? labelDe : labelEn;
    if (value === true) {
      lines.push(tr(lang, `${label}: ja.`, `${label}: yes.`, `${label}: ja.`));
    } else if (value === false) {
      lines.push(tr(lang, `${label}: nee.`, `${label}: no.`, `${label}: nein.`));
    } else {
      lines.push(
        tr(
          lang,
          `${label}: niet bevestigd in de productinformatie.`,
          `${label}: not confirmed in the product information.`,
          `${label}: in den Produktinformationen nicht bestätigt.`
        )
      );
    }
  };

  if (/\bvegan\b/.test(text)) {
    yesNoUnknown("Vegan", "Vegan", "Vegan", cert.vegan);
  }
  if (/gluten/.test(text)) {
    yesNoUnknown("Glutenvrij", "Gluten free", "Glutenfrei", cert.gluten_free);
  }
  if (/(nut free|noten|noot)/.test(text)) {
    yesNoUnknown("Notenvrij", "Nut free", "Nussfrei", cert.nut_free);
    if (cert.nut_free === false && product.inci.some((item) => /almond|amygdalus/i.test(item))) {
      lines.push(
        tr(
          lang,
          "De INCI bevat amandelolie.",
          "The INCI contains almond oil.",
          "Die INCI enthält Mandelöl."
        )
      );
    }
  }
  if (/(allergen label|allergen|allergeen)/.test(text)) {
    yesNoUnknown(
      "Allergen label free",
      "Allergen label free",
      "Ohne kennzeichnungspflichtige Allergene auf dem Etikett",
      cert.allergen_label_free
    );
    lines.push(
      tr(
        lang,
        "Dit betekent niet dat het product volledig allergeenvrij is.",
        "This does not mean that the product is completely allergen-free.",
        "Das bedeutet nicht, dass das Produkt vollständig allergenfrei ist."
      )
    );
  }
  if (/(parfum|fragrance|geurvrij|parfumvrij)/.test(text)) {
    if (cert.fragrance_free === null && product.verification.conflicts.length) {
      lines.push(
        tr(
          lang,
          "Parfumvrij: niet bevestigd. De leveranciersverklaring botst met de INCI, waarin Parfum/Fragrance staat.",
          "Fragrance free: not confirmed. The supplier declaration conflicts with the INCI, which lists Parfum/Fragrance.",
          "Parfümfrei: nicht bestätigt. Die Lieferantenangabe widerspricht der INCI, in der Parfum/Fragrance aufgeführt ist."
        )
      );
    } else {
      yesNoUnknown("Parfumvrij", "Fragrance free", "Parfümfrei", cert.fragrance_free);
    }
  }
  if (/(dermatologisch|dermatologically)/.test(text)) {
    yesNoUnknown(
      "Dermatologisch getest",
      "Dermatologically tested",
      "Dermatologisch getestet",
      cert.dermatologically_tested
    );
  }
  if (/cosmos/.test(text)) {
    lines.push(
      cert.cosmos
        ? tr(
            lang,
            `COSMOS-certificering: ${cert.cosmos}.`,
            `COSMOS certification: ${cert.cosmos}.`,
            `COSMOS-Zertifizierung: ${cert.cosmos}.`
          )
        : tr(
            lang,
            "COSMOS-certificering: niet vermeld voor dit product.",
            "COSMOS certification: not listed for this product.",
            "COSMOS-Zertifizierung: für dieses Produkt nicht aufgeführt."
          )
    );
  }
  if (/(natural origin|natuurlijke oorsprong)/.test(text)) {
    lines.push(
      cert.natural_origin_percentage == null
        ? tr(
            lang,
            "Percentage van natuurlijke oorsprong: niet bevestigd.",
            "Natural-origin percentage: not confirmed.",
            "Anteil natürlichen Ursprungs: nicht bestätigt."
          )
        : tr(
            lang,
            `Van natuurlijke oorsprong: ${cert.natural_origin_percentage}%.`,
            `Natural origin: ${cert.natural_origin_percentage}%.`,
            `Natürlichen Ursprungs: ${cert.natural_origin_percentage}%.`
          )
    );
  }
  if (/(organic|organisch|biologisch)/.test(text) && !/cosmos/.test(text)) {
    lines.push(
      cert.organic_percentage == null
        ? tr(
            lang,
            "Biologisch aandeel: niet bevestigd.",
            "Organic percentage: not confirmed.",
            "Bio-Anteil: nicht bestätigt."
          )
        : tr(
            lang,
            `Biologisch aandeel volgens de productsheet: ${cert.organic_percentage}%.`,
            `Organic content according to the product sheet: ${cert.organic_percentage}%.`,
            `Bio-Anteil laut Produktdatenblatt: ${cert.organic_percentage}%.`
          )
    );
  }
  if (/(cruelty|dierproef)/.test(text)) {
    yesNoUnknown(
      "Dierproefvrij",
      "Cruelty free",
      "Tierversuchsfrei",
      cert.cruelty_free ?? null
    );
  }

  return lines.length ? lines.join("\n") : null;
}

function deterministicFallback(args: {
  message: string;
  lang: Lang;
  intent: Intent;
  products: Product[];
  bundles: Bundle[];
}): { reply: string; actions: ChatAction[] } {
  const product = args.products[0];
  const bundle = args.bundles[0];

  if (args.intent === "support" || isSupportRequest(args.message)) {
    return {
      reply: tr(
        args.lang,
        "Voor vragen over je bestelling, verzending of retour helpt onze klantenservice je verder.",
        "Our customer service team can help with orders, shipping, and returns.",
        "Bei Fragen zu Bestellung, Versand oder Rückgabe hilft dir unser Kundenservice weiter."
      ),
      actions: [supportAction(args.lang)],
    };
  }

  if (isLimitedProductRecommendationRequest(args.message)) {
    if (bundle && isSimpleRoutine(bundle)) {
      const addOn = args.products.find(isAddOnProduct);
      const names = bundle.product_ids
        .map((id) => productsById.get(id)?.title)
        .filter((item): item is string => Boolean(item));
      return {
        reply: tr(
          args.lang,
          `Op basis van je huidtype of klacht past **${bundle.name}** het beste. Deze eenvoudige set bevat ${names.join(" en ")}.${addOn ? ` Als gerichte add-on kun je **${addOn.title}** toevoegen.` : ""}`,
          `Based on your skin type or concern, **${bundle.name}** is the best match. This simple set contains ${names.join(" and ")}.${addOn ? ` As a targeted add-on, you can add **${addOn.title}**.` : ""}`,
          `Basierend auf deinem Hauttyp oder Hautziel passt **${bundle.name}** am besten. Dieses einfache Set enthält ${names.join(" und ")}.${addOn ? ` Als gezieltes Add-on kannst du **${addOn.title}** ergänzen.` : ""}`
        ),
        actions: [
          bundleAction(bundle, args.lang),
          ...(addOn ? [productAction(addOn, args.lang)] : []),
        ],
      };
    }

    return {
      reply: tr(
        args.lang,
        "Wat is je huidtype of belangrijkste huidklacht? Bijvoorbeeld droog, gevoelig, vet, gecombineerd, normaal, puistjes, dofheid of huidveroudering. Dan kies ik de passende Simple Routine met twee producten.",
        "What is your skin type or main skin concern? For example dry, sensitive, oily, combination, normal, breakouts, dullness, or signs of ageing. Then I will select the matching two-product Simple Routine.",
        "Was ist dein Hauttyp oder dein wichtigstes Hautziel? Zum Beispiel trocken, empfindlich, fettig, Mischhaut, normal, Unreinheiten, fahle Haut oder Hautalterung. Dann wähle ich die passende Simple Routine mit zwei Produkten."
      ),
      actions: [],
    };
  }

  if (bundle) {
    const addOn =
      args.intent === "product_recommendation" && isSimpleRoutine(bundle)
        ? args.products.find(isAddOnProduct)
        : null;
    const names = bundle.product_ids
      .map((id) => productsById.get(id)?.title)
      .filter((item): item is string => Boolean(item));
    const howToUse = bundle.how_to_use?.[args.lang] || bundle.how_to_use?.en || "";
    if (args.intent === "usage" && howToUse) {
      return {
        reply: `**${bundle.name}**\n\n${howToUse}`,
        actions: [bundleAction(bundle, args.lang)],
      };
    }
    return {
      reply: tr(
        args.lang,
        `**${bundle.name}** bevat:\n- ${names.join("\n- ")}\n\nSPF zit niet in deze routine.${addOn ? `\n\nOptionele add-on: **${addOn.title}**.` : ""}`,
        `**${bundle.name}** includes:\n- ${names.join("\n- ")}\n\nSPF is not included in this routine.${addOn ? `\n\nOptional add-on: **${addOn.title}**.` : ""}`,
        `**${bundle.name}** enthält:\n- ${names.join("\n- ")}\n\nSPF ist nicht in dieser Routine enthalten.${addOn ? `\n\nOptionales Add-on: **${addOn.title}**.` : ""}`
      ),
      actions: [
        bundleAction(bundle, args.lang),
        ...(addOn ? [productAction(addOn, args.lang)] : []),
      ],
    };
  }

  if (product) {
    if (args.intent === "ingredients") {
      const actives = Object.entries(product.active_percentages)
        .map(([name, percentage]) => `${name} ${percentage}`)
        .join(", ");
      const highlights = product.key_ingredients.slice(0, 6).join(", ");
      if (/\b(inci|complete ingredient|full ingredient|volledige ingredient|komplette? inhaltsstoff|vollstandige? inhaltsstoff)/.test(normalize(args.message))) {
        return {
          reply: product.inci.length ? `**${product.title}**\n\nINCI: ${product.inci.join(", ")}` : tr(
            args.lang,
            "De volledige ingrediëntenlijst is niet bevestigd. Controleer het etiket van je verpakking.",
            "The full ingredient list is not confirmed. Check the label on your packaging.",
            "Die vollständige Zutatenliste ist nicht bestätigt. Schau auf das Etikett deiner Verpackung."
          ),
          actions: [productAction(product, args.lang)],
        };
      }
      return {
        reply: `${product.description[args.lang]}\n\n${tr(
          args.lang,
          `Belangrijkste ingrediënten: ${actives || highlights}.`,
          `Key ingredients: ${actives || highlights}.`,
          `Wichtige Inhaltsstoffe: ${actives || highlights}.`
        )}`,
        actions: [productAction(product, args.lang)],
      };
    }
    if (args.intent === "usage") {
      if (/^(waarom|why|warum|weshalb)\b/.test(normalize(args.message))) {
        return {
          reply: tr(
            args.lang,
            "Bedoel je waarom je het op dat moment aanbrengt, of waarom je de stappen in die volgorde gebruikt?",
            "Do you mean why to use it at that time, or why to apply the steps in that order?",
            "Meinst du, warum du es zu dieser Zeit aufträgst, oder warum die Reihenfolge wichtig ist?"
          ),
          actions: [],
        };
      }
      return {
        reply: unique([product.usage[args.lang], product.when_to_use[args.lang]]).filter(Boolean).join(" "),
        actions: [productAction(product, args.lang)],
      };
    }
    if (args.intent === "compatibility") {
      const other = args.products[1];
      if (!other) {
        return {
          reply: tr(
            args.lang,
            `Met welk product wil je **${product.title}** combineren? Stuur de volledige naam of ingrediëntenlijst, dan kan ik gerichter helpen.`,
            `Which product do you want to use with **${product.title}**? Share the full name or ingredient list so I can help more specifically.`,
            `Mit welchem Produkt möchtest du **${product.title}** kombinieren? Nenne den vollständigen Namen oder die Inhaltsstoffe, dann kann ich gezielter helfen.`
          ),
          actions: [],
        };
      }
      return {
        reply: tr(
          args.lang,
          `Voor **${product.title}** en **${other.title}** is geen combinatieadvies bevestigd in de productinformatie. Volg het etiket van beide producten.`,
          `The product information does not confirm how to combine **${product.title}** and **${other.title}**. Follow the directions on each label.`,
          `Die Produktinformationen geben keine Empfehlung zur gemeinsamen Anwendung von **${product.title}** und **${other.title}**. Beachte die Hinweise auf beiden Etiketten.`
        ),
        actions: [],
      };
    }
    if (args.intent === "certifications") {
      const direct = directCertificationAnswer(product, args.message, args.lang);
      const conflict = product.verification.conflicts.length && !direct
        ? ` ${tr(
            args.lang,
            "Er staat een controlepunt in de productdata; daarom maak ik geen onbevestigde claim.",
            "There is a verification issue in the product data, so I will not make an unconfirmed claim.",
            "In den Produktdaten gibt es einen Prüfpunkt; daher mache ich keine unbestätigte Aussage."
          )}`
        : "";
      return {
        reply: direct || `${certificationText(product, args.lang)}${conflict}`,
        actions: [productAction(product, args.lang)],
      };
    }
    return {
      reply: product.description[args.lang],
      actions: [productAction(product, args.lang)],
    };
  }

  if (args.intent === "product_recommendation") {
    return {
      reply: tr(
        args.lang,
        "Wat is je huidtype of belangrijkste huidklacht? Dan kies ik de passende Simple Routine met twee producten.",
        "What is your skin type or main skin concern? Then I will select the matching two-product Simple Routine.",
        "Was ist dein Hauttyp oder dein wichtigstes Hautziel? Dann wähle ich die passende Simple Routine mit zwei Produkten."
      ),
      actions: [],
    };
  }

  if (
    args.intent === "routine_recommendation" ||
    isExplicitQuizRequest(args.message) ||
    isPersonalRecommendationRequest(args.message)
  ) {
    return {
      reply: tr(
        args.lang,
        "Voor een passend persoonlijk advies kun je het beste de korte huidquiz doen. Je antwoorden worden gebruikt om de meest geschikte SOVAH-routine te kiezen.",
        "For suitable personal advice, the short skin quiz is the best next step. Your answers are used to select the most suitable SOVAH routine.",
        "Für eine passende persönliche Empfehlung ist der kurze Hautquiz der beste nächste Schritt. Deine Antworten werden genutzt, um die passendste SOVAH-Routine auszuwählen."
      ),
      actions: [quizAction(args.lang)],
    };
  }

  return {
    reply: tr(
      args.lang,
      "Vertel me welk product je bedoelt of wat je huidtype en belangrijkste huiddoel zijn, dan help ik je gericht verder.",
      "Tell me which product you mean, or share your skin type and main skin goal, and I will help you more specifically.",
      "Sag mir, welches Produkt du meinst, oder nenne deinen Hauttyp und dein wichtigstes Hautziel, dann helfe ich dir gezielt weiter."
    ),
    actions: [quizAction(args.lang)],
  };
}

function logOpenAIError(stage: string, error: unknown): void {
  const candidate = error as {
    status?: unknown;
    code?: unknown;
    type?: unknown;
    message?: unknown;
    error?: unknown;
  };
  console.error(`SOVAH OpenAI ${stage} error:`, {
    status: candidate?.status,
    code: candidate?.code,
    type: candidate?.type,
    message: candidate?.message,
    error: candidate?.error,
  });
}

export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  if (!allowRequest(ip)) {
    return jsonResponse(
      {
        reply: "Te veel berichten in korte tijd. Wacht even en probeer het opnieuw.",
        actions: [],
        lang: "nl",
      },
      429,
      origin,
      { "X-SOVAH-AI-Used": "0" }
    );
  }

  let body: RequestBody;
  try {
    body = (await req.json()) as RequestBody;
  } catch {
    return jsonResponse(
      { error: "Invalid JSON body" },
      400,
      origin,
      { "X-SOVAH-AI-Used": "0" }
    );
  }

  const message = safeString(body.message, MAX_MESSAGE_LENGTH);
  const history = parseHistory(body.history);
  const previousContext = parseConversationContext(body.context);
  const currentConcern = simpleRoutineTarget(message);
  const recentConcern = [...history].reverse().filter((item) => /^user:/i.test(item))
    .map((item) => simpleRoutineTarget(stripHistoryPrefix(item)))
    .find((target): target is SimpleRoutineTarget => Boolean(target));
  const skinConcern = currentConcern || previousContext.skin_concern || recentConcern || null;
  const responseContext = (intent: Intent, products: Product[], bundles: Bundle[]) =>
    buildConversationContext(intent, products, bundles, skinConcern);
  const lang = detectLanguage(message, body.lang);
  if (!message) {
    return jsonResponse(
      {
        reply: tr(
          lang,
          "Stel je skincarevraag, dan help ik je verder.",
          "Ask your skincare question and I will help you.",
          "Stelle deine Skincare-Frage, dann helfe ich dir weiter."
        ),
        actions: [],
        lang,
      },
      400,
      origin,
      { "X-SOVAH-AI-Used": "0" }
    );
  }

  const symptomText = normalize(message);
  const eczemaMention = /\b(eczeem|eczema|ekzem(?:e)?|neurodermitis|atopische dermatitis|atopic dermatitis)\b/;
  const priorUserQuestion = [...history].reverse().find((item) => /^user:/i.test(item)) || "";
  const eczemaInContext = eczemaMention.test(symptomText) || (
    eczemaMention.test(normalize(priorUserQuestion)) &&
    /\b(?:opvlamming|flare(?: up)?|schub|pus|etter|eiter|koorts|fieber|fever|blaren|blisters|blasen|snel erger|rapidly worsening|rasch schlimmer|painful|pijnlijk|schmerzhaft)\b/.test(symptomText)
  );
  const asksAboutEczemaTreatment = eczemaInContext &&
    /\b(?:gene[ez][a-z]*|behandel[a-z]*|flare(?: up)?|opvlamming|actiev?[ef]|active|cure[sd]?|treat[a-z]*|heal[a-z]*|schub|heilt?|heilen|heilbar|behandel[nt]?|gegen|veilig|safe|sicher)\b/.test(symptomText);
  const urgentEczemaSymptoms = eczemaInContext &&
    /\b(?:pus|etter|eiter|koorts|fieber|fever|blaren|blisters|blasen|snel erger|rapidly worsening|rasch schlimmer|painful|pijnlijk|schmerzhaft)\b/.test(symptomText);
  if (asksAboutEczemaTreatment || urgentEczemaSymptoms) {
    return jsonResponse({
      reply: urgentEczemaSymptoms ? tr(
        lang,
        "Laat dit vandaag nog beoordelen door een arts, zeker bij koorts, blaren, pus of snelle verslechtering. Ik kan hier niet beoordelen wat er aan de hand is. Een cosmeticaproduct is geen vervanging voor die beoordeling.",
        "Get medical advice today, especially if there is fever, blistering, pus or rapid worsening. I cannot assess the cause here. A cosmetic is not a substitute for medical care.",
        "Lass das möglichst noch heute ärztlich abklären, besonders bei Fieber, Blasen, Eiter oder rascher Verschlechterung. Die Ursache kann ich hier nicht beurteilen. Kosmetik ersetzt keine ärztliche Behandlung."
      ) : tr(
        lang,
        "SOVAH-producten zijn cosmetica. Ze genezen geen eczeem en ik kan niet beoordelen of dit product geschikt is tijdens een opvlamming. Vraag je huisarts of dermatoloog wat je op de aangedane huid kunt gebruiken.",
        "SOVAH products are cosmetics. They do not cure eczema, and I cannot tell whether this product is suitable during a flare. Ask your GP or dermatologist what to use on the affected skin.",
        "SOVAH-Produkte sind Kosmetik. Sie heilen kein Ekzem, und ich kann nicht beurteilen, ob dieses Produkt bei einem Schub geeignet ist. Frage deinen Hausarzt oder Hautarzt, was du auf den betroffenen Stellen verwenden kannst."
      ),
      actions: [],
      lang,
      context: responseContext("general_skincare", [], []),
    }, 200, origin, { "X-SOVAH-AI-Used": "0" });
  }

  const sample = isSovahSampleIdentification(message)
    ? productsById.get("peptide-ageless-am-pm-cream")
    : null;
  if (sample) {
    return jsonResponse({
      reply: tr(
        lang,
        `Het SOVAH-proefmonster is **${sample.title}**, onze crème voor de ochtend en avond.`,
        `The SOVAH sample is **${sample.title}**, our morning and evening cream.`,
        `Die SOVAH-Probe ist **${sample.title}**, unsere Creme für morgens und abends.`
      ),
      actions: suppressPreviouslySentProductCards(
        [productAction(sample, lang)],
        previousContext.product_ids,
        message
      ),
      lang,
      context: responseContext("product_info", [sample], []),
    }, 200, origin, { "X-SOVAH-AI-Used": "0" });
  }

  const productLimit = explicitProductLimit(message);
  const wantsOne = productLimit === 1;
  const knownSingleProductConcern = wantsOne && !simpleRoutineTarget(message) && !focusedProductForMessage(message)
    ? [...history].reverse().filter((item) => /^user:/i.test(item))
      .map(stripHistoryPrefix)
      .find((item) => simpleRoutineTarget(item) || focusedProductForMessage(item))
    : undefined;
  const priorAskedOne = /(?:dan kies ik een product|then i will choose one product|dann wahle ich ein produkt)/.test(normalize(latestAssistantMessage(history)));
  if (wantsOne || (priorAskedOne && simpleRoutineTarget(message))) {
    const concern = knownSingleProductConcern || message;
    const product = focusedProductForMessage(concern) || simpleRoutineForTarget(skinConcern)?.product_ids
      .map((id) => productsById.get(id))
      .find((item) => item && /moisturi[sz]|final evening step/.test(item.routine_step || ""));
    return jsonResponse({
      reply: product ? targetedConcernProductReply(product, lang) : tr(
        lang,
        "Wat is je huidtype of belangrijkste huiddoel? Dan kies ik één product.",
        "What is your skin type or main skin goal? Then I will choose one product.",
        "Was ist dein Hauttyp oder wichtigstes Hautziel? Dann wähle ich ein Produkt."
      ),
      actions: product ? suppressPreviouslySentProductCards([productAction(product, lang)], previousContext.product_ids, message) : [],
      lang,
      context: responseContext("product_recommendation", product ? [product] : [], []),
    }, 200, origin, { "X-SOVAH-AI-Used": "0" });
  }

  const rejectsBundle = /\b(?:geen (?:(?:volledige|hele) )?(?:set|bundel)|zonder (?:set|bundel)|no (?:set|bundle)|not a (?:set|bundle)|without (?:a )?(?:set|bundle)|kein(?:e|en)? (?:set|bundle)|ohne (?:set|bundle))\b/.test(normalize(message));
  const priorAskedTwo = /(?:dan kies ik twee losse producten|then i will choose two individual products|dann wahle ich zwei einzelne produkte)/.test(normalize(latestAssistantMessage(history)));
  if ((productLimit === 2 && rejectsBundle) || (priorAskedTwo && simpleRoutineTarget(message))) {
    const products = (simpleRoutineForMessage(message)?.product_ids || [])
      .map((id) => productsById.get(id))
      .filter((item): item is Product => Boolean(item))
      .slice(0, 2);
    const [cleanser, moisturizer] = products;
    return jsonResponse({
      reply: cleanser && moisturizer ? tr(
        lang,
        `Als twee losse producten zou ik **${cleanser.title}** kiezen om te reinigen en **${moisturizer.title}** om te hydrateren. Je hoeft geen set te kopen.`,
        `For two individual products, I would choose **${cleanser.title}** for cleansing and **${moisturizer.title}** for hydration. You do not need to buy a set.`,
        `Als zwei Einzelprodukte würde ich **${cleanser.title}** zur Reinigung und **${moisturizer.title}** zur Feuchtigkeitspflege wählen. Ein Set brauchst du nicht.`
      ) : tr(
        lang,
        "Wat is je huidtype of belangrijkste huiddoel? Dan kies ik twee losse producten.",
        "What is your skin type or main skin goal? Then I will choose two individual products.",
        "Was ist dein Hauttyp oder wichtigstes Hautziel? Dann wähle ich zwei einzelne Produkte."
      ),
      actions: suppressPreviouslySentProductCards(products.map((item) => productAction(item, lang)), previousContext.product_ids, message),
      lang,
      context: responseContext("product_recommendation", products, []),
    }, 200, origin, { "X-SOVAH-AI-Used": "0" });
  }

  const scarFlow = scarConcernFlow(message, history, lang);
  if (scarFlow) {
    return jsonResponse(
      {
        reply: scarFlow.reply,
        actions: scarFlow.actions,
        lang,
        context: responseContext(
          "general_skincare",
          scarFlow.products,
          []
        ),
      },
      200,
      origin,
      { "X-SOVAH-AI-Used": "0" }
    );
  }

  const targetedConcernProduct =
    isProductSeekingConcernRequest(message) &&
    !isExplicitFullRoutineRequest(message) &&
    !isLimitedProductRecommendationRequest(message) &&
    !hasExplicitProductMention(message)
      ? focusedProductForMessage(message)
      : null;
  if (targetedConcernProduct) {
    return jsonResponse(
      {
        reply: targetedConcernProductReply(targetedConcernProduct, lang),
        actions: [productAction(targetedConcernProduct, lang)],
        lang,
        context: responseContext(
          "product_recommendation",
          [targetedConcernProduct],
          []
        ),
      },
      200,
      origin,
      { "X-SOVAH-AI-Used": "0" }
    );
  }

  if (inferIntent(message, [], []) === "greeting") {
    return jsonResponse(
      {
        reply: tr(
          lang,
          "Hallo! Waar kan ik je mee helpen: een product, een huidklacht of een volledige routine?",
          "Hello! How can I help: with a product, a skin concern, or a full routine?",
          "Hallo! Wobei kann ich helfen: bei einem Produkt, einem Hautziel oder einer vollständigen Routine?"
        ),
        actions: [],
        lang,
        context: responseContext("greeting", [], []),
      },
      200,
      origin,
      { "X-SOVAH-AI-Used": "0" }
    );
  }

  let usedAI = false;
  let resolverUsed = false;
  const matchedProducts = deterministicProductMatches(message);
  const limitedProductRequest = isLimitedProductRecommendationRequest(message);
  const explicitSimpleRoutineRequest = isExplicitSimpleRoutineRequest(message);
  const explicitFullRoutineRequest = isExplicitFullRoutineRequest(message);
  const matchedSimpleRoutine = limitedProductRequest || explicitSimpleRoutineRequest
    ? simpleRoutineForMessage(message)
    : null;
  const matchedFullRoutine = explicitFullRoutineRequest
    ? fullRoutineForMessage(message)
    : null;
  const matchedAddOn = limitedProductRequest && !productLimit ? addOnForMessage(message) : null;
  const deterministicProducts = limitedProductRequest
    ? matchedAddOn
      ? [matchedAddOn]
      : []
    : matchedProducts;
  const deterministicBundles = matchedSimpleRoutine
    ? [matchedSimpleRoutine]
    : matchedFullRoutine
      ? [matchedFullRoutine]
    : limitedProductRequest
      ? []
      : deterministicBundleMatches(message);
  let intent = inferIntent(message, deterministicProducts, deterministicBundles);

  if (intent === "compatibility") {
    const compatibilityProducts = unique([
      ...deterministicProducts,
      ...explicitlyMentionedProducts(message),
    ]).filter(
      (product, index, products) =>
        products.findIndex((candidate) => candidate.id === product.id) === index
    );
    const directCompatibility = directAvoidanceCompatibility(
      compatibilityProducts,
      lang
    );
    if (directCompatibility) {
      return jsonResponse(
        {
          reply: directCompatibility.reply,
          actions: suppressPreviouslySentProductCards(directCompatibility.actions, previousContext.product_ids, message),
          lang,
          context: responseContext(
            "compatibility",
            compatibilityProducts,
            []
          ),
        },
        200,
        origin,
        { "X-SOVAH-AI-Used": "0" }
      );
    }
  }

  let selectedProducts = deterministicProducts;
  let selectedBundles = deterministicBundles;
  let resolver: ResolverResult | null = null;
  let simpleRoutineFollowUp = false;

  const latestAssistant = normalize(latestAssistantMessage(history));
  const followsSimpleRoutineQuestion =
    !explicitFullRoutineRequest &&
    Boolean(simpleRoutineTarget(message)) &&
    !previousContext.product_ids.length && !previousContext.bundle_ids.length &&
    /(huidtype|huidklacht|voorkeur|skin type|skin concern|prefer|hauttyp|hautziel|bevorzug|simple routine)/.test(
      latestAssistant
    );
  const currentDetail = requestedProductDetailIntent(message, selectedBundles);
  const contextualFollowUp =
    isContextDependentFollowUp(message) || followsSimpleRoutineQuestion ||
    ((Boolean(currentDetail) || explicitlyRequestsProductCard(message)) && !selectedProducts.length && !selectedBundles.length);

  if (contextualFollowUp) {
    if (currentDetail === "compatibility" && explicitlyMentionedProducts(message).length === 1 &&
        /\b(het|dit|dat|die|deze|hem|it|this|that|them|ihn|es|das|damit)\b/.test(normalize(message))) {
      const explicit = explicitlyMentionedProducts(message)[0];
      const prior = previousContext.product_ids.map((id) => productsById.get(id))
        .find((product) => product && product.id !== explicit.id);
      if (prior) selectedProducts = [prior, explicit];
    }
    if (!selectedProducts.length) {
      selectedProducts = previousContext.product_ids
        .map((id) => productsById.get(id))
        .filter((item): item is Product => Boolean(item));

      if (!selectedProducts.length) {
        selectedProducts = recentProductsFromHistory(history);
      }
    }

    if (!selectedBundles.length && !selectedProducts.length) {
      selectedBundles = previousContext.bundle_ids
        .map((id) => bundlesById.get(id))
        .filter((item): item is Bundle => Boolean(item));

      if (!selectedBundles.length) {
        selectedBundles = recentBundlesFromHistory(history);
      }
    }

    intent = inferFollowUpIntent(
      message,
      history,
      selectedProducts,
      selectedBundles,
      previousContext.intent
    );

    const simpleRoutine = followsSimpleRoutineQuestion
      ? simpleRoutineForMessage(message)
      : null;
    const followUpAddOn = followsSimpleRoutineQuestion &&
      !/(twee producten|two products|zwei produkte)/.test(latestAssistant)
      ? addOnForMessage(message)
      : null;
    if (followUpAddOn) {
      selectedProducts = [followUpAddOn];
    }
    if (simpleRoutine) {
      selectedProducts = selectedProducts
        .filter(isAddOnProduct)
        .filter((product) => !simpleRoutine.product_ids.includes(product.id))
        .slice(0, 1);
      selectedBundles = [simpleRoutine];
      intent = "product_recommendation";
      simpleRoutineFollowUp = true;
    }
  }

  if (intent === "compatibility") {
    const direct = directAvoidanceCompatibility(selectedProducts, lang);
    if (direct) {
      return jsonResponse({
        reply: direct.reply,
        actions: suppressPreviouslySentProductCards(direct.actions, previousContext.product_ids, message),
        lang,
        context: responseContext(intent, selectedProducts, selectedBundles),
      }, 200, origin, { "X-SOVAH-AI-Used": "0" });
    }
  }

  const productLookupIntents: Intent[] = [
    "product_info",
    "ingredients",
    "certifications",
    "usage",
    "compatibility",
    "comparison",
  ];
  const needsProductResolution =
    productLookupIntents.includes(intent) && !selectedProducts.length;
  const needsBundleResolution =
    intent === "bundle_contents" && !selectedBundles.length;
  const incompleteComparison =
    intent === "comparison" && selectedProducts.length < 2;
  const unresolvedFollowUp =
    contextualFollowUp &&
    !followsSimpleRoutineQuestion &&
    !selectedProducts.length &&
    !selectedBundles.length;
  const needsConcernRecommendationResolution =
    !limitedProductRequest &&
    !selectedProducts.length &&
    !selectedBundles.length &&
    (intent === "product_recommendation" ||
      (intent === "general_skincare" &&
        isProductSeekingConcernRequest(message)));
  const shouldResolve =
    needsProductResolution ||
    needsBundleResolution ||
    incompleteComparison ||
    unresolvedFollowUp ||
    needsConcernRecommendationResolution;

  if (shouldResolve && openai) {
    try {
      resolverUsed = true;
      resolver = safeResolverResult(await resolveWithAI(message, history, lang));
      if (resolver) {
        usedAI = true;
        intent = resolver.intent;
        selectedProducts = resolver.product_ids
          .map((id) => productsById.get(id))
          .filter((item): item is Product => Boolean(item))
          .slice(0, 2);
        selectedBundles = resolver.bundle_ids
          .map((id) => bundlesById.get(id))
          .filter((item): item is Bundle => Boolean(item));

        if (
          resolver.needs_clarification &&
          resolver.clarification_question &&
          resolver.confidence < 0.72
        ) {
          return jsonResponse(
            {
              reply: resolver.clarification_question,
              actions: [],
              lang,
              context: responseContext(
                intent,
                selectedProducts,
                selectedBundles
              ),
              ...(DEBUG
                ? {
                    meta: {
                      aiUsed: true,
                      resolverUsed: true,
                      resolver,
                    },
                  }
                : {}),
            },
            200,
            origin,
            { "X-SOVAH-AI-Used": "1" }
          );
        }
      }
    } catch (error) {
      logOpenAIError("resolver", error);
    }
  }

  // Only expand a routine into full product context when a comparison needs it.
  if (
    selectedBundles.length &&
    !selectedProducts.length &&
    (intent === "compatibility" || intent === "comparison")
  ) {
    selectedProducts = unique(selectedBundles.flatMap((bundle) => bundle.product_ids))
      .map((id) => productsById.get(id))
      .filter((item): item is Product => Boolean(item))
      .slice(0, 4);
  }

  if (explicitlyRequestsProductCard(message) && !currentDetail && selectedProducts.length === 1 && !selectedBundles.length) {
    const product = selectedProducts[0];
    return jsonResponse({
      reply: tr(lang, `Hier is **${product.title}**.`, `Here is **${product.title}**.`, `Hier ist **${product.title}**.`),
      actions: [productAction(product, lang)],
      lang,
      context: responseContext("product_info", [product], []),
    }, 200, origin, { "X-SOVAH-AI-Used": "0" });
  }

  let answer: AnswerResult | null = null;
  if (openai) {
    try {
      answer = await answerWithAI({
        message,
        history,
        lang,
        intent,
        selectedProducts,
        selectedBundles,
      });
      if (answer) usedAI = true;
    } catch (error) {
      logOpenAIError("answer", error);
    }
  }

  if (answer) {
    const handoff = effectiveHandoff(
      answer,
      message,
      intent,
      selectedProducts,
      selectedBundles
    );
    const selectedSimpleRoutine = selectedBundles.find(isSimpleRoutine);
    const selectedRequestedRoutine = selectedBundles[0];
    const selectedAddOn = selectedProducts.find(isAddOnProduct);
    const selectedRoutineUsage =
      selectedRequestedRoutine && intent === "usage"
        ? selectedRequestedRoutine.how_to_use?.[lang] ||
          selectedRequestedRoutine.how_to_use?.en ||
          ""
        : "";
    const answerForActions =
      limitedProductRequest ||
      explicitSimpleRoutineRequest ||
      explicitFullRoutineRequest ||
      followsSimpleRoutineQuestion ||
      simpleRoutineFollowUp
        ? {
            ...answer,
            product_ids:
              selectedSimpleRoutine && selectedAddOn ? [selectedAddOn.id] : [],
            bundle_ids: selectedRequestedRoutine ? [selectedRequestedRoutine.id] : [],
          }
        : answer;
    const actions = suppressPreviouslySentProductCards(
      buildActions(
        answerForActions,
        selectedProducts,
        selectedBundles,
        lang,
        handoff
      ),
      previousContext.product_ids,
      message
    );
    const needsSimpleRoutineDetails =
      (limitedProductRequest ||
        explicitSimpleRoutineRequest ||
        followsSimpleRoutineQuestion) &&
      !selectedSimpleRoutine;
    const reply = needsSimpleRoutineDetails
      ? tr(
          lang,
          "Wat is je huidtype of belangrijkste huidklacht? Bijvoorbeeld droog, gevoelig, vet, gecombineerd, normaal, puistjes, dofheid of huidveroudering. Dan kies ik de passende Simple Routine met twee producten.",
          "What is your skin type or main skin concern? For example dry, sensitive, oily, combination, normal, breakouts, dullness, or signs of ageing. Then I will select the matching two-product Simple Routine.",
          "Was ist dein Hauttyp oder dein wichtigstes Hautziel? Zum Beispiel trocken, empfindlich, fettig, Mischhaut, normal, Unreinheiten, fahle Haut oder Hautalterung. Dann wähle ich die passende Simple Routine mit zwei Produkten."
        )
      : selectedRoutineUsage
        ? `**${selectedRequestedRoutine!.name}**\n\n${selectedRoutineUsage}`
        : selectedSimpleRoutine &&
          (limitedProductRequest ||
            explicitSimpleRoutineRequest ||
            followsSimpleRoutineQuestion ||
            simpleRoutineFollowUp)
        ? simpleRoutineReply(selectedSimpleRoutine, selectedAddOn, lang)
        : ensureHandoffCopy(answer.reply, handoff, lang);
    return jsonResponse(
      {
        reply,
        actions,
        lang,
        context: responseContext(
          intent,
          selectedProducts,
          selectedBundles
        ),
        ...(DEBUG
          ? {
              meta: {
                aiUsed: usedAI,
                resolverUsed,
                intent,
                selectedProductIds: selectedProducts.map((p) => p.id),
                selectedBundleIds: selectedBundles.map((b) => b.id),
                models: {
                  resolver: RESOLVER_MODEL,
                  answer: ANSWER_MODEL,
                },
              },
            }
          : {}),
      },
      200,
      origin,
      { "X-SOVAH-AI-Used": usedAI ? "1" : "0" }
    );
  }

  const fallback = deterministicFallback({
    message,
    lang,
    intent,
    products: selectedProducts,
    bundles: selectedBundles,
  });
  return jsonResponse(
    {
      reply: fallback.reply,
      actions: suppressPreviouslySentProductCards(
        fallback.actions,
        previousContext.product_ids,
        message
      ),
      lang,
      context: responseContext(
        intent,
        selectedProducts,
        selectedBundles
      ),
      ...(DEBUG
        ? {
            meta: {
              aiUsed: usedAI,
              resolverUsed,
              intent,
              selectedProductIds: selectedProducts.map((p) => p.id),
              selectedBundleIds: selectedBundles.map((b) => b.id),
              fallback: true,
            },
          }
        : {}),
    },
    200,
    origin,
    { "X-SOVAH-AI-Used": usedAI ? "1" : "0" }
  );
}

/**
 * Lightweight, deterministic .crystal JSX-like source inspection & normalization helpers.
 *
 * Works with zero native/WASM dependencies inside Aura's App Host utilityProcess
 * and complements Crystal's full `@repo/crystal-format` AST/merge3 engine.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import type { CrystalPageSummary, DesignToken, DesignTokenCategory } from "./types";

const MAX_VERBATIM_DATA_URL_CHARS = 256;

export function slugifyAscii(
  raw: string,
  fallback = "untitled",
  maxLen = 48,
): string {
  const normalized = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/-+$/g, "");
  return normalized.length > 0 ? normalized : fallback;
}

/**
 * Deterministic FNV-1a 64-bit hex fingerprint for `.crystal` source text.
 */
export function computeCrystalFingerprint(source: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < source.length; i += 1) {
    hash ^= BigInt(source.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Elide long inline base64 `data:` URLs (matching `@repo/crystal-format`'s
 * `elideInlineData` convention) so agent read windows stay compact.
 */
export function elideInlineDataUrls(source: string): string {
  return source.replace(
    /data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=]+)/g,
    (full, mediaType: string, payload: string) => {
      if (full.length <= MAX_VERBATIM_DATA_URL_CHARS) return full;
      const decodedBytes = Math.floor((payload.length * 3) / 4);
      const digest = computeCrystalFingerprint(payload);
      return `asset:${mediaType};fp=${digest};bytes=${decodedBytes}`;
    },
  );
}

/**
 * Extract page summaries and top-level frame names from `.crystal` JSX-like text.
 */
export function inspectCrystalPages(source: string): CrystalPageSummary[] {
  const pages: CrystalPageSummary[] = [];
  const pageRegex = /<Page\b([^>]*)>([\s\S]*?)<\/Page>/g;

  let match: RegExpExecArray | null = pageRegex.exec(source);
  let index = 0;
  while (match !== null) {
    index += 1;
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const idMatch = /\bid=["']([^"']+)["']/.exec(attrs);
    const nameMatch = /\bname=["']([^"']+)["']/.exec(attrs);
    const frameNames: string[] = [];
    const frameRegex = /<Frame\b([^>]*)/g;
    let frameMatch: RegExpExecArray | null = frameRegex.exec(body);
    while (frameMatch !== null) {
      const fAttrs = frameMatch[1] ?? "";
      const fName = /\bname=["']([^"']+)["']/.exec(fAttrs)?.[1];
      if (fName) frameNames.push(fName);
      frameMatch = frameRegex.exec(body);
    }
    const tagMatches = body.match(/<[A-Z][A-Za-z0-9]*/g);
    pages.push({
      id: idMatch?.[1] ?? `page-${index}`,
      name: nameMatch?.[1] ?? `Page ${index}`,
      frameNames,
      nodeCount: tagMatches ? tagMatches.length : 0,
    });
    match = pageRegex.exec(source);
  }

  if (pages.length === 0) {
    const frameNames: string[] = [];
    const frameRegex = /<Frame\b([^>]*)/g;
    let frameMatch: RegExpExecArray | null = frameRegex.exec(source);
    while (frameMatch !== null) {
      const fAttrs = frameMatch[1] ?? "";
      const fName = /\bname=["']([^"']+)["']/.exec(fAttrs)?.[1];
      if (fName) frameNames.push(fName);
      frameMatch = frameRegex.exec(source);
    }
    const tagMatches = source.match(/<[A-Z][A-Za-z0-9]*/g);
    pages.push({
      id: "page-1",
      name: "Page 1",
      frameNames,
      nodeCount: tagMatches ? tagMatches.length : 0,
    });
  }

  return pages;
}

function mapCrystalTokenTypeToCategory(rawType: string): DesignTokenCategory {
  const lower = rawType.toLowerCase();
  if (lower === "color") return "color";
  if (lower === "spacing" || lower === "dimension") return "spacing";
  if (
    lower === "fontfamily" ||
    lower === "fontsize" ||
    lower === "fontweight" ||
    lower === "lineheight" ||
    lower === "letterspacing" ||
    lower === "typography"
  ) {
    return "typography";
  }
  if (lower === "borderradius" || lower === "radius") return "radius";
  if (lower === "effect" || lower === "shadow" || lower === "boxshadow") {
    return "shadow";
  }
  return "other";
}

function mapCategoryToCrystalTokenType(
  category: DesignTokenCategory,
  value: string,
): string {
  if (category === "color" || /^#[0-9a-fA-F]{3,8}$/.test(value.trim())) {
    return "color";
  }
  if (category === "radius") return "borderRadius";
  if (category === "spacing") return "spacing";
  if (category === "typography") {
    return /^\d+(?:\.\d+)?(?:px)?$/.test(value.trim()) ? "fontSize" : "fontFamily";
  }
  if (category === "shadow") return "effect";
  return /^\d+(?:\.\d+)?(?:px)?$/.test(value.trim()) ? "dimension" : "color";
}

/**
 * Extract design tokens from `.crystal` source, supporting both:
 * 1. Crystal v1 native `<Tokens id="...">` lines (`path: type = "value"`)
 * 2. Legacy `<Token name="..." category="..." value="..." />` XML tags
 */
export function extractCrystalTokensFromSource(source: string): DesignToken[] {
  const byName = new Map<string, DesignToken>();

  // 1. Legacy `<Token name="..." category="..." value="..." />` tags
  const tokenRegex = /<Token\b([^>]*)\/?>/g;
  let match: RegExpExecArray | null = tokenRegex.exec(source);
  while (match !== null) {
    const attrs = match[1] ?? "";
    const name = /\bname=["']([^"']+)["']/.exec(attrs)?.[1];
    const value = /\bvalue=["']([^"']+)["']/.exec(attrs)?.[1];
    const categoryRaw = /\bcategory=["']([^"']+)["']/.exec(attrs)?.[1];
    const theme = /\btheme=["']([^"']+)["']/.exec(attrs)?.[1];
    const description = /\bdescription=["']([^"']+)["']/.exec(attrs)?.[1];
    if (name && value) {
      const category = mapCrystalTokenTypeToCategory(categoryRaw ?? (value.startsWith("#") ? "color" : "other"));
      byName.set(name, {
        name,
        category,
        value,
        ...(theme ? { theme } : {}),
        ...(description ? { description } : {}),
      });
    }
    match = tokenRegex.exec(source);
  }

  // 2. Crystal v1 `<Tokens ...>...</Tokens>` blocks (`path: type = "value"` or block form)
  const blockRegex = /<Tokens\b([^>]*)>([\s\S]*?)<\/Tokens>/g;
  let blockMatch: RegExpExecArray | null = blockRegex.exec(source);
  while (blockMatch !== null) {
    const attrs = blockMatch[1] ?? "";
    const body = blockMatch[2] ?? "";
    const setId = /\bid=["']([^"']+)["']/.exec(attrs)?.[1];
    const theme = setId === "light" || setId === "dark" ? setId : undefined;

    for (const rawLine of body.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("<")) continue;
      // Line form: `color.workbench-blue: color = "#3d63dd" -- "desc"`
      const lineMatch =
        /^([A-Za-z0-9_.-]+)\s*:\s*([A-Za-z]+)\s*=\s*"([^"]+)"(?:\s*--\s*"([^"]*)")?/.exec(
          line,
        );
      if (lineMatch) {
        const [, name, rawType, value, description] = lineMatch;
        if (name && rawType && value) {
          byName.set(name, {
            name,
            category: mapCrystalTokenTypeToCategory(rawType),
            value,
            ...(theme ? { theme } : {}),
            ...(description ? { description } : {}),
          });
        }
        continue;
      }
      // Block form: `color brand.color { ink: #0E0F14; white: #FFFFFF; }`
      const groupMatch = /^([A-Za-z]+)\s+([A-Za-z0-9_.-]+)\s*\{([^}]+)\}/.exec(
        line,
      );
      if (groupMatch) {
        const [, rawType, prefix, entries] = groupMatch;
        for (const part of entries!.split(";")) {
          const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.+?)\s*$/.exec(part);
          if (!kv) continue;
          const key = `${prefix}.${kv[1]}`;
          const value = kv[2]!.replace(/^["']|["']$/g, "");
          byName.set(key, {
            name: key,
            category: mapCrystalTokenTypeToCategory(rawType!),
            value,
            ...(theme ? { theme } : {}),
          });
        }
      }
    }
    blockMatch = blockRegex.exec(source);
  }

  return [...byName.values()];
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeXmlAttr(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function extractNumericAttr(attrs: string, name: string): number | undefined {
  const re = new RegExp(`\\b${name}=\\{\\s*([+-]?\\d+(?:\\.\\d+)?)\\s*\\}`);
  const m = re.exec(attrs);
  if (m) return Number(m[1]);
  const strRe = new RegExp(`\\b${name}=["']([+-]?\\d+(?:\\.\\d+)?)(?:px)?["']`);
  const sm = strRe.exec(attrs);
  return sm ? Number(sm[1]) : undefined;
}

/**
 * Normalize legacy/agent-shorthand `.crystal` markup into valid `@repo/crystal-format` v1 text
 * so Crystal's real parser (`parse(text, { mode: "lenient", dialect: "agent" })`) can render it
 * directly on the Skia/WASM canvas.
 *
 * Already-valid Crystal v1 documents pass through intact.
 */
export function normalizeCrystalSourceForFormat(source: string): string {
  let out = source.trim();
  if (!out) return out;

  // Build token lookup for `$token.name` -> `{token.name}` / literal resolution.
  const extractedTokens = extractCrystalTokensFromSource(out);
  const tokenMap = new Map(extractedTokens.map((t) => [t.name, t]));
  const emittedTokenPaths = new Set<string>();

  // 1. Normalize `<Crystal ...>` root tag: replace `format="1"` / strip unknown `title="..."`
  if (/^<Crystal\b/i.test(out)) {
    out = out.replace(/^<Crystal\b([^>]*)>/i, (_full, rawAttrs: string) => {
      const baseFontMatch = /\bbaseFontSize=\{\s*(\d+(?:\.\d+)?)\s*\}/.exec(
        rawAttrs,
      );
      const baseFontSize = baseFontMatch ? baseFontMatch[1] : "16";
      return `<Crystal version="1" baseFontSize={${baseFontSize}}>`;
    });
  } else if (/<Page\b/.test(out)) {
    out = `<Crystal version="1" baseFontSize={16}>\n${out}\n</Crystal>`;
  }

  // 2. Convert legacy `<Tokens><Token name="..." value="..." /></Tokens>` to Crystal v1 token lines.
  out = out.replace(
    /<Tokens\b([^>]*)>([\s\S]*?)<\/Tokens>/g,
    (full, attrs: string, body: string) => {
      if (!/<Token\b/.test(body)) {
        // Already Crystal v1 token block; record any declared paths.
        for (const t of extractCrystalTokensFromSource(full)) {
          emittedTokenPaths.add(t.name);
        }
        return full;
      }
      const tokens = extractCrystalTokensFromSource(full);
      const lines: string[] = [];
      for (const tok of tokens) {
        const crystalType = mapCategoryToCrystalTokenType(
          tok.category,
          tok.value,
        );
        // Only emit clean color/dimension/borderRadius/spacing/fontSize/fontFamily tokens.
        let normalizedVal = tok.value.trim();
        if (
          (crystalType === "borderRadius" ||
            crystalType === "spacing" ||
            crystalType === "dimension" ||
            crystalType === "fontSize") &&
          /^\d+(?:\.\d+)?$/.test(normalizedVal)
        ) {
          normalizedVal = `${normalizedVal}px`;
        }
        if (crystalType === "color" && !/^#[0-9a-fA-F]{3,8}$/.test(normalizedVal)) {
          continue;
        }
        const descSuffix = tok.description
          ? ` -- ${JSON.stringify(tok.description)}`
          : "";
        lines.push(
          `  ${tok.name}: ${crystalType} = ${JSON.stringify(normalizedVal)}${descSuffix}`,
        );
        emittedTokenPaths.add(tok.name);
      }
      const idMatch = /\bid=["']([^"']+)["']/.exec(attrs);
      const nameMatch = /\bname=["']([^"']+)["']/.exec(attrs);
      const idAttr = idMatch?.[1] ?? "aura";
      const nameAttr = nameMatch?.[1] ?? "Aura";
      if (lines.length === 0) return "";
      return `<Tokens id="${idAttr}" name="${nameAttr}">\n${lines.join("\n")}\n</Tokens>`;
    },
  );

  // 3. Convert `$token.name` references in attribute values to `{token.name}` (or literal fallback).
  out = out.replace(
    /=(["'])\$([A-Za-z0-9_.-]+)\1/g,
    (_full, quote: string, tokenName: string) => {
      if (emittedTokenPaths.has(tokenName)) {
        return `=${quote}{${tokenName}}${quote}`;
      }
      const found = tokenMap.get(tokenName);
      if (found) {
        return `=${quote}${found.value}${quote}`;
      }
      return `=${quote}#191919${quote}`;
    },
  );

  // 4. Convert self-closing `<Text ... content="..." ... />` shorthand into Crystal v1 `<Text ...><p>...</p></Text>`.
  out = out.replace(/<Text\b([^>]*?)\/>/g, (_full, rawAttrs: string) => {
    const contentMatch = /\bcontent=(["'])([\s\S]*?)\1/.exec(rawAttrs);
    const rawContent = contentMatch ? unescapeXmlAttr(contentMatch[2]!) : "";
    let attrs = rawAttrs.replace(/\s*\bcontent=(["'])[\s\S]*?\1/, "");

    const fontSize =
      extractNumericAttr(attrs, "fontSize") ??
      extractNumericAttr(attrs, "size") ??
      14;
    const fontWeight =
      extractNumericAttr(attrs, "fontWeight") ??
      extractNumericAttr(attrs, "weight");

    // Rename legacy typography & paint attrs to Crystal v1 names
    attrs = attrs
      .replace(/\bfontSize=/g, "size=")
      .replace(/\bfontWeight=/g, "weight=")
      .replace(/\bfontFamily=/g, "family=");

    if (/\bcolor=/.test(attrs) && !/\bfill=/.test(attrs)) {
      attrs = attrs.replace(/\bcolor=/g, "fill=");
    }
    if (!/\bsize=/.test(attrs)) {
      attrs += ` size={${fontSize}}`;
    }
    if (!/\bw=/.test(attrs)) {
      // Generous width estimate so CJK and Latin text never clips.
      const estW = Math.max(48, Math.ceil(rawContent.length * fontSize * 1.05));
      attrs += ` w={${estW}}`;
    }
    if (!/\bh=/.test(attrs)) {
      const estH = Math.max(20, Math.ceil(fontSize * 1.45));
      attrs += ` h={${estH}}`;
    }

    const spanAttrs = [
      `size={${fontSize}}`,
      ...(fontWeight !== undefined ? [`weight={${fontWeight}}`] : []),
    ].join(" ");

    const escapedLines = rawContent
      .split("\n")
      .map((line) => `<p><span ${spanAttrs}>${escapeXmlText(line)}</span></p>`)
      .join("");

    return `<Text${attrs.trimEnd()}>${escapedLines || `<p><span ${spanAttrs}></span></p>`}</Text>`;
  });

  // 5. Rename `fontSize=` / `fontWeight=` / `color=` on opening `<Text ...>` tags that already have children.
  out = out.replace(/<Text\b([^>]*?)>/g, (_full, rawAttrs: string) => {
    let attrs = rawAttrs
      .replace(/\bfontSize=/g, "size=")
      .replace(/\bfontWeight=/g, "weight=")
      .replace(/\bfontFamily=/g, "family=");
    if (/\bcolor=/.test(attrs) && !/\bfill=/.test(attrs)) {
      attrs = attrs.replace(/\bcolor=/g, "fill=");
    }
    return `<Text${attrs}>`;
  });

  // 6. On `<Frame>`, `<Rect>`, `<Ellipse>` tags, map stray `color=` to `fill=` if `fill=` is absent.
  out = out.replace(
    /<(Frame|Rect|Ellipse|Path|Polygon|Star)\b([^>]*?)(\/?)>/g,
    (_full, tag: string, rawAttrs: string, selfClose: string) => {
      let attrs = rawAttrs;
      if (/\bcolor=/.test(attrs) && !/\bfill=/.test(attrs)) {
        attrs = attrs.replace(/\bcolor=/g, "fill=");
      }
      return `<${tag}${attrs}${selfClose}>`;
    },
  );

  return out;
}

/**
 * Extract hex color literals used directly in `.crystal` source (helpful for
 * detecting unbound hardcoded colors against AgHub brand constraints).
 */
export function extractHexColors(source: string): string[] {
  const matches = source.match(/#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?\b/g) ?? [];
  return [...new Set(matches.map((hex) => hex.toLowerCase()))];
}

export function createStarterCrystalSource(title: string): string {
  const safeTitle = title.replace(/"/g, "'");
  const escapedTitle = escapeXmlText(safeTitle);
  return [
    `<Crystal version="1" baseFontSize={16}>`,
    `<Tokens id="aura" name="Aura">`,
    `  color.workbench-blue: color = "#3d63dd" -- "Aura primary Workbench Blue accent"`,
    `  color.surface-base: color = "#ffffff" -- "Aura flat panel base"`,
    `  color.text-primary: color = "#191919" -- "Aura primary ink"`,
    `  radius.control: borderRadius = "6px" -- "Aura desktop control corner radius"`,
    `</Tokens>`,
    `<Page id="page-1" name="Main">`,
    `  <Frame id="frame-root" name="${safeTitle}" x={0} y={0} w={1280} h={800} layout="column" gap={16} padding={24} fill="{color.surface-base}">`,
    `    <Text id="title-1" name="Title" x={24} y={24} w={480} h={32} size={20} weight={600} fill="{color.text-primary}"><p><span size={20} weight={600}>${escapedTitle}</span></p></Text>`,
    `  </Frame>`,
    `</Page>`,
    `</Crystal>`,
    "",
  ].join("\n");
}

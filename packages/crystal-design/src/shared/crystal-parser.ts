/**
 * Lightweight, deterministic .crystal JSX-like source inspection helpers.
 *
 * Works with zero native/WASM dependencies inside Aura's App Host utilityProcess
 * and complements Crystal's full `@repo/crystal-format` AST/merge3 engine.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import type { CrystalPageSummary, DesignToken } from "./types";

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

/**
 * Extract `<Token name="..." category="..." value="..." />` declarations if
 * present in the `.crystal` source.
 */
export function extractCrystalTokensFromSource(source: string): DesignToken[] {
  const tokens: DesignToken[] = [];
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
      const category =
        categoryRaw === "color" ||
        categoryRaw === "spacing" ||
        categoryRaw === "typography" ||
        categoryRaw === "radius" ||
        categoryRaw === "shadow"
          ? categoryRaw
          : "other";
      tokens.push({
        name,
        category,
        value,
        ...(theme ? { theme } : {}),
        ...(description ? { description } : {}),
      });
    }
    match = tokenRegex.exec(source);
  }
  return tokens;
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
  return [
    `<Crystal title="${safeTitle}" format="1">`,
    `  <Tokens>`,
    `    <Token name="color.workbench-blue" category="color" value="#3d63dd" theme="light" description="Aura primary Workbench Blue accent" />`,
    `    <Token name="color.surface-base" category="color" value="#ffffff" theme="light" description="Aura flat panel base" />`,
    `    <Token name="color.text-primary" category="color" value="#191919" theme="light" description="Aura primary ink" />`,
    `    <Token name="radius.control" category="radius" value="6px" description="Aura desktop control corner radius" />`,
    `  </Tokens>`,
    `  <Page id="page-1" name="Main">`,
    `    <Frame id="frame-root" name="${safeTitle}" x={0} y={0} w={1280} h={800} layout="column" gap={16} padding={24} fill="$color.surface-base">`,
    `      <Text id="title-1" content="${safeTitle}" fontSize={20} fontWeight={600} color="$color.text-primary" />`,
    `    </Frame>`,
    `  </Page>`,
    `</Crystal>`,
    "",
  ].join("\n");
}

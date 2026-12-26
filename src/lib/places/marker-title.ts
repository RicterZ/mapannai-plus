/**
 * Resolve the canonical Marker title when creating a marker from a search query.
 *
 * City/region prefixes in search queries (e.g. "上海 虹桥新天地购物中心") are only
 * for search disambiguation. The saved Marker title should be the real place name:
 * 1. Explicit caller-provided `title` (trimmed), if non-empty
 * 2. Canonical POI name returned by the map provider (`searchResultName`, trimmed), if non-empty
 * 3. Fallback to `fallbackName` (trimmed)
 */
export function resolveMarkerTitle(params: {
  title?: string
  searchResultName?: string
  fallbackName: string
}): string {
  const explicitTitle = params.title?.trim()
  if (explicitTitle) return explicitTitle

  const canonicalName = params.searchResultName?.trim()
  if (canonicalName) return canonicalName

  return params.fallbackName.trim()
}

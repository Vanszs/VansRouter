const UNICODE_PROPERTY_ESCAPE = /(^|[^\\])(\\\\)*\\[pP]\{/;

export function hasUnicodePropertyEscape(pattern) {
  return typeof pattern === "string" && UNICODE_PROPERTY_ESCAPE.test(pattern);
}

function hasLookaround(pattern) {
  if (typeof pattern !== "string") return false;
  let inCharacterClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      i++;
    } else if (inCharacterClass) {
      if (char === "]") inCharacterClass = false;
    } else if (char === "[") {
      inCharacterClass = true;
    } else if (char === "(" && /^\(\?<?[=!]/.test(pattern.slice(i, i + 4))) {
      return true;
    }
  }
  return false;
}

function stripNode(node, stats) {
  if (Array.isArray(node)) {
    let changed = false;
    const next = node.map((item) => {
      const cleaned = stripNode(item, stats);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    return changed ? next : node;
  }
  if (!node || typeof node !== "object") return node;

  let changed = false;
  const next = {};
  for (const [key, value] of Object.entries(node)) {
    if ((key === "pattern" && (hasUnicodePropertyEscape(value) || hasLookaround(value))) || key === "uniqueItems") {
      stats.removed++;
      changed = true;
      continue;
    }
    if ((key === "properties" || key === "$defs" || key === "definitions") && value && typeof value === "object" && !Array.isArray(value)) {
      let mapChanged = false;
      const mapped = {};
      for (const [entryKey, entrySchema] of Object.entries(value)) {
        const cleaned = stripNode(entrySchema, stats);
        if (cleaned !== entrySchema) mapChanged = true;
        mapped[entryKey] = cleaned;
      }
      if (mapChanged) changed = true;
      next[key] = mapChanged ? mapped : value;
      continue;
    }
    if (key === "default" || key === "enum") {
      next[key] = value;
      continue;
    }
    const cleaned = stripNode(value, stats);
    if (cleaned !== value) changed = true;
    next[key] = cleaned;
  }
  return changed ? next : node;
}

export function stripCodexUnsupportedPatterns(schema, stats = { removed: 0 }) {
  return stripNode(schema, stats);
}

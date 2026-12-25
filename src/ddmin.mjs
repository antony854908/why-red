/**
 * Zeller's ddmin: the smallest subset of `items` for which `fails` is still true.
 * `fails(items)` must already be true. `fails` returns null to end the search early, and the
 * smallest set known at that point is returned.
 */
export async function ddmin(items, fails) {
  let current = items;
  let chunks = 2;
  while (current.length > 1) {
    const size = Math.ceil(current.length / chunks);
    const parts = [];
    for (let i = 0; i < current.length; i += size) parts.push(current.slice(i, i + size));
    let next = null;
    for (const part of parts) {
      const result = await fails(part);
      if (result === null) return current;
      if (result) {
        next = { items: part, chunks: 2 };
        break;
      }
    }
    if (!next && parts.length > 2) {
      for (const part of parts) {
        const rest = current.filter((item) => !part.includes(item));
        const result = await fails(rest);
        if (result === null) return current;
        if (result) {
          next = { items: rest, chunks: Math.max(chunks - 1, 2) };
          break;
        }
      }
    }
    if (next) {
      current = next.items;
      chunks = next.chunks;
    } else if (chunks >= current.length) {
      return current;
    } else {
      chunks = Math.min(chunks * 2, current.length);
    }
  }
  return current;
}

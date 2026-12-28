"use strict";

/**
 * Fixed-capacity ring buffer. Once full, pushing a new item drops the oldest one.
 * Capacity is clamped to at least 1 so a ring always holds something.
 */
function createRing(capacity) {
  const limit = Number.isFinite(capacity) ? Math.max(1, Math.floor(capacity)) : 1;
  const items = [];

  return {
    push(item) {
      items.push(item);
      if (items.length > limit) items.shift();
    },
    /** Snapshot of the buffer, oldest -> newest. Mutating it does not affect the ring. */
    toArray() {
      return items.slice();
    },
    /** New array with every item for which fn(item) is truthy, oldest -> newest. */
    filter(fn) {
      return items.filter(fn);
    },
    size() {
      return items.length;
    },
    clear() {
      items.length = 0;
    },
    capacity() {
      return limit;
    },
  };
}

module.exports = { createRing };

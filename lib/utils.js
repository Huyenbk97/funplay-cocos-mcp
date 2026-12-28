'use strict';

function safeJsonParse(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch (error) {
    return fallback;
  }
}

// Compact on purpose: this text goes to AI clients, where indentation costs tokens.
function safeStringify(value) {
  const seen = new WeakSet();
  return JSON.stringify(
    value,
    (key, current) => {
      if (typeof current === 'object' && current !== null) {
        if (seen.has(current)) {
          return '[Circular]';
        }
        seen.add(current);
      }
      return current;
    }
  );
}

module.exports = {
  safeJsonParse,
  safeStringify,
};

(function exposeMarkdownUtils(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.QuyangMarkdown = api;
  }
})(typeof globalThis === "undefined" ? this : globalThis, function createMarkdownUtils() {
  const SUPPORTED_COLORS = new Set([
    "#4D4A46",
    "#C34C4C",
    "#C47B28",
    "#9A7A20",
    "#3E7456",
    "#3F65A8",
    "#7A5798"
  ]);
  const colorToken = /<color:[^>]*>|<\/color>/gi;

  function normalizeColorMarkup(markdown) {
    const source = String(markdown || "");
    if (!/<color:|<\/color>/i.test(source)) return source;

    const plain = [];
    const styles = [];
    const colorStack = [];
    let cursor = 0;
    let match;

    const appendText = (text) => {
      const activeColor = [...colorStack].reverse().find(Boolean) || null;
      for (const character of text) {
        plain.push(character);
        styles.push(character === "\n" ? null : activeColor);
      }
    };

    colorToken.lastIndex = 0;
    while ((match = colorToken.exec(source)) !== null) {
      appendText(source.slice(cursor, match.index));
      const token = match[0];
      if (token.toLowerCase() === "</color>") {
        colorStack.pop();
      } else {
        const value = /^<color:(#[0-9A-Fa-f]{6})>$/i.exec(token)?.[1]?.toUpperCase();
        colorStack.push(value && SUPPORTED_COLORS.has(value) ? value : null);
      }
      cursor = colorToken.lastIndex;
    }
    appendText(source.slice(cursor));

    let output = "";
    let index = 0;
    while (index < plain.length) {
      const style = styles[index];
      let end = index + 1;
      while (end < plain.length && styles[end] === style) end++;
      const run = plain.slice(index, end).join("");
      if (style && run.trim()) {
        output += `<color:${style}>${run}</color>`;
      } else {
        output += run;
      }
      index = end;
    }
    return output;
  }

  return {
    SUPPORTED_COLORS,
    normalizeColorMarkup
  };
});

// The « → » line of a list item — `- **Lead.**\n  → why` — becomes a quote INSIDE the item, which the Agent view styles
// as a dim sub-line under the item's lead (agent-view-theme.css, `.av-md li > .av-md-quote`). Text-level and pure:
// only an INDENTED line starting with « → », after a list item of the same text, outside a fenced block.

const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const FENCE = /^\s*(`{3,}|~{3,})/;

export function arrowSublines(text: string): string {
  if (!text.includes('→')) return text;
  let inList = false;
  let fence: string | null = null;
  return text
    .split('\n')
    .map((line) => {
      const f = FENCE.exec(line);
      if (fence) {
        if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
        return line;
      }
      if (f) {
        fence = f[1];
        return line;
      }
      if (LIST_ITEM.test(line)) inList = true;
      else if (line.trim() !== '' && !/^\s/.test(line)) inList = false;
      return inList ? line.replace(/^(\s+)→ /, '$1> ') : line;
    })
    .join('\n');
}

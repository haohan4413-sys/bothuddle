// Escape the entire input first so raw HTML can never inject tags, attributes, or URLs.
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHTML(text) {
  return String(text).replace(/[&<>"']/g, c => entities[c]);
}

function inline(line) {
  return line.replace(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g, (_, code, strong) =>
    code !== undefined ? '<code>' + code + '</code>' : '<strong>' + strong + '</strong>');
}

const fence = /^\s*(`{3,}|~{3,})(.*)$/;
const heading = /^(#{1,6})\s+(.+)$/;
const divider = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const quote = /^\s*&gt;\s?/;
const listItem = /^(\s*)([-*+•]|\d+[.)])\s+(.+)$/;
const cells = line => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/)
  .map(cell => cell.trim().replace(/\\\|/g, '|'));

function row(line, tag) {
  return '<tr>' + cells(line).map(c => '<' + tag + '>' + inline(c) + '</' + tag + '>').join('') + '</tr>';
}

export function markdown(text, copyLabel = 'Copy') {
  const lines = escapeHTML(text).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  function tableStart() {
    const after = lines[i + 1];
    return lines[i].includes('|') && after?.includes('|') &&
      cells(after).every(cell => /^:?-{2,}:?$/.test(cell));
  }
  function list(first, depth = 0) {
    const tag = /\d/.test(first[2]) ? 'ol' : 'ul';
    const indent = first[1].length;
    out.push('<' + tag + '>');
    while (i < lines.length) {
      const next = lines[i].match(listItem);
      if (!next || next[1].length < indent) break;
      if (next[1].length === indent && (/\d/.test(next[2]) !== (tag === 'ol'))) break;
      out.push('<li>' + inline(next[3]));
      i++;
      while (depth < 10 && i < lines.length) {
        const child = lines[i].match(listItem);
        if (!child || child[1].length <= indent) break;
        list(child, depth + 1);
      }
      out.push('</li>');
    }
    out.push('</' + tag + '>');
  }

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const code = line.match(fence);
    if (code) {
      const start = ++i;
      while (i < lines.length && !lines[i].trimStart().startsWith(code[1])) i++;
      const label = code[2].trim() || 'code';
      out.push('<div class="code-block"><div class="code-head"><span>' + label +
        '</span><button type="button" class="copy-code">' + escapeHTML(copyLabel) + '</button></div><pre><code>' +
        lines.slice(start, i).join('\n') + '</code></pre></div>');
      i++;
      continue;
    }
    const h = line.match(heading);
    if (h) {
      const n = h[1].length;
      out.push('<h' + n + '>' + inline(h[2]) + '</h' + n + '>');
      i++;
      continue;
    }
    if (divider.test(line)) { out.push('<hr>'); i++; continue; }
    if (tableStart()) {
      out.push('<div class="table-wrap"><table><thead>' + row(line, 'th') + '</thead><tbody>');
      i += 2;
      while (i < lines.length && lines[i].includes('|') && !fence.test(lines[i])) out.push(row(lines[i++], 'td'));
      out.push('</tbody></table></div>');
      continue;
    }
    if (quote.test(line)) {
      const block = [];
      while (i < lines.length && quote.test(lines[i])) block.push(inline(lines[i++].replace(quote, '')));
      out.push('<blockquote>' + block.join('<br>') + '</blockquote>');
      continue;
    }
    const item = line.match(listItem);
    if (item) { list(item); continue; }
    const block = [inline(line)];
    i++;
    while (i < lines.length && lines[i].trim() && !tableStart() &&
           ![heading, fence, divider, listItem, quote].some(pattern => pattern.test(lines[i]))) {
      block.push(inline(lines[i++]));
    }
    out.push('<p>' + block.join('<br>') + '</p>');
  }
  return out.join('');
}

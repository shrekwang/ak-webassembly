// Parse in an inert template: even during extraction the deck must not load resources.
export function parseDeck(html, defaultStay) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const root = template.content;
  for (const node of root.querySelectorAll('script, noscript, template, iframe, frame, object, embed, link, base, meta, form, audio, video, animate, set, foreignObject')) {
    node.remove();
  }
  const styles = Array.from(root.querySelectorAll('style'), style => {
    style.remove();
    return style.outerHTML;
  }).join('');
  const slides = [...root.querySelectorAll('.slide')];
  if (!slides.length) throw new Error('No .slide elements found in this HTML file.');
  if (root.querySelector('.slide .slide')) throw new Error('Slides must not be nested.');
  const head = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
    <style>body { margin: 0; }</style>${styles}<body inert>`;
  return slides.map((slide, i) => {
    const number = i + 1;
    const override = slide.getAttribute('data-min-stay');
    const seconds = override === null ? defaultStay : Number(override);
    if (override?.trim() === '' || !Number.isFinite(seconds) || seconds < 0 || seconds > 3600) {
      throw new Error(`Slide ${number}: minimum stay must be 0 to 3600 seconds.`);
    }
    slide.removeAttribute('hidden');
    const notes = [];
    for (const node of slide.querySelectorAll('.notes')) {
      if (!slide.contains(node)) continue; // Already included in an outer note.
      node.remove();
      notes.push(extract(node));
    }
    const srcdoc = head + slide.outerHTML;
    const text = notes.join(' ').trim() || extract(slide);
    if (!text) throw new Error(`Slide ${number} needs text, image descriptions or speaker notes.`);
    return {srcdoc, seconds, messages: splitText(text)};
  });
}

function extract(node) {
  if (node.matches('img')) return node.alt.replace(/\s+/g, ' ').trim();
  for (const hidden of node.querySelectorAll('[hidden], [aria-hidden="true"]')) hidden.remove();
  for (const image of node.querySelectorAll('img')) image.replaceWith(` ${image.alt} `);
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const parts = [];
  while (walker.nextNode()) parts.push(walker.currentNode.data);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

// encodeInto reports whole UTF-16 characters that fit, never half a surrogate pair.
function splitText(text) {
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(4096);
  const messages = [];
  while (text) {
    const {read} = encoder.encodeInto(text.slice(0, buffer.length), buffer);
    const space = text.lastIndexOf(' ', read);
    const end = read < text.length && space > read / 2 ? space : read;
    messages.push(text.slice(0, end));
    text = text.slice(end).trimStart();
  }
  return messages;
}

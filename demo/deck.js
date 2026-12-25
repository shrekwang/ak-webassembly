// Parse in an inert template: even during extraction the deck must not load resources.
export function parseDeck(html, defaultStay, prompt) {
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
    const notes = Array.from(slide.querySelectorAll('.notes'), node => {
      node.remove();
      return extract(node);
    }).join(' ').trim();
    const srcdoc = head + slide.outerHTML;
    const text = notes || extract(slide);
    if (!text) throw new Error(`Slide ${number} needs text, image descriptions or speaker notes.`);
    const prefix = `${prompt}\n\nSlide ${number} of ${slides.length}:\n`;
    return {srcdoc, seconds, messages: splitText(prefix, text)};
  });
}

function extract(node) {
  for (const hidden of node.querySelectorAll('[hidden], [aria-hidden="true"]')) hidden.remove();
  for (const image of node.querySelectorAll('img')) image.replaceWith(` ${image.alt} `);
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const parts = [];
  while (walker.nextNode()) parts.push(walker.currentNode.data);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

// encodeInto reports whole UTF-16 characters that fit, never half a surrogate pair.
function splitText(prefix, text) {
  const encoder = new TextEncoder();
  const budget = 4096 - encoder.encode(prefix).length;
  if (budget < 256) throw new Error('Shorten the narration prompt to leave room for slide content.');
  const buffer = new Uint8Array(budget);
  const messages = [];
  while (text) {
    const {read} = encoder.encodeInto(text.slice(0, budget), buffer);
    const space = text.lastIndexOf(' ', read);
    const end = read < text.length && space > read / 2 ? space : read;
    messages.push(prefix + text.slice(0, end));
    text = text.slice(end).trimStart();
  }
  return messages;
}

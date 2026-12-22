// 使用惰性 template 解析。允许常用邮件排版，禁止脚本、事件属性、表单和嵌入文档。
const tags = new Set('a abbr b blockquote br center code del div em font h1 h2 h3 h4 h5 h6 hr i img li ol p pre s small span strike strong sub sup table tbody td tfoot th thead tr u ul'.split(' '));
const attrs = new Set('alt title dir align valign width height colspan rowspan cellpadding cellspacing border color bgcolor face size'.split(' '));
const cssProps = /^(?:color|background-color|font(?:-family|-size|-weight|-style)?|text-(?:align|decoration|indent)|line-height|white-space|padding(?:-\w+)?|margin(?:-\w+)?|border(?:-\w+)?|width|max-width|height)$/;

function parse(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  tpl.content.querySelectorAll('script,style,link,meta,iframe,object,embed,svg,math,form,template,title,base,noscript').forEach(n => n.remove());
  return tpl;
}

export function sanitizeHtml(html, { attachments = [], ai = false, junk = false, draft = false } = {}) {
  const tpl = parse(html);
  for (const el of tpl.content.querySelectorAll('*')) {
    const tag = el.localName;
    if (!tags.has(tag) || el.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
      el.replaceWith(...el.childNodes);
      continue;
    }
    const src = el.getAttribute('src') || '';
    const href = el.getAttribute('href') || '';
    const style = el.getAttribute('style') || '';
    const marker = draft && el.getAttribute('data-mail-tail');
    for (const a of [...el.attributes]) {
      if (ai || !attrs.has(a.name)) el.removeAttribute(a.name);
    }
    if (marker && ['signature', 'quote'].includes(marker)) el.dataset.mailTail = marker;
    if (tag === 'a' && !ai && /^(https?:\/\/|mailto:)/i.test(href)) {
      el.setAttribute('href', href);
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener noreferrer');
    }
    if (tag === 'img') {
      const att = attachments.find(a => a.content_id && 'cid:' + a.content_id === src);
      if (ai || junk) el.remove();
      else if (att) el.setAttribute('src', `/api/attachments/${att.id}/inline`);
      else if (/^(?:https?:\/\/|\/api\/attachments\/\d+\/inline$|data:image\/(?:png|gif|jpe?g|webp);base64,)/i.test(src)) el.setAttribute('src', src);
      else el.remove();
    }
    if (style && !ai) {
      for (const part of style.split(';')) {
        const [key, val] = part.split(':').map(s => s.trim());
        if (cssProps.test(key) && val && /^[\w\s.,%#'"()-]+$/.test(val) && !/url|expression|var\(/i.test(val)) {
          el.style.setProperty(key, val);
        }
      }
    }
  }
  return tpl.innerHTML;
}

export function htmlText(html) {
  const tpl = parse(html);
  for (const node of tpl.content.querySelectorAll('p,div,br,li,tr,blockquote,h1,h2,h3,pre')) node.after('\n');
  return tpl.content.textContent.trim();
}

export function messageText(msg) {
  return msg.body_text?.trim() || htmlText(msg.body_html || '');
}

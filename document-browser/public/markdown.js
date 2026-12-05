// A small, safe Markdown renderer.
//
// Markdown files in the archive are untrusted input. Nothing here assigns
// innerHTML: text is escaped by construction (textContent), and only the block
// and inline shapes below are recognised. Links are limited to http(s) and
// same-site relative targets; anything else is rendered as plain text.

function safeHref(href) {
  const value = String(href || "").trim();
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith("/") || value.startsWith("#")) return value;
  return null;
}

function appendInline(parent, text) {
  // Tokenise `code`, **strong**, *em* and [label](href) in that order.
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[[^\]]+\]\([^)\s]+\))/g;
  let lastIndex = 0;
  let match;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    const token = match[0];

    if (token.startsWith("`")) {
      const code = document.createElement("code");
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else if (token.startsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = token.slice(2, -2);
      parent.append(strong);
    } else if (token.startsWith("*")) {
      const em = document.createElement("em");
      em.textContent = token.slice(1, -1);
      parent.append(em);
    } else {
      const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      if (linkMatch) {
        const href = safeHref(linkMatch[2]);
        if (href) {
          const link = document.createElement("a");
          link.href = href;
          link.textContent = linkMatch[1];
          if (/^https?:\/\//i.test(href)) {
            link.target = "_blank";
            link.rel = "noopener noreferrer";
          }
          parent.append(link);
        } else {
          parent.append(document.createTextNode(linkMatch[1]));
        }
      } else {
        parent.append(document.createTextNode(token));
      }
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) parent.append(document.createTextNode(text.slice(lastIndex)));
}

export function renderMarkdown(source, container) {
  container.replaceChildren();
  const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n");

  let list = null;
  let paragraph = null;
  let inCode = false;
  let codeBlock = null;

  const flushParagraph = () => {
    paragraph = null;
  };
  const flushList = () => {
    list = null;
  };

  for (const line of lines) {
    if (/^```/.test(line)) {
      if (inCode) {
        container.append(codeBlock);
        codeBlock = null;
        inCode = false;
      } else {
        flushParagraph();
        flushList();
        codeBlock = document.createElement("pre");
        codeBlock.className = "md-code";
        const code = document.createElement("code");
        codeBlock.append(code);
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeBlock.firstChild.textContent += `${line}\n`;
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = Math.min(4, heading[1].length);
      const element = document.createElement(`h${level + 1}`);
      appendInline(element, heading[2]);
      container.append(element);
      continue;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      flushParagraph();
      flushList();
      container.append(document.createElement("hr"));
      continue;
    }

    if (/^>\s?/.test(line)) {
      flushParagraph();
      flushList();
      const quote = document.createElement("blockquote");
      appendInline(quote, line.replace(/^>\s?/, ""));
      container.append(quote);
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*(\d+)\.\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      flushParagraph();
      const kind = ordered ? "ol" : "ul";
      if (!list || list.tagName.toLowerCase() !== kind) {
        list = document.createElement(kind);
        container.append(list);
      }
      const item = document.createElement("li");
      appendInline(item, ordered ? ordered[2] : bullet[1]);
      list.append(item);
      continue;
    }

    flushList();
    if (!paragraph) {
      paragraph = document.createElement("p");
      container.append(paragraph);
    } else {
      paragraph.append(document.createTextNode(" "));
    }
    appendInline(paragraph, line);
  }

  if (inCode && codeBlock) container.append(codeBlock);
  if (!container.childElementCount) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "This Markdown file is empty.";
    container.append(empty);
  }
}

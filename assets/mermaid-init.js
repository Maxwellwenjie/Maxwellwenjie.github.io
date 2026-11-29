/* ===========================================================
   mermaid-init.js — renders ```mermaid code blocks as diagrams.

   marked has no diagram support: a ```mermaid fence comes out as
   <pre><code class="language-mermaid">. This script swaps each such
   block for a <div class="mermaid"> and lets mermaid.js draw it.

   Two deliberate choices:

   1. mermaid.js is fetched lazily, and only when the page actually
      contains a mermaid block. Articles without diagrams pay nothing.
   2. post.js renders asynchronously (it fetches the .md first), so
      this script polls for the blocks instead of running once on
      DOMContentLoaded.

   If the CDN is unreachable the block degrades to a short notice
   rather than a wall of diagram source.
   =========================================================== */

(function () {
  'use strict';

  var CDN = 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js';
  var SELECTOR = 'pre > code.language-mermaid, pre > code.lang-mermaid';
  var POLL_MS = 100;
  var POLL_MAX = 120;          /* ~12 s, generous for a slow .md fetch */

  var loaded = false;
  var tries = 0;

  function findBlocks() {
    return Array.prototype.slice.call(document.querySelectorAll(SELECTOR));
  }

  /* Replace <pre><code class="language-mermaid"> with a plain div.
     Keeping the source as textContent means mermaid gets it verbatim,
     with no HTML entities or <br> mangling in between. */
  function upgrade(blocks) {
    blocks.forEach(function (code) {
      var pre = code.parentElement;
      if (!pre || !pre.parentElement) return;

      var div = document.createElement('div');
      div.className = 'mermaid';
      div.textContent = code.textContent;
      pre.parentElement.replaceChild(div, pre);
    });
  }

  function fail() {
    Array.prototype.forEach.call(document.querySelectorAll('.mermaid'), function (el) {
      el.classList.add('mermaid-failed');
      el.textContent = '图表渲染失败：无法加载 mermaid（CDN 不可达）';
    });
  }

  function render() {
    if (loaded) return;
    loaded = true;

    /* On a phone the column is ~350px wide. Scaling a 989px sequence
       diagram into it puts the labels at ~5px, so there we ask mermaid
       for natural pixel sizes and let the container scroll instead.
       Above 900px the diagram is allowed to scale down to fit. */
    var useMaxWidth = !window.matchMedia('(max-width: 900px)').matches;

    var script = document.createElement('script');
    script.src = CDN;
    script.onload = function () {
      if (typeof window.mermaid === 'undefined') return fail();

      window.mermaid.initialize({
        startOnLoad: false,
        theme: 'neutral',              /* matches the site's light palette */
        securityLevel: 'loose',
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        flowchart: { useMaxWidth: useMaxWidth, htmlLabels: true, wrappingWidth: 460 },
        sequence: { useMaxWidth: useMaxWidth },
        timeline: { useMaxWidth: useMaxWidth }
      });

      window.mermaid
        .run({ nodes: Array.prototype.slice.call(document.querySelectorAll('.mermaid')) })
        .then(function () {
          if (useMaxWidth) return;
          /* mermaid always writes width="100%" on the <svg>, which would
             squeeze the diagram into the phone column no matter what the
             config says. Pin it to its own viewBox width so the box
             scrolls at full size instead. */
          Array.prototype.forEach.call(document.querySelectorAll('.mermaid svg'), function (svg) {
            var vb = svg.viewBox && svg.viewBox.baseVal;
            if (!vb || !vb.width) return;
            svg.style.width = vb.width + 'px';
            svg.style.maxWidth = 'none';
          });
        })
        .catch(function (err) {
          console.warn('[mermaid] render failed', err);
        });
    };
    script.onerror = fail;
    document.head.appendChild(script);
  }

  var timer = setInterval(function () {
    var blocks = findBlocks();
    if (blocks.length) {
      clearInterval(timer);
      upgrade(blocks);
      render();
    } else if (++tries > POLL_MAX) {
      clearInterval(timer);
    }
  }, POLL_MS);
})();

// A local Easter egg, independent of accounts and of the old playback flag.
const key = 'adao.invitation.discovered';
const stores = ['localStorage', 'sessionStorage'];

function discovered() {
  return stores.some(name => {
    try { return window[name].getItem(key) === '1'; }
    catch { return false; }
  });
}

function remember() {
  for (const name of stores) {
    try {
      window[name].setItem(key, '1');
      return;
    } catch { /* If both stores fail, replay still works in this document. */ }
  }
}

export function setupDiscovery(onAnswer) {
  if (discovered()) return;
  const dot = document.getElementById('invitation-dot');
  const line = dot.closest('p');
  const blank = document.getElementById('invitation-blank');
  const answer = document.getElementById('invitation-answer');
  const events = new AbortController();
  const { signal } = events;
  const desktop = matchMedia('(pointer: fine)');
  const touch = matchMedia('(any-pointer: coarse)');
  let pressed, inkFractionX = 1, inkFractionY = 1;

  function focus() {
    answer.hidden = answer.disabled = false;
    answer.focus({ preventScroll: true });
  }
  function wait() {
    if (!blank.hidden) return;
    pressed = undefined;
    dot.hidden = true;
    blank.hidden = false;
    window.scrollTo(0, 0);
    // A phone that missed the punctuation never gets an editable control.
    if (desktop.matches) {
      if (document.activeElement !== answer) focus();
      // Clicking empty space can blur the editor. Only a physical key can
      // restore it here. Let the browser insert that first character.
      document.body.addEventListener('keydown', event => {
        if (event.target === document.body && event.key.length === 1 &&
            !event.ctrlKey && !event.metaKey && !event.altKey) focus();
      }, { signal });
    }
  }
  function placeDot() {
    // Measure the ink, not the line height or the full advance of the glyph.
    // This absolutely positioned child inherits the closing line's own zoom.
    const style = getComputedStyle(line);
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(' ');
    const ink = ctx.measureText('.');
    const inkWidth = ink.actualBoundingBoxLeft + ink.actualBoundingBoxRight;
    const inkHeight = ink.actualBoundingBoxAscent + ink.actualBoundingBoxDescent;
    // Center a finger-sized circle on the ink before the line scales down.
    const width = touch.matches ? 24 : inkWidth;
    const height = touch.matches ? 24 : inkHeight;
    inkFractionX = inkWidth / width;
    inkFractionY = inkHeight / height;
    dot.style.left = -ink.actualBoundingBoxLeft + (inkWidth - width) / 2 + 'px';
    dot.style.top = ink.fontBoundingBoxAscent - ink.actualBoundingBoxAscent + (inkHeight - height) / 2 + 'px';
    dot.style.width = width + 'px';
    dot.style.height = height + 'px';
  }
  function showDot(visible) {
    if (!visible) {
      pressed = undefined;
      if (!dot.hidden) dot.hidden = true;
    } else if (dot.hidden && blank.hidden) {
      placeDot();
      dot.hidden = false;
    }
  }
  window.addEventListener('resize', () => { if (!dot.hidden) placeDot(); }, { signal });

  // Only inspect the native control on confirmation. No form submission,
  // name, analytics or persisted input. A textarea also
  // retains pasted line breaks, which must not silently become a match.
  function confirm(event) {
    event.preventDefault();
    const correct = answer.value === 'LONGAFTERUS' || answer.value === '5664023837087';
    answer.value = '';
    if (!correct) {
      if (blank.hidden) onAnswer(false);
      return;
    }
    events.abort();
    answer.blur();
    answer.disabled = answer.hidden = blank.hidden = dot.hidden = true;
    remember();
    onAnswer(true);
  }
  answer.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) confirm(event);
  }, { signal });
  answer.addEventListener('beforeinput', event => {
    if (!event.isComposing && (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph')) {
      confirm(event);
    }
  }, { signal });
  window.addEventListener('pagehide', () => {
    answer.value = '';
  }, { signal });

  // Mobile browsers can redirect a nearby tap to a small button. Check the
  // pointer itself against the moving ellipse before accepting activation.
  function inside(event) {
    const { x, y, width, height } = dot.getBoundingClientRect();
    // A mouse or pen still has to hit the ink on a touch-capable computer.
    const precise = event.pointerType !== 'touch';
    const dx = (event.clientX - x - width / 2) * 2;
    const dy = (event.clientY - y - height / 2) * 2;
    return width > 0 && height > 0 && Math.hypot(
      dx / (precise ? width * inkFractionX : width),
      dy / (precise ? height * inkFractionY : height)
    ) <= 1;
  }
  dot.addEventListener('pointerdown', event => {
    pressed = event.isPrimary && event.button === 0 && inside(event)
      ? { id: event.pointerId, start: event.timeStamp } : undefined;
  }, { signal });
  dot.addEventListener('pointercancel', () => { pressed = undefined; }, { signal });
  dot.addEventListener('pointerup', event => {
    if (pressed?.id === event.pointerId && event.timeStamp - pressed.start < 250 && inside(event)) focus();
    pressed = undefined;
  }, { signal });
  dot.addEventListener('contextmenu', event => event.preventDefault(), { signal });
  dot.addEventListener('mousedown', event => event.preventDefault(), { signal });
  dot.addEventListener('click', event => {
    // Keyboard and assistive activation only. A synthetic touch click must
    // never turn a missed or held press into a second attempt.
    if (event.detail === 0 && !event.pointerType && !event.sourceCapabilities?.firesTouchEvents && !dot.hidden) focus();
  }, { signal });
  return { showDot, wait };
}

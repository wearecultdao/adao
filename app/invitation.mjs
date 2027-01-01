import { setupDiscovery } from './discovery.mjs';

export function setupInvitation({ enter }) {
  const audio = document.querySelector('audio');
  const invitation = document.querySelector('main');
  const controls = document.querySelector('footer');
  const sound = document.querySelector('#sound');
  const label = sound.querySelector('span');
  const pause = document.querySelector('#pause');
  const next = document.querySelector('#invitation-next');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const lines = [...document.querySelectorAll('main > *')];
  const closingStart = lines.slice(0, -1).reduce((ms, line) => ms + Math.round(line.dataset.duration * 1000), 0);
  const closingFade = closingStart + lines.at(-1).dataset.duration * 1000 * .94;
  const effects = [];
  const ease = 'ease-in-out';

  // Each passage gets the screen to itself. The final line holds, then recedes into white.
  function cue(element, frames, delay, duration) {
    const effect = element.animate(frames, { delay, duration, fill: 'both' });
    effect.pause();
    effect.currentTime = 0;
    effects.push(effect);
  }
  function buildAnimation() {
    let start = 0;
    for (const line of lines) {
      const duration = Math.round(Number(line.dataset.duration) * 1000);
      if (line === lines.at(-1)) {
        cue(line, [
          { opacity: 0, easing: ease },
          { opacity: 1, offset: .13 },
          { opacity: 1, offset: .255, easing: 'cubic-bezier(.38,.18,.65,.96)' },
          { opacity: 0, offset: .94 },
          { opacity: 0 }
        ], start, duration);
        cue(line, [
          { transform: 'scale(1)' },
          { transform: 'scale(1)', offset: .255, easing: 'cubic-bezier(.44,.12,.58,.88)' },
          { transform: 'scale(.035)' }
        ], start, duration);
      } else {
        cue(line, [
          { opacity: 0, transform: 'translateY(.2em)', easing: ease },
          { opacity: 1, transform: 'none', offset: .16 },
          { opacity: 1, transform: 'none', offset: .84, easing: ease },
          { opacity: 0, transform: 'translateY(-.13em)' }
        ], start, duration);
      }
      start += duration;
    }
    cue(controls, [{ opacity: 1, easing: ease }, { opacity: 0 }], start - 3050, 800);
  }

  let narrated = false, paused = false, finished = true;
  let elapsed = 0, origin = performance.now(), frame;
  let animated, playback = 0;
  let discovery = setupDiscovery(correct => {
    // A response can arrive while the closing line is still fading.
    if (!finished) stop();
    if (!correct) return discovery.wait();
    discovery = undefined;
    enter('first');
  });

  function stop() {
    cancelAnimationFrame(frame);
    finished = true;
    audio.pause();
    controls.hidden = true;
    invitation.hidden = true;
    document.body.classList.remove('playing');
  }
  function finish() {
    if (finished) return;
    stop();
    if (discovery) discovery.wait();
    else enter('replay');
  }

  function tick() {
    if (finished || paused || document.hidden) return;
    // Use the recording as the clock, including when audio is buffering.
    elapsed = narrated ? audio.currentTime * 1000 : performance.now() - origin;
    for (const effect of effects) effect.currentTime = elapsed;
    pause.disabled = elapsed >= closingStart;
    controls.hidden = elapsed >= 41650;
    // The white tail of the film is interactive while the recording ends.
    if (elapsed >= closingFade) discovery?.wait();
    else discovery?.showDot(elapsed > closingStart && Number(getComputedStyle(lines.at(-1)).opacity) >= 1 / 255);
    if (!narrated && elapsed >= 46100) return finish();
    frame = requestAnimationFrame(tick);
  }

  function silentFallback() {
    sound.hidden = true;
    if (!narrated) return;
    narrated = false;
    pause.hidden = !animated;
    sync();
  }

  function sync() {
    cancelAnimationFrame(frame);
    if (finished) return;
    pause.textContent = paused ? 'Resume' : 'Pause';
    if (paused || document.hidden) {
      audio.pause();
      return;
    }
    origin = performance.now() - elapsed;
    if (narrated) {
      const current = playback;
      audio.play().catch(error => {
        if (!finished && current === playback && error.name !== 'AbortError') silentFallback();
      });
    }
    if (animated) tick();
  }

  sound.onclick = () => {
    if (narrated) {
      audio.muted = !audio.muted;
    } else {
      narrated = true;
      elapsed = 0;
      paused = false;
      pause.hidden = false;
      audio.currentTime = 0;
      sync();
    }
    label.textContent = audio.muted ? 'Unmute' : 'Mute';
  };
  pause.onclick = () => { paused = !paused; sync(); };
  next.onclick = () => { if (!next.hidden) finish(); };
  audio.onended = () => { if (narrated && audio.ended) finish(); };
  audio.onerror = silentFallback;
  document.addEventListener('visibilitychange', sync);
  document.addEventListener('keydown', event => {
    if (finished || event.repeat) return;
    if (event.key === 'Escape' && !next.hidden) {
      event.preventDefault();
      return finish();
    }
    if (event.code === 'Space' && !controls.hidden && !pause.hidden && !pause.disabled &&
        (event.target === document.body || event.target === invitation)) {
      event.preventDefault();
      pause.click();
    }
  });
  function play() {
    ++playback;
    animated = !motion.matches && !!Element.prototype.animate;
    document.body.classList.toggle('playing', animated);
    if (animated && !effects.length) buildAnimation();
    if (!animated) {
      for (const effect of effects) effect.cancel();
      effects.length = 0;
    }
    // Only a static transcript needs a way to finish reading. A voluntary
    // replay can always be left to return to the existing app state.
    next.hidden = animated && !!discovery;
    next.textContent = discovery ? 'Continue' : (animated ? 'Skip' : 'Back');
    elapsed = 0;
    narrated = paused = finished = false;
    if (!audio.hasAttribute('src')) audio.src = audio.dataset.src;
    audio.muted = false;
    audio.currentTime = 0;
    sound.hidden = !!audio.error;
    label.textContent = 'Play with sound';
    for (const effect of effects) effect.currentTime = 0;
    invitation.classList.add('ready');
    invitation.hidden = controls.hidden = false;
    pause.disabled = false;
    pause.hidden = !animated && !narrated;
    window.scrollTo(0, 0);
    if (!animated) discovery?.showDot(true);
    sync();
  }

  if (!discovery) {
    invitation.hidden = true;
    enter('return');
  } else play();
  return () => {
    if (discovery || !finished) return;
    play();
    invitation.focus({ preventScroll: true });
  };
}

import assert from 'node:assert/strict';

function createElement(tag, { classes = [], attrs = {}, parent = null, rect = null } = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    classList: {
      _set: new Set(classes),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); }
    },
    style: {},
    attrs,
    parent,
    children: [],
    scrollLeft: 0,
    clientWidth: 300,
    scrollWidth: 900,
    clientHeight: 200,
    scrollHeight: 200,
    _rect: rect || { left: 0, top: 0, width: 300, height: 200 },
    getBoundingClientRect() { return this._rect; },
    contains(node) {
      if (node === this) return true;
      return this.children.some((child) => child.contains(node));
    },
    matches(selector) {
      return selector.split(',').some((part) => matchSimple(this, part.trim()));
    },
    closest(selector) {
      for (const raw of selector.split(',')) {
        const chain = raw.trim().split(/\s+/);
        const last = chain[chain.length - 1];
        let node = this;
        while (node) {
          if (matchSimple(node, last)) {
            let idx = chain.length - 2;
            let anc = node.parent;
            while (idx >= 0 && anc) {
              if (matchSimple(anc, chain[idx])) idx -= 1;
              anc = anc.parent;
            }
            if (idx < 0) return node;
          }
          node = node.parent;
        }
      }
      return null;
    }
  };
  if (parent) parent.children.push(el);
  return el;
}

function matchSimple(el, selector) {
  if (!el) return false;
  const attr = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
  if (attr) {
    const [, name, val] = attr;
    if (val === undefined) return Object.prototype.hasOwnProperty.call(el.attrs, name);
    return el.attrs[name] === val;
  }
  if (selector.startsWith('.')) return el.classList.contains(selector.slice(1));
  return el.tagName === selector.toUpperCase();
}

function createEnv({ firstSlide = false, lastSlide = false, firstPost = false } = {}) {
  const listeners = { doc: {}, win: {} };
  const add = (map) => (type, fn, opts) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const key = `${type}:${capture ? 'c' : 'b'}`;
    (map[key] ||= []).push(fn);
  };
  const remove = (map) => (type, fn, opts) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const key = `${type}:${capture ? 'c' : 'b'}`;
    if (!map[key]) return;
    map[key] = map[key].filter((f) => f !== fn);
  };
  const doc = {
    documentElement: { style: { props: {}, setProperty(k, v) { this.props[k] = v; } } },
    addEventListener: add(listeners.doc),
    removeEventListener: remove(listeners.doc)
  };
  const win = {
    getSelection: () => '',
    addEventListener: add(listeners.win),
    removeEventListener: remove(listeners.win)
  };
  globalThis.document = doc;
  globalThis.window = win;

  const stage = createElement('article', { classes: ['post-card'], rect: { left: 0, top: 60, width: 360, height: 600 } });
  const track = createElement('div', { classes: ['slides-track'], parent: stage, rect: { left: 0, top: 140, width: 360, height: 480 } });
  const heroTitleBtn = createElement('button', { classes: ['hero-headline-btn'], attrs: { 'data-action': 'open-reader' }, parent: track });
  const prose = createElement('p', { classes: ['slide-paragraph'], parent: track });
  const header = createElement('div', { classes: ['card-header'], parent: stage });
  const blogBtn = createElement('button', { classes: ['card-blog-identity'], attrs: { 'data-action': 'open-creator-profile' }, parent: header });
  const folio = createElement('span', { classes: ['card-folio-counter'], parent: header });
  const slideBar = createElement('button', { classes: ['slide-bar'], attrs: { 'data-action': 'go-to-slide' }, parent: stage });
  const rail = createElement('div', { classes: ['slide-rail'], attrs: { 'data-no-drag': 'true' }, parent: stage });
  track.clientWidth = 360;
  track.scrollWidth = 360 * 4;

  let atFirstSlide = firstSlide;
  let atLastSlide = lastSlide;
  let atFirstPost = firstPost;
  const calls = {
    nextPost: 0, prevPost: 0, nextSlide: 0, prevSlide: 0, snap: [], pastEnd: 0, beforeStart: 0,
    doubleTap: 0, openReader: 0, closeModal: 0, save: 0, like: 0, mute: 0, tune: 0, theme: 0
  };

  const detach = globalThis.__attachGestures({
    getStageEl: () => stage,
    getSlideBodyEl: () => track,
    getSlidesTrackEl: () => track,
    isStreamActive: () => true,
    isModalOpen: () => false,
    isAtFirstPost: () => atFirstPost,
    isAtFirstSlide: () => atFirstSlide,
    isAtLastSlide: () => atLastSlide,
    onNextPost: () => { calls.nextPost += 1; },
    onPrevPost: () => { calls.prevPost += 1; },
    onNextSlide: () => { calls.nextSlide += 1; atFirstSlide = false; },
    onPrevSlide: () => { calls.prevSlide += 1; atLastSlide = false; },
    onSnapToSlide: (i) => { calls.snap.push(i); },
    onSwipePastEnd: () => { calls.pastEnd += 1; },
    onSwipeRightAtStart: () => { calls.beforeStart += 1; },
    onDoubleTapLike: () => { calls.doubleTap += 1; },
    onOpenReader: () => { calls.openReader += 1; },
    onCloseModal: () => { calls.closeModal += 1; },
    onToggleSave: () => { calls.save += 1; },
    onToggleLike: () => { calls.like += 1; },
    onMuteBlog: () => { calls.mute += 1; },
    onToggleTune: () => { calls.tune += 1; },
    onToggleTheme: () => { calls.theme += 1; }
  });

  function dispatch(type, event) {
    const capture = Boolean(event.capture);
    const key = `${type}:${capture ? 'c' : 'b'}`;
    for (const fn of [...(listeners.doc[key] || [])]) fn(event);
  }
  function pointer(type, { target, x, y, pointerType = 'mouse', id = 1, button = 0 }) {
    const ev = {
      type, target, pointerId: id, pointerType, button, clientX: x, clientY: y, cancelable: true,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; }
    };
    dispatch(`pointer${type}`, ev);
    return ev;
  }
  function click(target) {
    const ev = {
      target, capture: true, cancelable: true, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; }
    };
    dispatch('click', ev);
    return ev;
  }
  function wheel({ x = 200, y = 300, dx = 0, dy = 0, mode = 0, target = stage } = {}) {
    const ev = {
      target, deltaX: dx, deltaY: dy, deltaMode: mode, cancelable: true, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }
    };
    dispatch('wheel', ev);
    return ev;
  }
  function key(k, target = stage) {
    const ev = {
      key: k, target, ctrlKey: false, metaKey: false, altKey: false, repeat: false,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }
    };
    dispatch('keydown', ev);
    return ev;
  }
  function touch(type, { touches = [], changedTouches = [], target = stage } = {}) {
    const ev = { target, touches, changedTouches, cancelable: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    dispatch(`touch${type}`, ev);
    return ev;
  }
  return {
    stage, track, heroTitleBtn, prose, header, blogBtn, folio, slideBar, rail,
    calls, pointer, click, wheel, key, touch, dispatch, detach,
    setFirstSlide: (v) => { atFirstSlide = v; },
    setLastSlide: (v) => { atLastSlide = v; },
    setFirstPost: (v) => { atFirstPost = v; }
  };
}

const { attachGestures } = await import('../web/src/ui/gestures.js');
globalThis.__attachGestures = attachGestures;

// 1. Mouse drag starting on the hero headline button advances a slide, suppresses trailing click.
{
  const env = createEnv();
  env.pointer('down', { target: env.heroTitleBtn, x: 220, y: 200 });
  const downClick = env.click(env.heroTitleBtn);
  assert.equal(downClick.defaultPrevented, false, 'pointerdown must not suppress taps');
  env.pointer('move', { target: env.heroTitleBtn, x: 150, y: 200 });
  env.pointer('move', { target: env.heroTitleBtn, x: 150, y: 200 });
  assert.ok(env.track.scrollLeft > 0, 'direct drag follows the pointer');
  env.pointer('up', { target: env.heroTitleBtn, x: 150, y: 200, pointerType: 'mouse' });
  assert.deepEqual(env.calls.snap, [1], 'mouse drag on headline advances slide');
  const suppressed = env.click(env.heroTitleBtn);
  assert.equal(suppressed.defaultPrevented, true, 'trailing click after claimed drag is suppressed');
  assert.equal(suppressed.stopped, true);
  const later = env.click(env.heroTitleBtn);
  assert.equal(later.defaultPrevented, false, 'next real click is not suppressed');
  env.detach();
}

// 2. Sub-threshold movement still activates buttons normally.
{
  const env = createEnv();
  env.pointer('down', { target: env.heroTitleBtn, x: 220, y: 200 });
  env.pointer('move', { target: env.heroTitleBtn, x: 214, y: 204 });
  env.pointer('up', { target: env.heroTitleBtn, x: 214, y: 204 });
  assert.deepEqual(env.calls.snap, [], '6px movement is still a tap');
  assert.equal(env.track.scrollLeft, 0);
  const click = env.click(env.heroTitleBtn);
  assert.equal(click.defaultPrevented, false, 'tap click reaches the button');
  env.detach();
}

// 2b. Just-over-threshold movement is a claimed swipe (>10px) and suppresses the click.
{
  const env = createEnv();
  env.pointer('down', { target: env.blogBtn, x: 200, y: 100 });
  env.pointer('move', { target: env.blogBtn, x: 186, y: 100 });
  env.pointer('up', { target: env.blogBtn, x: 186, y: 100 });
  assert.deepEqual(env.calls.snap, [1], '12px horizontal drag advances one slide');
  assert.equal(env.click(env.blogBtn).defaultPrevented, true);
  env.detach();
}
{
  const env = createEnv();
  env.pointer('down', { target: env.heroTitleBtn, x: 200, y: 200 });
  env.pointer('move', { target: env.heroTitleBtn, x: 200, y: 187 });
  env.pointer('up', { target: env.heroTitleBtn, x: 200, y: 187 });
  assert.equal(env.calls.nextPost, 1, '13px vertical drag advances post');
  assert.equal(env.click(env.heroTitleBtn).defaultPrevented, true);
  env.detach();
}

// 3. Mouse click without movement on title does not trigger center-tap reader opening.
{
  const env = createEnv();
  env.pointer('down', { target: env.heroTitleBtn, x: 180, y: 200 });
  env.pointer('up', { target: env.heroTitleBtn, x: 180, y: 200 });
  await new Promise((r) => setTimeout(r, 340));
  assert.equal(env.calls.openReader, 0, 'button tap is left to the button, not the tap recognizer');
  env.detach();
}

// 4. Header/folio touch drags outside the track scroll-follow and advance slides.
{
  const env = createEnv();
  env.pointer('down', { target: env.header, x: 250, y: 100, pointerType: 'touch' });
  env.pointer('move', { target: env.header, x: 140, y: 102, pointerType: 'touch' });
  env.pointer('move', { target: env.header, x: 140, y: 102, pointerType: 'touch' });
  assert.ok(env.track.scrollLeft > 0, 'touch drag outside track uses direct scroll follow');
  env.pointer('up', { target: env.header, x: 140, y: 102, pointerType: 'touch' });
  assert.deepEqual(env.calls.snap, [1], 'header drag advances slide');
  env.detach();
}

// 5. Drag starting on the clickable blog identity advances slides instead of opening profile.
{
  const env = createEnv();
  env.pointer('down', { target: env.blogBtn, x: 240, y: 100 });
  env.pointer('move', { target: env.blogBtn, x: 130, y: 100 });
  env.pointer('up', { target: env.blogBtn, x: 130, y: 100 });
  assert.deepEqual(env.calls.snap, [1]);
  assert.equal(env.click(env.blogBtn).defaultPrevented, true);
  env.detach();
}

// 6. Vertical drags on the title/header advance posts.
{
  const env = createEnv({ firstPost: false });
  env.pointer('down', { target: env.blogBtn, x: 200, y: 200 });
  env.pointer('move', { target: env.blogBtn, x: 202, y: 120 });
  env.pointer('up', { target: env.blogBtn, x: 202, y: 120 });
  assert.equal(env.calls.nextPost, 1, 'vertical drag up goes to next post');
  assert.equal(env.click(env.blogBtn).defaultPrevented, true);
  env.detach();
}

// 7. Touch drag inside track from title delegates to native pan with fallback advance.
{
  const env = createEnv();
  env.pointer('down', { target: env.heroTitleBtn, x: 250, y: 300, pointerType: 'touch' });
  env.pointer('move', { target: env.heroTitleBtn, x: 120, y: 302, pointerType: 'touch' });
  assert.equal(env.track.scrollLeft, 0, 'touch inside track leaves scrolling to native pan');
  env.pointer('up', { target: env.heroTitleBtn, x: 120, y: 302, pointerType: 'touch' });
  assert.equal(env.calls.nextSlide, 1, 'fallback advances slide when native scroll did not move');
  assert.equal(env.click(env.heroTitleBtn).defaultPrevented, true);
  env.detach();
}

// 8. Touch drag on the progress slide button still swipes (not a dead control zone).
{
  const env = createEnv();
  env.pointer('down', { target: env.slideBar, x: 250, y: 640, pointerType: 'touch' });
  env.pointer('move', { target: env.slideBar, x: 120, y: 640, pointerType: 'touch' });
  env.pointer('move', { target: env.slideBar, x: 120, y: 640, pointerType: 'touch' });
  assert.ok(env.track.scrollLeft > 0, 'progress button drag follows the pointer');
  env.pointer('up', { target: env.slideBar, x: 120, y: 640, pointerType: 'touch' });
  assert.deepEqual(env.calls.snap, [1]);
  env.detach();
}

// 9. Mouse drag over prose keeps native text selection (no swipe).
{
  const env = createEnv();
  const ev = env.pointer('down', { target: env.prose, x: 250, y: 300 });
  env.pointer('move', { target: env.prose, x: 120, y: 300 });
  env.pointer('up', { target: env.prose, x: 120, y: 300 });
  assert.equal(ev.defaultPrevented, false);
  assert.equal(env.track.scrollLeft, 0);
  assert.deepEqual(env.calls.snap, []);
  assert.equal(env.calls.nextSlide, 0);
  env.detach();
}

// 10. Rail/data-no-drag and interactive pointerdown guard remains.
{
  const env = createEnv();
  env.pointer('down', { target: env.rail, x: 250, y: 640 });
  env.pointer('move', { target: env.rail, x: 120, y: 640 });
  env.pointer('up', { target: env.rail, x: 120, y: 640 });
  assert.deepEqual(env.calls.snap, []);
  assert.equal(env.track.scrollLeft, 0);
  env.detach();
}

// 11. Small trackpad wheel deltas accumulate instead of being dropped.
{
  const env = createEnv({ firstSlide: false });
  env.wheel({ dx: -8, dy: 0 });
  assert.equal(env.calls.prevSlide, 0, 'single 8px tick is below threshold');
  env.wheel({ dx: -8, dy: 0 });
  assert.equal(env.calls.prevSlide, 0, '16px accumulated is still below threshold');
  env.wheel({ dx: -8, dy: 0 });
  assert.equal(env.calls.prevSlide, 1, '24px accumulated horizontal delta flips slide');
  env.wheel({ dx: -8, dy: 0 });
  assert.equal(env.calls.prevSlide, 1, 'wheel lock prevents double flip');
  env.detach();
}

// 12. Small vertical wheel/trackpad deltas accumulate and trigger next slide/post.
{
  const env = createEnv({ firstSlide: false, lastSlide: false });
  env.wheel({ dx: 0, dy: 9 });
  env.wheel({ dx: 0, dy: 9 });
  assert.equal(env.calls.nextSlide, 0);
  env.wheel({ dx: 0, dy: 9 });
  assert.equal(env.calls.nextSlide, 1, 'vertical accumulation triggers next slide');
  env.detach();
}

// 13. Keyboard gestures remain intact and let buttons keep Enter/Space.
{
  const env = createEnv();
  env.key('ArrowRight');
  assert.equal(env.calls.nextSlide, 1);
  env.key('ArrowLeft');
  assert.equal(env.calls.prevSlide, 1);
  const enter = env.key('Enter', env.heroTitleBtn);
  assert.equal(enter.defaultPrevented, false, 'button Enter activation is not hijacked');
  assert.equal(env.calls.openReader, 0);
  const enterStage = env.key('Enter');
  assert.equal(enterStage.defaultPrevented, true);
  assert.equal(env.calls.openReader, 1);
  env.detach();
}

// 14. Touch boundary swipe from interactive start triggers before-start/past-end action.
{
  const env = createEnv({ firstSlide: true });
  env.touch('start', { touches: [{ clientX: 120, clientY: 300 }], target: env.blogBtn });
  env.touch('end', { changedTouches: [{ clientX: 240, clientY: 302 }], target: env.blogBtn });
  assert.equal(env.calls.beforeStart, 1, 'boundary action fires even when touch starts on header button');
  env.detach();
}


// 7b. Touch horizontal swipe inside the track survives pointercancel and finalizes via touchend.
{
  const env = createEnv();
  env.touch('start', { touches: [{ clientX: 250, clientY: 300 }], target: env.heroTitleBtn });
  env.pointer('down', { target: env.heroTitleBtn, x: 250, y: 300, pointerType: 'touch' });
  env.pointer('move', { target: env.heroTitleBtn, x: 120, y: 302, pointerType: 'touch' });
  env.pointer('cancel', { target: env.heroTitleBtn, x: 120, y: 302, pointerType: 'touch' });
  assert.equal(env.track.style.scrollSnapType, '', 'pointercancel resets track snap styles');
  env.touch('end', { changedTouches: [{ clientX: 120, clientY: 302 }], target: env.heroTitleBtn });
  assert.equal(env.calls.nextSlide, 1, 'touchend finalizes the cancelled horizontal swipe');
  assert.equal(env.click(env.heroTitleBtn).defaultPrevented, true, 'cancelled swipe suppresses trailing click');
  env.detach();
}

// 7c. Native horizontal pan that did move the track does not double-advance on touchend.
{
  const env = createEnv();
  env.touch('start', { touches: [{ clientX: 250, clientY: 300 }], target: env.prose });
  env.pointer('down', { target: env.prose, x: 250, y: 300, pointerType: 'touch' });
  env.pointer('move', { target: env.prose, x: 120, y: 302, pointerType: 'touch' });
  env.track.scrollLeft = 130;
  env.pointer('cancel', { target: env.prose, x: 120, y: 302, pointerType: 'touch' });
  env.touch('end', { changedTouches: [{ clientX: 120, clientY: 302 }], target: env.prose });
  assert.equal(env.calls.nextSlide, 0, 'native pan owns the swipe when scrollLeft moved');
  env.detach();
}

console.log('frontend gesture tests passed');

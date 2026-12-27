// Run inside the existing packaged-asset CDP harness. Record *painted values*
// on successive animation frames, not just the presence of an animation.
import assert from 'node:assert/strict';

function observeTap(selector) {
  const $ = q => document.querySelector(q);
  window.samples = [];
  document.addEventListener('click', () => {
    const start = performance.now();
    function record() {
      const el = $(selector);
      const style = getComputedStyle(el);
      const matrix = new DOMMatrix(style.transform === 'none' ? undefined : style.transform);
      const pane = $('#chapter').getBoundingClientRect();
      window.samples.push({
        opacity: Number(style.opacity), x: matrix.m41, y: matrix.m42,
        height: el.closest('details:not([open])') ? 0 : el.getBoundingClientRect().height,
        shade: Number(getComputedStyle($('.st-shade')).opacity),
        visible: pane.bottom - el.getBoundingClientRect().top,
        footer: $('.st-nav').getBoundingClientRect().bottom, scroll: window.scrollY,
      });
      if (performance.now() - start < 540) requestAnimationFrame(record);
      else window.done = true;
    }
    requestAnimationFrame(record);
  }, { capture: true, once: true });
  window.done = false;
}

function pointOn(selector) {
  const target = document.querySelector(selector);
  const hit = target.querySelector('.st-planet-hit,.st-clock-hit') || target;
  if (hit.closest('#chapter')) hit.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = hit.getBoundingClientRect();
  const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
  if (!target.contains(document.elementFromPoint(x, y))) throw Error('Obscured target ' + selector);
  return { x, y };
}

export async function verifyMotion({ call, evalJS, until, sleep, changeSample }) {
  const touch = (type, ...touchPoints) => call('Input.dispatchTouchEvent', { type, touchPoints });
  const tapAt = async point => {
    await touch('touchStart', point);
    await touch('touchEnd');
  };
  const tap = async selector => tapAt(await evalJS(`(${pointOn})(${JSON.stringify(selector)})`));
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown','keyUp']) await call('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode, text: key === 'Enter' && type === 'keyDown' ? '\r' : '' });
  };
  const check = async (expression, label) => assert(await evalJS(expression), label || expression);
  const screen = (width, height) => call('Emulation.setDeviceMetricsOverride',
    { width, height, screenWidth: width, screenHeight: height, mobile: true, deviceScaleFactor: 1 });
  const reduce = on => call('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: on ? 'reduce' : 'no-preference' }],
  });
  const scene = n => check(`document.querySelector('#chapter-progress [aria-current]').dataset.go === '${n}'`);
  const go = n => tap(`#chapter-progress [data-go="${n}"]`);
  const menu = '.st-index-toggle';
  const summary = '#chapter summary';
  const settled = async () => {
    await sleep(390);
    await until(() => evalJS("!document.querySelector('.st-departure')"), 'Stale outgoing scene');
  };
  async function sample(control, selector, intermediate, final) {
    await evalJS(`(${observeTap})(${JSON.stringify(selector)})`);
    await tap(control);
    await until(() => evalJS('window.done'), 'No frames after tapping ' + control);
    const frames = await evalJS('window.samples');
    assert(frames.every(f => f.footer === 740 && f.scroll === 0), 'Footer moved on ' + control);
    assert(frames.some(intermediate) && final(frames.at(-1)), control + ' ' + JSON.stringify(frames));
  }

  await screen(360, 740);
  // The original smoke tour above has already answered the quiz.
  await go(10);
  await tap('#st-next');
  await reduce(false);
  await sleep(100);
  await sample(summary, '#chapter .st-fold', f => f.opacity > 0 && f.opacity < 1 && f.height > 0,
    f => f.opacity === 1 && f.height > 80 && f.visible >= f.height);
  await check("document.querySelector('#chapter details').innerText.includes('1 gap in coverage is')");
  await sample(summary, '#chapter .st-fold', f => f.opacity > 0 && f.opacity < 1 && f.height > 0, f => f.height === 0);
  await sample(menu, '#chapter-index', f => f.y < 0 && f.shade > 0 && f.shade < 1, f => f.shade === 1 && f.y === 0);
  await check("document.activeElement.matches('#chapter-index [aria-current]') && document.querySelector('#chapter').inert");
  await key('Tab', 9);
  await check("document.activeElement.matches('#chapter-index [data-go=\"1\"]')");
  await key('Escape', 27);
  await check("document.activeElement.matches('.st-index-toggle')");
  await settled();
  await tap(menu);
  await settled();
  await sample(menu, '#chapter-index', f => f.y < 0 && f.shade > 0 && f.shade < 1, f => f.opacity === 0 && f.shade === 0);
  for (let i = 0; i < 5; i++) await tap(menu);
  await settled();
  await tapAt({ x: 180, y: 700 }); // backdrop over Next
  await settled();
  await scene(0);
  await check("document.querySelector('#chapter-index').inert");
  // Leave room below the disclosure so a tap at the same coordinate
  // continues to target the summary while the body changes height.
  await screen(393, 1080);
  const trigger = await evalJS(`(${pointOn})('#chapter summary')`);
  for (let i = 0; i < 6; i++) await tapAt(trigger);
  await settled();
  await check("!document.querySelector('#chapter details').open");
  await check("document.activeElement.matches('summary')");
  await key('Enter', 13);
  await settled();
  await check("document.querySelector('#chapter details').open");
  await check("document.activeElement.matches('summary')");
  await key('Enter', 13);
  await settled();
  await screen(360, 740);
  const arrived = f => f.opacity === 1 && f.x === 0;
  await sample('#st-next', '#chapter .st-chapter', f => f.x > 0 && f.opacity > 0 && f.opacity < 1, arrived);
  await sample('#st-prev', '#chapter .st-chapter', f => f.x < 0 && f.opacity > 0 && f.opacity < 1, arrived);
  for (const [from, to] of [[315, 48], [48, 315], [315, 48]]) {
    await touch('touchStart', { x: from, y: 165 });
    await touch('touchMove', { x: to, y: 165 });
    await touch('touchEnd');
  }
  await scene(1);
  for (const button of ['#st-next', '#st-next', '#st-prev', '#st-next']) await tap(button);
  await settled();
  await scene(3);
  const lifting = f => f.opacity > 0 && f.opacity < 1 && f.y > 0;
  const lifted = f => f.opacity === 1 && f.y === 0;
  await sample('#chapter [data-hour="12"]', '.st-chart-detail', lifting, lifted);
  await check("document.querySelector('.st-clock-time').textContent === '12:00'");
  await go(1);
  await settled();
  const plot = await evalJS("document.querySelector('.st-month-plot').getBoundingClientRect().toJSON()");
  const y = plot.y + plot.height / 2;
  await touch('touchStart', { x: plot.left + 10, y });
  for (let step = 1; step <= 10; step++) {
    await touch('touchMove', { x: plot.left + 10 + (plot.width - 20) * step / 10, y });
  }
  await touch('touchEnd');
  await check("document.querySelector('.st-month-button:last-child').classList.contains('is-active')");
  await tap('.st-choice-strip button:nth-child(2)');
  await check("document.activeElement.matches('.st-choice.is-active')");
  await scene(1);
  await tap(menu);
  await settled();
  await tap('#chapter-index [data-go="4"]');
  await settled();
  await check("document.activeElement.id === 'chapter'");
  for (const [i, control, result] of [[4,'answer','quiz'],[5,'capsule','capsule'],[6,'comeback','comeback'],[8,'surprise','surprise']]) {
    await go(i);
    await settled();
    const choice = { answer: '0', capsule: '3', comeback: '1', surprise: 'next' }[control];
    await sample(`[data-${control}="${choice}"]`, '#' + result + '-result .st-result', lifting,
      f => lifted(f) && f.visible >= 180);
    await check(`document.activeElement.matches('[data-${control}="${choice}"]')`);
  }
  console.log('Sampled intermediate and final frames for disclosures, menu, forward/back, clock and four story reveals.');

  await reduce(true);
  for (const restart of ['#st-next', '.st-restart']) {
    await go(10);
    await tap(restart);
    await scene(0);
    await go(4);
    await check("!document.querySelector('#quiz-result .st-result, [data-answer][aria-disabled=true]')");
    await tap('[data-answer="1"]');
    await go(5);
    await check("!document.querySelector('#capsule-result .st-result, [data-capsule][aria-pressed=true]')");
    await tap('[data-capsule="3"]');
    await go(6);
    await check("document.querySelector('[data-comeback=\"0\"][aria-pressed=true]') !== null");
    await tap('[data-comeback="1"]');
    await go(8);
    await check("document.querySelector('#surprise-counter').textContent.startsWith('1 /')");
    await tap('[data-surprise="next"]');
    await tap(menu);
    await check("getComputedStyle(document.querySelector('#chapter-index')).opacity === '1'");
    await tap(menu);
    await tap(summary);
    await check("document.querySelector('#chapter details').open && document.getAnimations().length === 0");
    await tap(summary);
  }

  await go(10);
  await tap('#st-next');
  const verifyViewport = async (w, h, reduced) => {
    await screen(w,h);
    await reduce(reduced);
    await go(0);
    for (let i = 0; i < 11; i++) {
      if (i) await tap('#st-next');
      if (!reduced) await settled();
      await scene(i);
      await check(`(() => {
        const pane = document.querySelector('#chapter');
        return !pane.scrollTop && pane.scrollWidth <= pane.clientWidth + 1 && !window.scrollY &&
          document.querySelector('.st-nav').getBoundingClientRect().bottom === innerHeight;
      })()`, 'Layout ' + [w,h,i]);
      const selector = ['summary','[data-month]','[data-artist]','[data-hour="12"]','[data-answer="0"]',
        '[data-capsule="3"]','[data-comeback="1"]','summary','[data-surprise="next"]','summary','summary'][i];
      await tap(selector);
      if (!reduced) await settled();
      if (selector === 'summary') {
        await check("document.querySelector('#chapter details').open");
        await tap(selector);
        if (!reduced) await settled();
        await check("!document.querySelector('#chapter details').open");
      } else if ([4,5,6,8].includes(i)) {
        await check("document.querySelector('#chapter .st-result').getBoundingClientRect().top + 180 <= document.querySelector('#chapter').getBoundingClientRect().bottom",
          'Hidden reveal ' + [w,h,i,reduced]);
      }
      await check('!window.scrollY');
      if (reduced) await check('document.getAnimations().length === 0');
    }
    await tap('#st-next');
    if (!reduced) await settled();
    console.log('Verified touch, reveals and footer on all 11 chapters at ' + w + '×' + h + (reduced ? ' (reduced motion)' : ' (motion enabled)'));
  };
  for (const [w,h] of [[360,740],[393,873],[430,932],[768,1024]]) {
    await verifyViewport(w, h, false);
    await verifyViewport(w, h, true);
  }
  for (const mode of ['music','podcast','empty']) {
    changeSample(mode);
    await evalJS('window.reloading = true');
    await call('Page.reload', { ignoreCache: true });
    await until(() => evalJS("!window.reloading && !!document.querySelector('#st-next')"), 'Reload fixture');
    await go(3);
    const labels = await evalJS("Array.from(document.querySelectorAll('#chapter .st-stat strong')).slice(0,2).map(n=>n.textContent)");
    if (mode === 'empty') {
      assert.deepEqual(labels, ['—','—']);
      await check("!document.querySelector('.st-clock-time')");
    } else {
      assert.deepEqual(labels, mode === 'music' ? ['00:00','—'] : ['—','00:00']);
      await check(`document.querySelector('.st-chart--clock').dataset.mode === '${mode}'`);
    }
  }
  console.log('Verified replay reset, absent categories and genuine midnight peaks.');
}

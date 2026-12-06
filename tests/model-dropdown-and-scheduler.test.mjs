import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelDropdown } from '../model-dropdown.js';
import {
    backgroundDelay,
    createBackgroundScheduler,
    _resetBackgroundDelaySupportForTest,
} from '../rewrite/background-scheduler.js';

function createFakeNode(tag = 'div') {
    const listeners = new Map();
    const classes = new Set();
    const children = [];
    const node = {
        tagName: tag.toUpperCase(),
        style: { display: 'none' },
        dataset: {},
        value: '',
        title: '',
        textContent: '',
        scrollHeight: 160,
        parentElement: null,
        children,
        classList: {
            add: (...c) => c.forEach(x => classes.add(x)),
            remove: (...c) => c.forEach(x => classes.delete(x)),
            toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
            contains: c => classes.has(c),
        },
        set className(val) {
            classes.clear();
            for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c);
        },
        get className() { return [...classes].join(' '); },
        appendChild(child) {
            if (child._isFrag) {
                for (const item of child.children) {
                    item.parentElement = node;
                    children.push(item);
                }
            } else {
                child.parentElement = node;
                children.push(child);
            }
            return child;
        },
        replaceChildren(...items) {
            children.length = 0;
            for (const item of items) node.appendChild(item);
        },
        remove() {
            node._removed = true;
            node.parentElement = null;
        },
        contains(target) {
            if (target === node) return true;
            return children.some(c => c === target || c.contains?.(target));
        },
        closest(selector) {
            if (selector === '.cxh-dd-item' && classes.has('cxh-dd-item')) return node;
            return node.parentElement?.closest?.(selector) || null;
        },
        querySelectorAll(selector) {
            if (selector === '.cxh-dd-item') return children.filter(c => c.classList.contains('cxh-dd-item'));
            return [];
        },
        scrollIntoView() { node._scrolled = true; },
        getBoundingClientRect() { return node._rect || { top: 400, bottom: 436, left: 20, width: 280, height: 36 }; },
        addEventListener(type, fn, opts) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push({ fn, opts });
        },
        removeEventListener(type, fn) {
            const list = listeners.get(type);
            if (!list) return;
            const idx = list.findIndex(entry => entry.fn === fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        dispatch(type, event = {}) {
            const e = {
                target: node,
                preventDefault() { e.defaultPrevented = true; },
                stopPropagation() { e.stopped = true; },
                ...event,
            };
            for (const entry of [...(listeners.get(type) || [])]) entry.fn(e);
            return e;
        },
        click() { return node.dispatch('click'); },
        _listeners: listeners,
    };
    return node;
}

function createDropdownEnv({ vpWidth = 390, vpHeight = 500, rect = { top: 420, bottom: 456, left: 16, width: 240, height: 36 } } = {}) {
    const body = createFakeNode('body');
    const docListeners = new Map();
    const doc = {
        body,
        activeElement: null,
        createDocumentFragment: () => ({ _isFrag: true, children: [], appendChild(c) { this.children.push(c); } }),
        createElement: tag => createFakeNode(tag),
        addEventListener(type, fn, opts) {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push({ fn, opts });
        },
        removeEventListener(type, fn) {
            const list = docListeners.get(type);
            if (!list) return;
            const idx = list.findIndex(entry => entry.fn === fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        dispatch(type, event = {}) {
            for (const entry of [...(docListeners.get(type) || [])]) entry.fn(event);
        },
    };
    const vvListeners = new Map();
    const visualViewport = {
        width: vpWidth,
        height: vpHeight,
        offsetTop: 0,
        offsetLeft: 0,
        addEventListener(type, fn) {
            if (!vvListeners.has(type)) vvListeners.set(type, []);
            vvListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = vvListeners.get(type);
            if (!list) return;
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        dispatch(type) { for (const fn of [...(vvListeners.get(type) || [])]) fn({}); },
    };
    const winListeners = new Map();
    const win = {
        innerWidth: vpWidth,
        innerHeight: vpHeight + 300, // simulates soft keyboard taking 300px
        visualViewport,
        addEventListener(type, fn) {
            if (!winListeners.has(type)) winListeners.set(type, []);
            winListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = winListeners.get(type);
            if (!list) return;
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
    };
    const inputEl = createFakeNode('input');
    const dropdownEl = createFakeNode('div');
    const arrowEl = createFakeNode('div');
    const wrapEl = createFakeNode('div');
    wrapEl._rect = rect;
    inputEl._rect = rect;
    return { doc, win, visualViewport, inputEl, dropdownEl, arrowEl, wrapEl, docListeners, vvListeners, winListeners };
}

test('P1-9: model-dropdown handles >200 items keyboard navigation without stalling and preserves search keyword on refresh', () => {
    const env = createDropdownEnv();
    let selected = null;
    const dd = createModelDropdown({
        inputEl: env.inputEl,
        dropdownEl: env.dropdownEl,
        arrowEl: env.arrowEl,
        wrapEl: env.wrapEl,
        renderLimit: 200,
        onSelect: id => { selected = id; },
        doc: env.doc,
        win: env.win,
    });

    const list = Array.from({ length: 250 }, (_, i) => ({ id: `provider/model-${String(i).padStart(3, '0')}` }));
    dd.setModels(list);
    dd.open({ keyword: '' });
    assert.equal(dd.visibleCount, 200);
    assert.equal(dd.activeIndex, 0);

    // ArrowUp from 0 must wrap to last visible index (199), never 249.
    env.inputEl.dispatch('keydown', { key: 'ArrowUp' });
    assert.equal(dd.activeIndex, 199);
    // ArrowDown from 199 must wrap cleanly back to 0 (no stall at 199!).
    env.inputEl.dispatch('keydown', { key: 'ArrowDown' });
    assert.equal(dd.activeIndex, 0);

    // Typing filters and setModels while open preserves search keyword!
    env.inputEl.value = 'model-24';
    env.inputEl.dispatch('input');
    assert.equal(dd.keyword, 'model-24');
    assert.equal(dd.matches.length, 10); // 240..249
    dd.setModels([...list, { id: 'provider/model-24x' }]);
    assert.equal(dd.keyword, 'model-24');
    assert.equal(dd.matches.length, 11);

    env.inputEl.dispatch('keydown', { key: 'Enter' });
    assert.equal(selected, 'provider/model-240');
    assert.equal(dd.isOpen, false);

    dd.dispose();
});

test('P1-9: model-dropdown is touch-safe, positions upward using visualViewport + measured height, and survives soft-keyboard scroll', () => {
    const env = createDropdownEnv({
        vpWidth: 390,
        vpHeight: 460,
        rect: { top: 380, bottom: 416, left: 16, width: 220, height: 36 },
    });
    env.dropdownEl.scrollHeight = 140;
    let selected = null;
    const dd = createModelDropdown({
        inputEl: env.inputEl,
        dropdownEl: env.dropdownEl,
        arrowEl: env.arrowEl,
        wrapEl: env.wrapEl,
        onSelect: id => { selected = id; },
        doc: env.doc,
        win: env.win,
    });
    dd.setModels([{ id: 'alpha' }, { id: 'beta' }]);
    env.doc.activeElement = env.inputEl;
    dd.open({ keyword: '' });

    // Only 32px below inside visualViewport (460 - 416 - 12), so it must open UPWARD flush against rect.top using measured height 140:
    // top = 380 - 4 - 140 = 236
    assert.equal(env.dropdownEl.style.top, '236px');

    // Soft-keyboard resize/scroll must reposition, NOT close the dropdown!
    env.doc.dispatch('scroll', { target: env.doc.body });
    env.visualViewport.dispatch('resize');
    assert.equal(dd.isOpen, true);

    // Touch drag (>10px) must NOT select an item.
    const item = env.dropdownEl.querySelectorAll('.cxh-dd-item')[1];
    env.dropdownEl.dispatch('touchstart', { touches: [{ clientX: 50, clientY: 100 }] });
    env.dropdownEl.dispatch('touchmove', { touches: [{ clientX: 50, clientY: 140 }] });
    env.dropdownEl.dispatch('click', { target: item });
    assert.equal(selected, null);
    assert.equal(dd.isOpen, true);

    // Genuine touch tap selects the item.
    env.dropdownEl.dispatch('touchstart', { touches: [{ clientX: 50, clientY: 100 }] });
    env.dropdownEl.dispatch('click', { target: item });
    assert.equal(selected, 'beta');
    assert.equal(dd.isOpen, false);

    // dispose() cleans up all listeners and removes body-mounted dropdown element.
    dd.dispose();
    assert.equal(env.dropdownEl._removed, true);
    assert.equal(env.docListeners.get('click')?.length ?? 0, 0);
    assert.equal(env.docListeners.get('scroll')?.length ?? 0, 0);
    assert.equal(env.vvListeners.get('resize')?.length ?? 0, 0);
});

test('P2-10: backgroundDelay and createBackgroundScheduler fall back to setTimeout remaining delay on Worker error and revoke Blob URLs', async () => {
    const origDocument = globalThis.document;
    const origWorker = globalThis.Worker;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    const createdUrls = [];
    const revokedUrls = [];
    let workerInstance = null;

    globalThis.document = { hidden: true };
    URL.createObjectURL = () => {
        const u = `blob:test-${createdUrls.length + 1}`;
        createdUrls.push(u);
        return u;
    };
    URL.revokeObjectURL = u => { revokedUrls.push(u); };

    try {
        // 1. Worker constructor throws (e.g. CSP blocks blob workers): Blob URL MUST be revoked!
        _resetBackgroundDelaySupportForTest();
        globalThis.Worker = class {
            constructor() { throw new Error('CSP blocked'); }
        };
        await backgroundDelay(10);
        assert.deepEqual(revokedUrls, createdUrls);

        // 2. Worker emits onerror while a 120ms delay is pending:
        // MUST fall back to setTimeout for remaining time (NOT resolve instantly at 0ms!) and revoke URL.
        _resetBackgroundDelaySupportForTest();
        globalThis.Worker = class {
            constructor() { workerInstance = this; }
            postMessage() {
                setTimeout(() => this.onerror?.(new Error('worker crashed')), 10);
            }
            terminate() { this.terminated = true; }
        };
        const t0 = Date.now();
        await backgroundDelay(120);
        const elapsed = Date.now() - t0;
        assert.ok(elapsed >= 70, `expected remaining delay fallback (>=70ms), got ${elapsed}ms`);
        assert.equal(workerInstance.terminated, true);
        assert.deepEqual(revokedUrls, createdUrls);

        // 3. createBackgroundScheduler worker onerror falls back to remaining retry delay and revokes URL.
        let ranAt = 0;
        const t1 = Date.now();
        const scheduler = createBackgroundScheduler(() => { ranAt = Date.now() - t1; });
        scheduler.retry(100);
        await new Promise(resolve => setTimeout(resolve, 180));
        assert.ok(ranAt >= 60, `expected scheduler retry fallback (>=60ms), got ${ranAt}ms`);
        scheduler.dispose();
        assert.deepEqual(revokedUrls, createdUrls);
    } finally {
        _resetBackgroundDelaySupportForTest();
        globalThis.document = origDocument;
        globalThis.Worker = origWorker;
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
    }
});

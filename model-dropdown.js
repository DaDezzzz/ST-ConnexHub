/**
 * Unified, mobile- and Safari-safe searchable model dropdown used by both
 * the main connection editor and the rewrite model selector.
 *
 * Key guarantees:
 * - Mounted on `document.body` with `position: fixed` to escape drawer clipping.
 * - Touch-safe selection (distinguishes tap vs scroll drag; never blocks touch scrolling).
 * - Positions against `window.visualViewport` and the dropdown's actual measured height.
 * - Repositions on soft-keyboard resize/scroll instead of closing immediately.
 * - Keyboard ArrowUp/ArrowDown wraps within the visible slice (<= renderLimit), never stalling > 200 items.
 * - Preserves active search keyword when candidates refresh while open.
 * - Full `dispose()` cleans up listeners and body-mounted DOM node.
 */

const DEFAULT_RENDER_LIMIT = 200;
const MIN_DISPLAY_HEIGHT = 180;
const VIEWPORT_PADDING = 8;
const TOUCH_MOVE_THRESHOLD_PX = 10;
const OPEN_SCROLL_GRACE_MS = 350;

export function createModelDropdown({
    inputEl,
    dropdownEl,
    arrowEl,
    wrapEl,
    renderLimit = DEFAULT_RENDER_LIMIT,
    onSelect = () => {},
    onOpen = () => {},
    doc = globalThis.document,
    win = globalThis.window,
} = {}) {
    if (!inputEl || !dropdownEl) return null;

    let models = [];
    let matches = [];
    let activeIndex = -1;
    let currentKeyword = '';
    let isOpen = false;
    let openedAt = 0;
    let disposed = false;
    let pointerStart = null;
    let pointerMoved = false;

    const cleanups = [];
    const listen = (target, type, handler, options) => {
        if (!target?.addEventListener) return;
        target.addEventListener(type, handler, options);
        cleanups.push(() => target.removeEventListener?.(type, handler, options));
    };

    if (doc?.body && dropdownEl.parentElement !== doc.body) {
        doc.body.appendChild(dropdownEl);
    }

    function visibleCount() {
        return Math.min(matches.length, renderLimit);
    }

    function hide() {
        isOpen = false;
        dropdownEl.style.display = 'none';
    }

    function updateActiveItem() {
        const count = visibleCount();
        if (count <= 0) {
            activeIndex = -1;
            return;
        }
        if (activeIndex < 0 || activeIndex >= count) activeIndex = 0;
        const items = dropdownEl.querySelectorAll('.cxh-dd-item');
        items.forEach((item, index) => {
            item.classList.toggle('cxh-dd-item-active', index === activeIndex);
        });
        items[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
    }

    function renderMatches(keyword = '', { resetActive = true } = {}) {
        currentKeyword = String(keyword ?? '');
        const tokens = currentKeyword.trim().toLowerCase().split(/\s+/).filter(Boolean);
        matches = models.filter(model => {
            const id = String(model?.id || '').toLowerCase();
            return tokens.every(token => id.includes(token));
        });
        const count = visibleCount();
        if (resetActive || activeIndex < 0 || activeIndex >= count) {
            activeIndex = count ? 0 : -1;
        }

        const frag = doc.createDocumentFragment();
        if (!models.length) {
            const empty = doc.createElement('div');
            empty.className = 'cxh-dd-empty';
            empty.textContent = '（尚未拉取模型，点「连接」）';
            frag.appendChild(empty);
        } else if (!matches.length) {
            const empty = doc.createElement('div');
            empty.className = 'cxh-dd-empty';
            empty.textContent = '没有匹配的模型，可继续手动输入';
            frag.appendChild(empty);
        } else {
            for (let index = 0; index < count; index++) {
                const id = String(matches[index].id);
                const item = doc.createElement('div');
                item.className = `cxh-dd-item${index === activeIndex ? ' cxh-dd-item-active' : ''}`;
                item.title = id;
                item.dataset.cxhModel = id;
                item.dataset.cxhIndex = String(index);
                const label = doc.createElement('span');
                label.textContent = id;
                item.appendChild(label);
                frag.appendChild(item);
            }
            if (matches.length > renderLimit) {
                const more = doc.createElement('div');
                more.className = 'cxh-dd-empty';
                more.textContent = `另有 ${matches.length - renderLimit} 个结果，请继续输入筛选`;
                frag.appendChild(more);
            }
        }
        dropdownEl.replaceChildren(frag);
    }

    function position() {
        if (!isOpen) return;
        const anchor = wrapEl || inputEl;
        const rect = anchor.getBoundingClientRect();
        // Anchor is hidden (e.g. drawer collapsed).
        if (rect.width === 0 && rect.height === 0) {
            hide();
            return;
        }

        const vv = win?.visualViewport;
        const vpTop = vv ? vv.offsetTop : 0;
        const vpLeft = vv ? vv.offsetLeft : 0;
        const vpWidth = vv ? vv.width : (win?.innerWidth || 1024);
        const vpHeight = vv ? vv.height : (win?.innerHeight || 768);
        const vpBottom = vpTop + vpHeight;

        const isNarrow = vpWidth <= 1000;
        const maxWidth = Math.max(120, vpWidth - VIEWPORT_PADDING * 2);
        const width = isNarrow
            ? Math.min(maxWidth, 640)
            : Math.min(maxWidth, Math.max(rect.width, 180));
        const left = Math.max(
            vpLeft + VIEWPORT_PADDING,
            Math.min(rect.left, vpLeft + vpWidth - width - VIEWPORT_PADDING),
        );

        const spaceBelow = Math.max(0, vpBottom - rect.bottom - VIEWPORT_PADDING - 4);
        const spaceAbove = Math.max(0, rect.top - vpTop - VIEWPORT_PADDING - 4);

        dropdownEl.style.left = `${left}px`;
        dropdownEl.style.width = `${width}px`;
        dropdownEl.style.bottom = 'auto';

        const preferBelow = spaceBelow >= MIN_DISPLAY_HEIGHT || spaceBelow >= spaceAbove;
        let maxHeight;
        let top;
        if (preferBelow && spaceBelow >= 80) {
            maxHeight = spaceBelow;
            top = rect.bottom + 4;
        } else if (spaceAbove >= 80) {
            maxHeight = spaceAbove;
            dropdownEl.style.maxHeight = `${maxHeight}px`;
            const measured = dropdownEl.scrollHeight || dropdownEl.getBoundingClientRect().height || 0;
            const actualHeight = measured > 0 ? Math.min(measured, maxHeight) : Math.min(320, maxHeight);
            top = Math.max(vpTop + VIEWPORT_PADDING, rect.top - 4 - actualHeight);
        } else {
            // Very constrained visual viewport (e.g. small mobile screen + soft keyboard):
            // fit safely inside the visible viewport.
            maxHeight = Math.max(80, vpHeight - VIEWPORT_PADDING * 2);
            top = vpTop + VIEWPORT_PADDING;
        }

        dropdownEl.style.maxHeight = `${Math.max(80, Math.floor(maxHeight))}px`;
        dropdownEl.style.top = `${Math.round(top)}px`;
    }

    function open({ keyword = '', highlightCurrent = false } = {}) {
        if (disposed) return;
        onOpen();
        renderMatches(keyword);
        if (highlightCurrent) {
            const current = String(inputEl.value || '');
            const idx = matches.findIndex(m => String(m.id) === current);
            if (idx >= 0 && idx < visibleCount()) activeIndex = idx;
        }
        isOpen = true;
        openedAt = Date.now();
        dropdownEl.style.display = 'block';
        position();
        updateActiveItem();
    }

    function selectIndex(index = activeIndex) {
        const count = visibleCount();
        if (index < 0 || index >= count) return false;
        const model = matches[index];
        if (!model) return false;
        const id = String(model.id);
        activeIndex = index;
        inputEl.value = id;
        hide();
        onSelect(id);
        return true;
    }

    // Stop propagation on dropdown container so SillyTavern's drawer click-outside handler
    // does not close the API drawer when interacting with the body-mounted list.
    for (const ev of ['mousedown', 'click', 'touchstart', 'pointerdown']) {
        listen(dropdownEl, ev, e => e.stopPropagation());
    }

    // Touch-safe selection: allow touch scrolling without hijacking touchstart/pointerdown;
    // on desktop mouse preventDefault on mousedown keeps focus on input while clicking.
    listen(dropdownEl, 'mousedown', e => {
        if (e.target?.closest?.('.cxh-dd-item')) e.preventDefault();
    });
    listen(dropdownEl, 'touchstart', e => {
        const touch = e.touches?.[0];
        pointerStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
        pointerMoved = false;
    }, { passive: true });
    listen(dropdownEl, 'touchmove', e => {
        if (!pointerStart) return;
        const touch = e.touches?.[0];
        if (!touch) return;
        if (Math.hypot(touch.clientX - pointerStart.x, touch.clientY - pointerStart.y) > TOUCH_MOVE_THRESHOLD_PX) {
            pointerMoved = true;
        }
    }, { passive: true });
    listen(dropdownEl, 'click', e => {
        const item = e.target?.closest?.('.cxh-dd-item');
        if (!item) return;
        if (pointerMoved) {
            pointerMoved = false;
            pointerStart = null;
            return;
        }
        pointerStart = null;
        const index = Number(item.dataset.cxhIndex);
        if (Number.isInteger(index)) selectIndex(index);
    });

    listen(inputEl, 'input', () => {
        open({ keyword: inputEl.value });
    });

    listen(inputEl, 'keydown', e => {
        const count = visibleCount();
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!isOpen) {
                open({ keyword: inputEl.value });
                return;
            }
            if (count <= 0) return;
            const delta = e.key === 'ArrowDown' ? 1 : -1;
            activeIndex = (activeIndex + delta + count) % count;
            updateActiveItem();
        } else if (e.key === 'Enter' && isOpen && count > 0) {
            e.preventDefault();
            selectIndex(activeIndex);
        } else if (e.key === 'Escape' && isOpen) {
            e.preventDefault();
            hide();
        }
    });

    if (arrowEl) {
        listen(arrowEl, 'click', e => {
            e.stopPropagation();
            if (isOpen) {
                hide();
                return;
            }
            open({ keyword: '', highlightCurrent: true });
        });
        listen(arrowEl, 'keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                arrowEl.click();
            }
        });
    }

    // Click outside hides dropdown.
    listen(doc, 'click', e => {
        if (!isOpen) return;
        const target = e.target;
        if (dropdownEl.contains(target) || wrapEl?.contains(target) || inputEl.contains(target) || arrowEl?.contains(target)) {
            return;
        }
        hide();
    });

    // Reposition smoothly on soft-keyboard open/resize/scroll instead of snapping shut.
    const handleViewportChange = () => {
        if (!isOpen) return;
        position();
    };
    listen(win, 'resize', handleViewportChange);
    if (win?.visualViewport) {
        listen(win.visualViewport, 'resize', handleViewportChange);
        listen(win.visualViewport, 'scroll', handleViewportChange);
    }

    listen(doc, 'scroll', e => {
        if (!isOpen) return;
        if (dropdownEl.contains(e.target)) return;
        // Soft keyboard focus frequently triggers drawer auto-scroll right after open;
        // reposition instead of discarding the dropdown.
        if (Date.now() - openedAt < OPEN_SCROLL_GRACE_MS || doc.activeElement === inputEl) {
            position();
            return;
        }
        const anchor = wrapEl || inputEl;
        const rect = anchor.getBoundingClientRect();
        const vv = win?.visualViewport;
        const vpTop = vv ? vv.offsetTop : 0;
        const vpBottom = vpTop + (vv ? vv.height : (win?.innerHeight || 768));
        if (rect.bottom < vpTop || rect.top > vpBottom || (rect.width === 0 && rect.height === 0)) {
            hide();
        } else {
            position();
        }
    }, true);

    return {
        setModels(list) {
            models = Array.isArray(list) ? list : [];
            if (isOpen) {
                renderMatches(currentKeyword, { resetActive: false });
                position();
            } else {
                renderMatches('');
            }
        },
        open,
        hide,
        position,
        selectIndex,
        get isOpen() { return isOpen; },
        get activeIndex() { return activeIndex; },
        get visibleCount() { return visibleCount(); },
        get matches() { return matches; },
        get keyword() { return currentKeyword; },
        dispose() {
            if (disposed) return;
            disposed = true;
            hide();
            for (const fn of cleanups.splice(0)) fn();
            dropdownEl.remove?.();
        },
    };
}

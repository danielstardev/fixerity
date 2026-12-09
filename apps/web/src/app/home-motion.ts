'use client';

import { useEffect, type RefObject } from 'react';

/**
 * Scroll-reveal choreography for the landing page. Motion only: nothing here changes what the page
 * looks like once an element has been revealed.
 *
 * How it works
 * - The header and hero animate on load with plain CSS (home.css), so they never flash and still
 *   appear if this script does not run. The audience cards, the three steps and the services
 *   section run their own one-time entrances (audience-cards.tsx, steps-services.tsx).
 * - Everything below is revealed as it approaches the viewport. This hook tags those elements with
 *   `data-rv` (the entrance variant), and only then switches the hidden start states on with
 *   `data-motion="on"` on the page root. Without JavaScript nothing is ever hidden.
 * - One IntersectionObserver reveals elements; those arriving together are staggered in reading
 *   order. Revealed elements stay revealed. Native scrolling is untouched.
 */

type Variant = 'up' | 'up-sm' | 'up-xs' | 'left' | 'right' | 'right-sm' | 'tilt' | 'scale' | 'pop' | 'fade';

interface Rule {
  /** elements to reveal, relative to the page root, in reading order */
  select: string;
  variant: Variant;
  /** ms */
  duration: number;
  /** ms between items that arrive together */
  step?: number;
  /** reveal all matches together when this ancestor arrives (for horizontally scrolling rows) */
  group?: string;
}

const RULES: Rule[] = [
  // section headings and their one-line descriptions always lead
  { select: '.hp-section > .hp-h2, .hp-section > .hp-sub', variant: 'up', duration: 700, step: 90 },
  // FAQ rows, then the help card
  { select: '.hp-faq-list > details', variant: 'up-sm', duration: 400, step: 70 },
  { select: '.hp-faq-help', variant: 'up-sm', duration: 400 },
  // closing banner and footer
  { select: '.hp-cta-band', variant: 'pop', duration: 700 },
  { select: '.hp-footer-grid, .hp-footer-bottom', variant: 'fade', duration: 400, step: 80 },
];

const MAX_STAGGER_MS = 400;
const EASE_TAIL_MS = 120;

interface Item {
  el: HTMLElement;
  rule: Rule;
  order: number;
}

export function useHomeMotion(root: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const page = root.current;
    if (!page || typeof IntersectionObserver === 'undefined') return;
    // Owner decision (2026-11-26): the page always animates; the device's reduced-motion setting is not consulted.

    const items = new Map<Element, Item>();
    const groups = new Map<Element, Item[]>();
    const timers = new Set<number>();
    let order = 0;
    for (const rule of RULES) {
      for (const el of page.querySelectorAll<HTMLElement>(rule.select)) {
        if (items.has(el)) continue;
        const item: Item = { el, rule, order: order++ };
        items.set(el, item);
        el.setAttribute('data-rv', rule.variant);
        const host = rule.group ? el.closest(rule.group) : null;
        if (host) groups.set(host, [...(groups.get(host) ?? []), item]);
      }
    }

    const done = (item: Item): void => {
      item.el.removeAttribute('data-rv-run');
      item.el.style.removeProperty('--rv-duration');
      item.el.style.removeProperty('--rv-delay');
    };

    /** Shows elements. `animate: false` is for content already on or above the screen. */
    const reveal = (batch: Item[], animate: boolean): void => {
      const fresh = batch.filter((i) => !i.el.hasAttribute('data-rv-in')).sort((a, b) => a.order - b.order);
      // Elements that arrive together are staggered in reading order within their own section
      // (heading, then text, then cards), each waiting its rule's step after the one before. If
      // that would run longer than MAX_STAGGER_MS in total, the whole sequence is compressed.
      const delays = new Map<Item, number>();
      if (animate) {
        const sections = new Map<Element | null, Item[]>();
        for (const item of fresh) {
          const key = item.el.closest('section, footer');
          sections.set(key, [...(sections.get(key) ?? []), item]);
        }
        for (const members of sections.values()) {
          let at = 0;
          const raw = members.map((m, i) => (i === 0 ? 0 : (at += m.rule.step ?? 90)));
          const squeeze = at > MAX_STAGGER_MS ? MAX_STAGGER_MS / at : 1;
          members.forEach((m, i) => delays.set(m, Math.round(raw[i]! * squeeze)));
        }
      }
      for (const item of fresh) {
        if (animate) {
          const delay = delays.get(item) ?? 0;
          item.el.style.setProperty('--rv-duration', `${item.rule.duration}ms`);
          item.el.style.setProperty('--rv-delay', `${delay}ms`);
          item.el.setAttribute('data-rv-run', '');
          const t = window.setTimeout(() => {
            timers.delete(t);
            done(item);
          }, delay + item.rule.duration + EASE_TAIL_MS);
          timers.add(t);
        }
        item.el.setAttribute('data-rv-in', '');
        io.unobserve(item.el);
      }
    };

    const io = new IntersectionObserver(
      (entries) => {
        const arriving: Item[] = [];
        const passed: Item[] = [];
        for (const e of entries) {
          if (!e.isIntersecting && e.boundingClientRect.bottom > 0) continue; // still below the trigger line
          const members = groups.get(e.target) ?? (items.has(e.target) ? [items.get(e.target)!] : []);
          // Scrolled past quickly (or the page opened further down): show at once, no animation.
          (e.boundingClientRect.bottom <= 0 ? passed : arriving).push(...members);
          if (groups.has(e.target)) io.unobserve(e.target);
        }
        reveal(passed, false);
        reveal(arriving, true);
      },
      // the trigger line sits at 85% of the viewport height
      { rootMargin: '0px 0px -15% 0px', threshold: 0 },
    );

    // Whatever is already on screen, or above it, when the page starts is simply shown. This covers
    // reloads at a scrolled position, deep links such as /#faq, and tall screens.
    const startLine = window.innerHeight;
    const initial: Item[] = [];
    for (const item of items.values()) if (item.el.getBoundingClientRect().top < startLine) initial.push(item);
    for (const item of initial) item.el.setAttribute('data-rv-in', '');
    page.setAttribute('data-motion', 'on');

    for (const item of items.values()) if (!item.el.hasAttribute('data-rv-in') && !item.rule.group) io.observe(item.el);
    for (const [host, members] of groups) if (members.some((m) => !m.el.hasAttribute('data-rv-in'))) io.observe(host);

    // Keyboard and assistive technology: anything that receives focus is shown immediately,
    // together with the rest of its block, so focus never lands on invisible content.
    const onFocus = (e: FocusEvent): void => {
      const target = e.target instanceof Element ? e.target.closest('[data-rv]') : null;
      const item = target ? items.get(target) : undefined;
      if (item) reveal([...items.values()].filter((i) => i.rule === item.rule || i === item), false);
    };
    page.addEventListener('focusin', onFocus);

    // The last strip of the page can sit below the trigger line even at the very bottom.
    const onScroll = (): void => {
      if (window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4) {
        reveal([...items.values()].filter((i) => i.el.getBoundingClientRect().top < window.innerHeight), true);
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      io.disconnect();
      page.removeEventListener('focusin', onFocus);
      window.removeEventListener('scroll', onScroll);
      for (const t of timers) window.clearTimeout(t);
      page.removeAttribute('data-motion');
      for (const item of items.values()) {
        done(item);
        item.el.removeAttribute('data-rv');
        item.el.removeAttribute('data-rv-in');
      }
    };
  }, [root]);
}

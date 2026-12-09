'use client';

import Image from 'next/image';
import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import ANCHORS from './tree-anchors.json';
import './steps-services.css';

/*
 * "Get Started in 3 Simple Steps" (with the trust strip) and "Popular Home Services".
 * Layout, photos and icons: design/Fixerity_Steps_Services_Wind. Tree: design/Fixerity_Steps_Services_Wind_V4.
 *
 * Motion (no animation library):
 * - Wind: the tree on the left is one still photographic trunk with 256 separate leaves, each
 *   fluttering around its own stem; an occasional leaf falls and its place fills again. CSS does
 *   the flutter; the loop is paused while the tree is off screen or the tab is hidden.
 * - Entrance: each section plays once when 15% of it is on screen. The server renders
 *   data-anim="wait" (pieces hidden, with a CSS fallback that shows them after a few seconds if
 *   this script never runs, and <noscript> shows them at once); on mount the script takes over.
 *   Keyboard focus entering a section that has not played reveals it immediately.
 * - With prefers-reduced-motion nothing is hidden, moved or looped (see the CSS).
 */

const A = '/gold/steps';

const STEPS = [
  { icon: 'account', title: 'Create Your Account', text: 'Tell us if you’re a customer or tradesperson.', photo: 'account-laptop' },
  { icon: 'preferences', title: 'Set Your Preferences', text: 'Add your needs or service details (e.g., location, hours, pricing).', photo: 'preferences-clipboard' },
  { icon: 'calendar', title: 'Start Getting Results', text: 'Get matched, book jobs, and manage everything in one place.', photo: 'results-phone' },
] as const;

const TRUST = [
  ['shield', 'Verified Professionals'],
  ['lock', 'Secure Payments (Escrow)'],
  ['star', 'Rated & Reviewed'],
  ['support', 'Friendly Support'],
] as const;

const SERVICES = [
  ['plumbing', 'Plumbing'],
  ['electrical', 'Electrical'],
  ['hvac', 'HVAC'],
  ['handyman', 'Handyman'],
  ['painting', 'Painting'],
  ['carpentry', 'Carpentry'],
  ['roofing', 'Roofing'],
  ['landscaping', 'Landscaping'],
  ['pest-control', 'Pest Control'],
  ['appliance-repair', 'Appliance Repair'],
  ['drywall', 'Drywall'],
] as const;

/** Categories the design does not show as tiles: they stay reachable through "More Services". */
const MORE_SERVICES = ['Cleaning', 'Flooring', 'Windows & Doors'];

/* ---- tree: design/Fixerity_Steps_Services_Wind_V4 (a port of its tree.js to this framework) ----
   One stationary photographic trunk-and-branch image with 256 separate leaves. Every leaf hangs from
   its own stem point on the wood (x, y and width in % of the tree image) and flutters around it with
   its own angle, swing, period and phase. Now and then one leaf lets go, drifts down and fades, and
   its place on the branch fills again. */
// [x %, y %, width %, angle deg, leaf picture, period s, delay s, swing deg]
const LEAVES = ANCHORS as [number, number, number, number, number, number, number, number][];
const leafSrc = (asset: number): string => `${A}/foliage/leaf-${String(asset).padStart(2, '0')}.png`;
const leafStyle = (l: (typeof LEAVES)[number]): CSSProperties =>
  ({ left: `${l[0]}%`, top: `${l[1]}%`, width: `${l[2]}%`, '--a': `${l[3]}deg`, '--t': `${l[5]}s`, '--d': `${l[6]}s`, '--amp': `${l[7]}deg` }) as CSSProperties;

/** `clear` is the text the falling leaves must stay away from; `variant` picks the placement (see the CSS). */
function Tree({ clear, variant, testid }: { clear: string; variant?: 'hero'; testid: string }) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = root.current;
    const crown = el?.querySelector<HTMLElement>('.fx-crown');
    if (!el || !crown) return;
    let visible = true;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    // the flutter loop only runs while the tree is on screen and the tab is showing
    const sync = (): void => {
      el.classList.toggle('paused', !visible || document.hidden);
    };
    const io =
      'IntersectionObserver' in window
        ? new IntersectionObserver(([e]) => {
            visible = e ? e.isIntersecting : true;
            sync();
          })
        : null;
    io?.observe(el);
    document.addEventListener('visibilitychange', sync);

    // falling leaves: a copy of one leaf drifts down and fades while its original is hidden, then the original returns
    const nodes = [...crown.querySelectorAll<HTMLElement>('.fx-leaf')];
    const active = new Set<Animation>();
    const timer = window.setInterval(() => {
      if (!visible || document.hidden || reduced.matches || !nodes.length) return;
      // a leaf may only fall where its whole path (about 170 px right, 270 px down) stays clear of the heading
      const head = document.querySelector(clear);
      let clearLeft = Infinity;
      let clearTop = Infinity;
      if (head) {
        const range = document.createRange();
        range.selectNodeContents(head);
        const box = range.getBoundingClientRect();
        clearLeft = box.left - 24;
        clearTop = box.top - 48;
      }
      let src: HTMLElement | undefined;
      for (let tries = 0; tries < 8 && !src; tries++) {
        const pick = nodes[Math.floor(Math.random() * nodes.length)]!;
        const r = pick.getBoundingClientRect();
        if (!pick.classList.contains('detached') && (r.right + 170 < clearLeft || r.bottom + 270 < clearTop)) src = pick;
      }
      if (!src || typeof src.animate !== 'function') return;
      const leaf = src;
      const angle = leaf.style.getPropertyValue('--a');
      const fall = leaf.cloneNode(true) as HTMLElement;
      fall.className = 'fx-fall';
      crown.append(fall);
      leaf.classList.add('detached');
      const anim = fall.animate(
        [
          { opacity: 1, transform: `translateX(-50%) rotate(${angle})` },
          { opacity: 0.85, transform: 'translate(25px, 90px) rotate(90deg)', offset: 0.4 },
          { opacity: 0, transform: `translate(${70 + Math.random() * 90}px, 260px) rotate(230deg)` },
        ],
        { duration: 4500 + Math.random() * 2500, easing: 'ease-in', fill: 'forwards' },
      );
      active.add(anim);
      const done = (): void => {
        active.delete(anim);
        fall.remove();
        leaf.classList.remove('detached');
      };
      anim.finished.then(done).catch(done);
    }, 2300);

    return () => {
      window.clearInterval(timer);
      active.forEach((a) => a.cancel());
      io?.disconnect();
      document.removeEventListener('visibilitychange', sync);
    };
  }, [clear]);

  return (
    <div ref={root} className={variant ? `fx-tree is-${variant}` : 'fx-tree'} aria-hidden="true" data-testid={testid}>
      <div className="fx-crown">
        <Image className="fx-wood" src={`${A}/foliage/gnarled-tree.png`} alt="" fill sizes="(max-width: 600px) 430px, (max-width: 900px) 640px, 860px" draggable={false} />
        {LEAVES.map((l, i) => (
          <span key={i} className="fx-leaf" style={leafStyle(l)}>
            <img src={leafSrc(l[4])} alt="" draggable={false} />
          </span>
        ))}
      </div>
    </div>
  );
}

/** Plays a section's entrance once, when 15% of it is on screen (or at once on keyboard focus). */
function useEntrance(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.dataset.anim = 'js';
    const play = (instant: boolean): void => {
      if (el.classList.contains('is-in')) return;
      if (instant) el.classList.add('is-instant');
      el.classList.add('is-in');
      io?.disconnect();
    };
    const io =
      'IntersectionObserver' in window
        ? new IntersectionObserver(
            (entries) => {
              // a section taller than the screen can never show 15% of itself: a filled screen counts too
              if (entries.some((e) => e.isIntersecting && (e.intersectionRatio >= 0.15 || e.intersectionRect.height >= window.innerHeight * 0.6))) play(false);
            },
            { threshold: [0.05, 0.15, 0.3] },
          )
        : null;
    if (io) io.observe(el);
    else play(true);
    const onFocus = (): void => play(true);
    el.addEventListener('focusin', onFocus);
    return () => {
      io?.disconnect();
      el.removeEventListener('focusin', onFocus);
    };
  }, [ref]);
}

/** entrance start time of one piece */
const at = (ms: number): CSSProperties => ({ '--d': `${ms}ms` }) as CSSProperties;

const NOSCRIPT = '.ss-sec [data-e] { animation: none !important; opacity: 1 !important; }';

/**
 * At every width (owner request, 2026-12-07; see the CSS): the left of the hero shows the house
 * (design/"Nowoczesny dom rzemieślniczy o zachodzie słońca.png") with the tree above it, as one picture
 * that only scales with the window; the header and hero content lie over it. The tree is no longer shown by the steps.

 */
export function HeroScene() {
  return (
    <div className="hs" aria-hidden="true" data-testid="home-hero-scene">
      <div className="hs-house">
        <Image src="/gold/hero-house.png" alt="" width={1672} height={941} sizes="(max-width: 2400px) 800px, 1180px" />
      </div>
      <Tree clear=".hp-hero-copy" variant="hero" testid="home-hero-foliage" />
    </div>
  );
}

export function StartSteps() {
  const root = useRef<HTMLElement>(null);
  useEntrance(root);
  return (
    <section ref={root} className="ss-sec ss-steps" aria-labelledby="ss-steps-title" data-anim="wait" data-testid="home-steps">
      <noscript>
        <style>{NOSCRIPT}</style>
      </noscript>
      {/* decoration only: wave behind the cards, tree on the left */}
      <div className="ss-decor" aria-hidden="true">
        <div className="ss-wave" />
        <Tree clear=".ss-title" testid="home-foliage" />
      </div>

      <div className="ss-inner">
        <p className="ss-eyebrow" data-e="head" style={at(0)}>
          <span>How it works</span>
        </p>
        <h2 id="ss-steps-title" className="ss-title" data-e="head" style={at(60)}>
          Get Started in <span>3 Simple Steps</span>
        </h2>
        <p className="ss-sub" data-e="head" style={at(120)}>
          Find, book, and manage home services in just a few clicks.
        </p>

        <ol className="ss-cards">
          {STEPS.map((s, i) => (
            <li key={s.title} className="ss-card" data-e="card" style={at(250 + i * 100)}>
              <div className="ss-card-photo" aria-hidden="true">
                <Image src={`${A}/${s.photo}.png`} alt="" fill sizes="(max-width: 600px) 60vw, 240px" />
              </div>
              {/* the two arrowheads between cards light up one after the other, on a loop */}
              {i > 0 && (
                <svg className="ss-chev" viewBox="0 0 24 24" aria-hidden="true" style={{ '--chev': `${(i - 1) * 450}ms` } as CSSProperties}>
                  <path d="m4 5 7 7-7 7" />
                  <path d="m13 5 7 7-7 7" />
                </svg>
              )}
              <span className="ss-num" aria-hidden="true">
                <b>{i + 1}</b>
              </span>
              <div className="ss-card-body">
                <img className="ss-card-icon" src={`${A}/icons/${s.icon}.svg`} alt="" width={40} height={40} />
                <h3>{s.title}</h3>
                <p>{s.text}</p>
              </div>
            </li>
          ))}
        </ol>

        <ul className="ss-trust" data-e="trust" style={at(600)}>
          {TRUST.map(([icon, label], i) => (
            <li key={label} data-e="trust" style={at(650 + i * 60)}>
              <img src={`${A}/icons/${icon}.svg`} alt="" width={24} height={24} />
              {label}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export function PopularServices() {
  const root = useRef<HTMLElement>(null);
  useEntrance(root);
  const [more, setMore] = useState(false);
  // heading, then the remodeling feature and the tiles 40 ms apart, capped at 400 ms
  const tileAt = (i: number): CSSProperties => at(200 + Math.min((i + 1) * 40, 400));
  return (
    <section ref={root} className="ss-sec ss-services" id="services" aria-labelledby="ss-services-title" data-anim="wait" data-testid="home-services">
      <noscript>
        <style>{NOSCRIPT}</style>
      </noscript>
      <div className="ss-inner">
        <h2 id="ss-services-title" className="ss-title ss-title-lined" data-e="head" style={at(0)}>
          <span className="ss-title-text">
            Popular <span>Home Services</span>
          </span>
        </h2>
        <p className="ss-sub" data-e="head" style={at(60)}>
          From quick repairs to major projects, find qualified pros for all your home needs.
        </p>

        <ul className="ss-svc">
          <li className="ss-feature" data-e="tile" style={at(200)}>
            <Image src={`${A}/remodeling-workers.png`} alt="" fill sizes="(max-width: 1100px) 100vw, 400px" />
            <div className="ss-feature-copy">
              <h3>Home Remodeling</h3>
              <p>Upgrade, expand, and add value to your home.</p>
            </div>
          </li>
          {SERVICES.map(([icon, label], i) => (
            <li key={label} className="ss-tile" data-e="tile" style={tileAt(i)}>
              <img src={`${A}/icons/${icon}.svg`} alt="" width={36} height={36} />
              <span>{label}</span>
            </li>
          ))}
          <li className="ss-tile-slot" data-e="tile" style={tileAt(SERVICES.length)}>
            <button type="button" className="ss-tile ss-more" aria-expanded={more} aria-controls="ss-more-panel" onClick={() => setMore((v) => !v)} data-testid="home-more-services">
              <img src={`${A}/icons/more-services.svg`} alt="" width={36} height={36} />
              <span>More Services</span>
            </button>
          </li>
        </ul>

        <div id="ss-more-panel" className="ss-more-panel" hidden={!more} data-testid="home-more-services-panel">
          <span>Also on Fixerity:</span>
          <ul>
            {MORE_SERVICES.map((label) => (
              <li key={label}>{label}</li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

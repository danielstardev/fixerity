'use client';

import Image from 'next/image';
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import './why-projects.css';

/*
 * "Why Choose Fixerity?" + "Real Projects, Real Results" as one full-width section over a single
 * background picture: design/Fixerity_Why_Choose_Projects_FullBleed. The markup is the kit's
 * src/why-projects.html in JSX with its classes unchanged; all headings, benefit text, project titles,
 * durations, stars and review counts are live text and vector icons, never part of a picture.
 *
 * It is mounted directly in the page flow (not inside .hp-wrap), so the background spans the page.
 *
 * Carousel (the kit's behaviour, done with React state instead of moving DOM nodes):
 * - when all cards fit (desktop), previous / next rotates the order of the cards with a short fade;
 * - when they do not (tablet, phone), previous / next scrolls by one card and wraps at either end;
 *   touch swiping is the browser's own scroll snapping;
 * - left / right arrow keys work while the row has focus, and the first card's name is announced.
 * There is no auto-advance.
 *
 * The projects are illustrative mockup content (as they were before this redesign): verify or replace
 * them before the site is shown to real users.
 */

const B = '/home/why-projects';
const icon = (name: string): string => `${B}/icons/${name}.svg`;

const BENEFITS = [
  { icon: 'clock', title: 'Save Time', lines: ['Find, compare, and book', 'in minutes.'] },
  { icon: 'coins', title: 'Get Fair Prices', lines: ['Transparent, competitive', 'quotes.'] },
  { icon: 'shield', title: 'Feel Secure', lines: ['Verified pros and', 'protected payments.'] },
  { icon: 'star-3d', title: 'Get Quality Work', lines: ['Rated and reviewed by', 'real customers.'] },
] as const;

const PROJECTS = [
  { id: 'kitchen', icon: 'tools', title: 'Kitchen Remodel', days: 5, reviews: 124, alt: 'Warm modern kitchen remodel with marble island and natural wood cabinets' },
  { id: 'bathroom', icon: 'shower', title: 'Bathroom Upgrade', days: 3, reviews: 99, alt: 'Renovated bathroom with a freestanding bathtub, glass shower and wood vanity' },
  { id: 'landscape', icon: 'leaf', title: 'Lawn & Landscaping', days: 2, reviews: 76, alt: 'Landscaped garden with green lawn, curved walkway, flowers and warm evening lighting' },
] as const;

export function WhyChooseAndProjects() {
  const root = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  // the order in which the cards are shown; rotating it is what "previous / next" does when all cards fit
  const [order, setOrder] = useState<number[]>(() => PROJECTS.map((_, i) => i));
  const [status, setStatus] = useState('');

  // reveal: the two blocks fade in and rise once, when 15% visible; nothing is hidden unless this script runs
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const blocks = [...el.querySelectorAll<HTMLElement>('[data-wc-reveal]')];
    el.classList.add('wc-ready');
    if (!('IntersectionObserver' in window)) {
      blocks.forEach((b) => b.classList.add('wc-in'));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          e.target.classList.add('wc-in');
          io.unobserve(e.target);
        }
      },
      { threshold: 0.15 },
    );
    blocks.forEach((b) => io.observe(b));
    return () => {
      io.disconnect();
      el.classList.remove('wc-ready');
    };
  }, []);

  const move = (dir: 1 | -1): void => {
    const row = track.current;
    if (!row || PROJECTS.length < 2) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const max = row.scrollWidth - row.clientWidth;
    if (max <= 4) {
      // everything fits: rotate the order
      const next = dir > 0 ? [...order.slice(1), order[0]!] : [order[order.length - 1]!, ...order.slice(0, -1)];
      setOrder(next);
      setStatus(PROJECTS[next[0]!]!.title);
      if (!reduced && typeof row.animate === 'function') {
        row.animate(
          [
            { opacity: 0.78, transform: `translateX(${dir * 5}px)` },
            { opacity: 1, transform: 'translateX(0)' },
          ],
          { duration: 220, easing: 'ease-out' },
        );
      }
      return;
    }
    // scroll by one card, wrapping at either end
    const cards = [...row.querySelectorAll<HTMLElement>('[data-wc-card]')];
    const start = cards[0]?.offsetLeft ?? 0;
    const offsets = cards.map((c) => Math.max(0, Math.min(max, c.offsetLeft - start)));
    const left = row.scrollLeft;
    const target = dir > 0 ? (offsets.find((x) => x > left + 5) ?? 0) : ([...offsets].reverse().find((x) => x < left - 5) ?? max);
    row.scrollTo({ left: target, behavior: reduced ? 'auto' : 'smooth' });
    const shown = offsets.findIndex((x) => Math.abs(x - target) < 2);
    setStatus(PROJECTS[order[shown < 0 ? 0 : shown]!]!.title);
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    move(e.key === 'ArrowRight' ? 1 : -1);
  };

  return (
    <section ref={root} className="wc-section" data-wc-section aria-labelledby="wc-why-title" data-testid="home-why-projects">
      {/* art layers, laid out against the full band: two undistorted crops of the kit's one background picture */}
      <div className="wc-art" aria-hidden="true">
        <div className="wc-photo">
          <div className="wc-photo-inner">
            <Image src={`${B}/fullscreen-background.png`} alt="" width={1920} height={1080} sizes="(max-width: 899px) 214vw, (max-width: 1920px) 100vw, 1920px" />
            {/* The gold tick bubble, drawn in code so it can animate (owner request, 2026-12-07): the bubble
                pulses, the tick draws itself, the three rays light up one by one, and the cycle repeats.
                Geometry is exact: a true circle (centre 52,56, radius 40) with a tail, and rays on lines through
                its centre. The drawing area has a wide empty margin and the glow filter covers all of it, so no
                glow is ever cut off. */}
            <svg className="wc-photo-check" viewBox="-14 -22 150 146" aria-hidden="true" focusable="false">
              <defs>
                <linearGradient id="wcc-g" x1="0" y1="0" x2=".8" y2="1">
                  <stop stopColor="#ffe783" />
                  <stop offset=".48" stopColor="#ffbf21" />
                  <stop offset="1" stopColor="#f9a000" />
                </linearGradient>
                <filter id="wcc-glow" filterUnits="userSpaceOnUse" x="-14" y="-22" width="150" height="146">
                  <feGaussianBlur stdDeviation="3.2" />
                </filter>
              </defs>
              <g className="wcc-bubble">
                <path d="M37 93.1L8.2 99.8L14.9 71A40 40 0 1 1 37 93.1Z" fill="#ffe387" stroke="#ffe387" strokeWidth="6" strokeLinejoin="round" filter="url(#wcc-glow)" opacity=".85" />
                <path d="M37 93.1L8.2 99.8L14.9 71A40 40 0 1 1 37 93.1Z" fill="url(#wcc-g)" stroke="#fffdf3" strokeWidth="5" strokeLinejoin="round" />
                <path className="wcc-tick" d="m35 57 12 12 22-23" pathLength={1} fill="none" stroke="#fff" strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" />
              </g>
              {['M82.8 16.6L91.4 5.6', 'M95.3 31L107.4 24', 'M101.5 49L115.4 47.1'].map((d, i) => (
                <g key={d} className={`wcc-ray wcc-ray-${i + 1}`} fill="none" strokeLinecap="round">
                  <path d={d} stroke="#ffd866" strokeWidth="8" filter="url(#wcc-glow)" />
                  <path d={d} stroke="#fffdf6" strokeWidth="4.7" />
                </g>
              ))}
            </svg>
          </div>
        </div>
      </div>
      <div className="wc-waves" aria-hidden="true">
        <Image src={`${B}/fullscreen-background.png`} alt="" width={1920} height={1080} sizes="100vw" />
      </div>

      <div className="wc-canvas lp-container">

        <div className="wc-why" data-wc-reveal>
          <header className="wc-why-heading">
            <h2 id="wc-why-title">
              <span className="wc-kicker">
                <i />
                Why Choose
                <i />
              </span>
              <span className="wc-brand">
                Fixerity<em>?</em>
              </span>
            </h2>
            <p>A smarter, safer, and more convenient way to get home services done.</p>
          </header>
          <ul className="wc-benefits">
            {BENEFITS.map((b, i) => (
              <li key={b.title} className="wc-benefit" style={{ '--wc-i': i } as CSSProperties}>
                <img src={icon(b.icon)} alt="" />
                <div>
                  <h3>{b.title}</h3>
                  <p>
                    {b.lines[0]}
                    <br className="wc-desktop-br" /> {b.lines[1]}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <section className="wc-projects" aria-labelledby="wc-projects-title" data-wc-reveal>
          <header className="wc-projects-heading">
            <img src={icon('roof')} alt="" className="wc-roof" />
            <h2 id="wc-projects-title">
              <i />
              <span>
                Real Projects, <em>Real Results</em>
              </span>
              <i />
            </h2>
            <p>See how Fixerity helps homeowners get the job done.</p>
          </header>
          <div className="wc-gallery" aria-label="Featured home projects" aria-roledescription="carousel">
            <button className="wc-nav wc-prev" type="button" data-wc-prev aria-label="Previous projects" onClick={() => move(-1)} data-testid="home-projects-prev">
              <img src={icon('chevron')} alt="" />
            </button>
            <div className="wc-track" ref={track} data-wc-track tabIndex={0} aria-label="Project cards. Use arrow keys or swipe to browse." onKeyDown={onKey}>
              {order.map((n) => {
                const p = PROJECTS[n]!;
                return (
                  <article key={p.id} className="wc-card" data-wc-card data-project={p.id}>
                    <div className="wc-card-photo">
                      <Image src={`${B}/project-${p.id}.png`} alt={p.alt} width={1774} height={887} sizes="(max-width: 599px) 92vw, (max-width: 1023px) 45vw, (max-width: 1536px) 30vw, 440px" />
                      <h3 className="wc-project-label">
                        <img src={icon(p.icon)} alt="" />
                        {p.title}
                      </h3>
                    </div>
                    <div className="wc-card-footer">
                      <span className="wc-duration">
                        <img src={icon('calendar')} alt="" />
                        Completed in {p.days} days
                      </span>
                      <span className="wc-divider" aria-hidden="true" />
                      <span className="wc-rating">
                        <span className="wc-stars" role="img" aria-label="5 out of 5 stars">
                          {[0, 1, 2, 3, 4].map((s) => (
                            <img key={s} src={icon('rating-star')} alt="" />
                          ))}
                        </span>
                        <span>({p.reviews})</span>
                      </span>
                    </div>
                  </article>
                );
              })}
            </div>
            <button className="wc-nav wc-next" type="button" data-wc-next aria-label="Next projects" onClick={() => move(1)} data-testid="home-projects-next">
              <img src={icon('chevron')} alt="" />
            </button>
            <p className="wc-sr" data-wc-status aria-live="polite">
              {status}
            </p>
          </div>
        </section>
      </div>
    </section>
  );
}

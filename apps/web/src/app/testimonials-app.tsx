'use client';

/* "What Our Users Say" + "Get the Fixerity App", one full-width block
   (design/Fixerity_Testimonials_App_Card_Background_Update).
   All text is live HTML. No app exists yet: the store badges are labels, not links.
   Reviews and portraits are illustrative mockup content passed in by the page. */
import Image from 'next/image';
import { useEffect, useRef, type CSSProperties } from 'react';
import { AppPhones } from './app-phones';
import './testimonials-app.css';

export interface Review {
  image: string;
  quote: string;
  name: string;
  role: string;
}

const BASE = '/home/testimonials-app';

const FEATURES: { icon: string; lines: [string, string] }[] = [
  { icon: 'calendar', lines: ['Track', 'Your Jobs'] },
  { icon: 'bell', lines: ['Get', 'Real-Time Updates'] },
  { icon: 'document', lines: ['Manage', 'Quotes & Bookings'] },
  { icon: 'shield', lines: ['Secure', '& Reliable'] },
];

const STORES = [
  { icon: 'apple', small: 'Download on the', name: 'App Store' },
  { icon: 'google-play', small: 'GET IT ON', name: 'Google Play' },
];

/** entrance timing of one part: delay, duration, rise (all from the kit's ANIMATION_SPEC) */
const r = (delay: number, duration: number, rise = 0): CSSProperties =>
  ({ '--fa-d': `${delay}ms`, '--fa-t': `${duration}ms`, '--fa-y': `${rise}px` }) as CSSProperties;

export function TestimonialsAndApp({ reviews }: { reviews: Review[] }) {
  const root = useRef<HTMLElement>(null);

  // one observer: each of the two rows plays its entrance once, when 15% of it is on screen
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const groups = [...el.querySelectorAll<HTMLElement>('[data-fa-group]')];
    el.classList.add('fa-ready');
    if (!('IntersectionObserver' in window)) {
      groups.forEach((g) => g.classList.add('fa-in'));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          e.target.classList.add('fa-in');
          io.unobserve(e.target);
        }
      },
      { threshold: 0.15 },
    );
    groups.forEach((g) => io.observe(g));
    return () => {
      io.disconnect();
      el.classList.remove('fa-ready');
    };
  }, []);

  return (
    <section className="fa-section" aria-labelledby="fa-testimonial-title" ref={root} data-testid="home-testimonials-app">
      <div className="fa-testimonials lp-container" data-fa-group>
        <header className="fa-heading" data-fa-r style={r(0, 300, 8)}>
          <h2 id="fa-testimonial-title">
            <span className="fa-rule" aria-hidden="true" />
            <img className="fa-quote-icon" src={`${BASE}/icons/quote-bubble.svg`} alt="" />
            <span>
              What Our Users <em>Say</em>
            </span>
            <span className="fa-rule" aria-hidden="true" />
          </h2>
          <p>Real experiences from homeowners who use Fixerity.</p>
        </header>
        <div className="fa-reviews">
          {reviews.map((t, i) => (
            <article className="fa-review" key={t.name} data-fa-r style={r(80 + i * 70, 400, 12)}>
              <Image className="fa-portrait" src={t.image} alt="" width={1254} height={1254} sizes="(max-width: 767px) 110px, (max-width: 1099px) 31vw, 130px" />
              <div className="fa-review-copy">
                <blockquote>“{t.quote}”</blockquote>
                <div className="fa-stars" role="img" aria-label="5 out of 5 stars">
                  {[0, 1, 2, 3, 4].map((n) => (
                    <img key={n} src={`${BASE}/icons/star.svg`} alt="" />
                  ))}
                </div>
                <h3>{t.name}</h3>
                <p>{t.role}</p>
              </div>
              <span className="fa-corner" aria-hidden="true">
                <img src={`${BASE}/icons/quote-mark.svg`} alt="" />
              </span>
            </article>
          ))}
        </div>
      </div>

      <section className="fa-app" aria-labelledby="fa-app-title" data-fa-group>
        {/* art layers, laid out against the full band. The photo is cut to the kit's curved top edge by a mask
            (so the page shows above the curve, whatever its colour there); the kit's white line follows that edge. */}
        <div className="fa-app-art" aria-hidden="true">
          <Image className="fa-app-bg" src={`${BASE}/images/app-background.png`} alt="" width={2172} height={724} sizes="(max-width: 767px) 300vw, 100vw" />
        </div>
        <svg className="fa-app-top-wave" viewBox="0 0 1320 128" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 0Q190 69 350 39Q560 5 900 13Q1150 0 1320 124" fill="none" stroke="#fff" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        </svg>
        <svg className="fa-app-bottom-wave" viewBox="0 0 1320 105" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id="fa-wave-g">
              <stop stopColor="#fff5cd" />
              <stop offset=".75" stopColor="#ffb522" />
              <stop offset="1" stopColor="#ffa00a" />
            </linearGradient>
          </defs>
          <path d="M0 105H1320V8Q960 122 680 88Q320 54 0 105Z" fill="url(#fa-wave-g)" />
          <path d="M555 90Q970 130 1320 42V8Q970 122 680 88Z" fill="#ff9221" opacity=".6" />
          <path d="M480 49Q900 148 1320 8" stroke="#fff" strokeWidth="3" fill="none" />
        </svg>
        <div className="fa-app-inner lp-container">
        <div className="fa-phones" data-fa-r style={r(0, 500, 9)}>
          <AppPhones label="Two Fixerity phones showing the brand and My Jobs screen" />
        </div>
        <div className="fa-app-content">
          <header data-fa-r style={r(100, 350)}>
            <h2 id="fa-app-title">
              Get the <em>Fixerity</em> App
            </h2>
            <p>Manage your home projects anywhere, anytime.</p>
          </header>
          <ul className="fa-features">
            {FEATURES.map((f, i) => (
              <li key={f.icon} data-fa-r style={r(180 + i * 55, 350)}>
                <span className="fa-feature-icon">
                  <img src={`${BASE}/icons/${f.icon}.svg`} alt="" />
                </span>
                <span>
                  {f.lines[0]}
                  <br />
                  {f.lines[1]}
                </span>
              </li>
            ))}
          </ul>
          <div className="fa-stores" data-fa-r style={r(420, 300)}>
            {STORES.map((s) => (
              <span className="fa-store" key={s.name} role="img" aria-label={`${s.name}, coming soon`} title="Coming soon">
                <img src={`${BASE}/icons/${s.icon}.svg`} alt="" />
                <span>
                  <small>{s.small}</small>
                  <strong>{s.name}</strong>
                </span>
              </span>
            ))}
          </div>
        </div>
        </div>
      </section>
    </section>
  );
}

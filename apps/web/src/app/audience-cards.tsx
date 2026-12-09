'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useRef } from 'react';
import { Icon } from '@/components/icons';
import './audience-cards.css';

/*
 * The "For Customers" / "For Tradespeople" cards.
 *
 * Layout: design/Fixerity_Final_Role_Cards_Update (compact ivory/gold cards, text in normal flow,
 * photo behind a curved mask on the right). The buttons are the hero's own button classes and the
 * ticks are the hero's tick icon; only label and destination differ.
 *
 * Motion: one entrance per card, played once (CSS animations started by an IntersectionObserver;
 * no animation library). How it stays safe:
 * - The server renders data-anim="wait": pieces start hidden, but a CSS fallback reveals them
 *   after a few seconds if this script never runs, and <noscript> shows them at once.
 * - On mount the script takes over (data-anim="js") and adds .is-in to a card when 15% of it is
 *   on screen. Side by side, both cards start together and the second follows by 120 ms; stacked,
 *   each card starts by itself.
 * - Keyboard focus entering a card that has not played yet reveals it immediately.
 * - With prefers-reduced-motion nothing is ever hidden or moved (see the CSS).
 * - Hover uses the independent translate / scale properties, so it never fights the entrance.
 */

const A = '/gold/cards';

const CARDS = [
  {
    key: 'customer',
    icon: `${A}/house.png`,
    word: 'Customers',
    sub: 'Get reliable help for your home, fast.',
    points: ['Find trusted, local pros in seconds', 'See clear, locked prices', 'Book your service instantly', 'Your payment is protected (escrow)'],
    cta: 'Join as a Customer',
    href: '/register/customer',
    testid: 'home-register-customer',
    photo: `${A}/customer-home.png`,
    tiles: [
      ['shield', 'Trusted Pros'],
      ['tag', 'Locked Prices'],
      ['bolt', 'Instant Booking'],
    ],
  },
  {
    key: 'shop',
    icon: `${A}/hard-hat.png`,
    word: 'Tradespeople',
    sub: 'Get more jobs and fill your schedule.',
    points: ['Get matched with ready-to-book jobs', 'Set your own hours, prices, and service area', 'Fill empty hours and grow your revenue', 'Pay only when the job is completed'],
    cta: 'Join as a Tradesperson',
    href: '/register/shop',
    testid: 'home-register-shop',
    photo: `${A}/tradesperson-van-tools.png`,
    tiles: [
      ['calendar', 'Flexible Schedule'],
      ['growth', 'Grow Revenue'],
      ['shield', 'Pay Per Job'],
    ],
  },
] as const;

export function AudienceCards() {
  const root = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const cards = [...el.querySelectorAll<HTMLElement>('.ac-card')];
    // from here on the script decides when each card plays; the CSS fallback is switched off
    el.dataset.anim = 'js';
    if (!('IntersectionObserver' in window)) {
      cards.forEach((c) => c.classList.add('is-in', 'is-instant'));
      return;
    }
    let frame = 0;
    const play = (card: HTMLElement, follow: boolean, instant = false) => {
      if (card.classList.contains('is-in')) return;
      if (follow) card.classList.add('is-follow');
      if (instant) card.classList.add('is-instant');
      card.classList.add('is-in');
      io.unobserve(card);
    };
    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.filter((e) => e.isIntersecting).map((e) => e.target as HTMLElement);
        if (!hit.length) return;
        // start on the next frame, once layout has settled
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          const sideBySide = cards.length === 2 && Math.abs(cards[0]!.offsetTop - cards[1]!.offsetTop) < 4;
          if (sideBySide) cards.forEach((c, i) => play(c, i === 1));
          else hit.forEach((c) => play(c, false));
        });
      },
      { threshold: 0.15 },
    );
    cards.forEach((c) => io.observe(c));
    // never keep content hidden from someone tabbing into it
    const onFocus = (e: FocusEvent) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('.ac-card');
      if (card) play(card, false, true);
    };
    el.addEventListener('focusin', onFocus);
    return () => {
      cancelAnimationFrame(frame);
      io.disconnect();
      el.removeEventListener('focusin', onFocus);
    };
  }, []);

  return (
    <section ref={root} className="ac" aria-label="Who Fixerity is for" data-anim="wait">
      <noscript>
        <style>{'.ac .ac-card, .ac .ac-card * { animation: none !important; opacity: 1 !important; }'}</style>
      </noscript>
      <div className="ac-grid">
        {CARDS.map((c) => (
          <article key={c.key} className={`ac-card is-${c.key}`} data-testid={`audience-card-${c.key}`}>
            {/* artwork behind the text: surface, photo behind its curve, small gold wave */}
            <div className="ac-surface" aria-hidden="true" />
            <div className="ac-photo" aria-hidden="true">
              <Image src={c.photo} alt="" fill sizes="(max-width: 600px) 100vw, 320px" />
            </div>
            <div className="ac-wave" aria-hidden="true" />

            <header className="ac-head">
              <span className="ac-icon">
                <img src={c.icon} alt="" width={384} height={384} />
              </span>
              <div>
                <h2>
                  For <span>{c.word}</span>
                </h2>
                <p>{c.sub}</p>
              </div>
            </header>

            <ul className="ac-points">
              {c.points.map((t) => (
                <li key={t}>
                  <Icon name="check" size={20} />
                  <span>{t}</span>
                </li>
              ))}
            </ul>

            <div className="ac-foot">
              <div className="ac-cta">
                <Link href={c.href} className="btn btn-primary btn-lg" data-testid={c.testid}>
                  {c.cta} <Icon name="arrow-right" size={20} />
                </Link>
              </div>
              <ul className="ac-tiles">
                {c.tiles.map(([icon, label]) => (
                  <li key={label}>
                    <img src={`${A}/${icon}.svg`} alt="" width={64} height={64} />
                    <span>{label}</span>
                  </li>
                ))}
              </ul>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

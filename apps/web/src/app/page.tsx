'use client';

import Link from 'next/link';
import { useRef } from 'react';
import { Brand, Icon } from '@/components/icons';
import { SiteHeader } from '@/components/ui';
import { useSession } from '@/lib/hooks';
import { AudienceCards } from './audience-cards';
import { GoldDemo } from './gold-demo';
import { useHomeMotion } from './home-motion';
import { HowItWorks } from './how-it-works';
import { HeroScene, PopularServices, StartSteps } from './steps-services';
import { TestimonialsAndApp, type Review } from './testimonials-app';
import { WhyChooseAndProjects } from './why-projects';
import './home.css';

/*
 * Home page, built from design/Fixerity_Extended_Homepage_Assets, in the gold palette of
 * design/Fixerity_Gold_Landing_Animation_Corrected with its demo in the hero. The projects (now in why-projects.tsx), testimonials and
 * app-store section are mockup content from that design (see its README): verify or replace them
 * before the site is shown to real users. Items with no destination yet are plain text, not links.
 */

const HERO_CHECKS = ['Fast', 'Simple', 'Secure', 'Trusted'];

const TESTIMONIALS: Review[] = [
  { image: '/home/testimonials-app/images/testimonial-emily.png', quote: 'Super easy to use! I got three quotes in minutes and booked the same day.', name: 'Emily R.', role: 'Homeowner' },
  { image: '/home/testimonials-app/images/testimonial-mark.png', quote: 'The AI really understands what I needed and connected me with a great pro.', name: 'Mark T.', role: 'Homeowner' },
  { image: '/home/testimonials-app/images/testimonial-jessica.png', quote: 'Professional, affordable, and secure. I’ll definitely use Fixerity again.', name: 'Jessica L.', role: 'Homeowner' },
];

const FAQ: [string, string][] = [
  [
    'How does Fixerity find the right tradespeople for me?',
    'You describe the job in your own words. Fixerity works out the type of job, then ranks eligible tradespeople in your area by price, past performance, availability and distance, and shows you up to three.',
  ],
  [
    'Is my payment secure?',
    'When you book, a hold is placed on your card — it is not a charge. You are charged only after the job is completed, and the tradesperson is paid after that.',
  ],
  [
    'How much does it cost to use Fixerity?',
    'Creating an account is free. The price you see on a proposal already includes the platform fee, and it comes with a price ceiling that the final invoice cannot exceed without your approval.',
  ],
  [
    'Can I choose my own tradesperson?',
    'Fixerity recommends the best match first and shows you the other candidates alongside it. Nothing is booked until you confirm the proposal, and you can decline it.',
  ],
  [
    'How do I sign up as a tradesperson?',
    'Choose “Join as a Tradesperson”, create your account, and complete onboarding. Once your documents are verified you set your services, prices, hours and service area, and matching starts.',
  ],
];

const FOOTER: { title: string; links: [string, string | null][] }[] = [
  { title: 'Customers', links: [['How It Works', '/#how-it-works'], ['Find a Pro', '/register/customer'], ['Service Categories', '/#services'], ['Help Center', '/#faq']] },
  { title: 'Tradespeople', links: [['Join as a Tradesperson', '/register/shop'], ['Pricing', null], ['Resources', null], ['Success Stories', null]] },
  { title: 'Company', links: [['About Fixerity', null], ['Careers', null], ['Contact Us', null], ['Press', null]] },
  { title: 'Legal', links: [['Terms of Service', null], ['Privacy Policy', null], ['Cookie Policy', null]] },
];

function Checks({ items, className }: { items: string[]; className?: string }) {
  return (
    <ul className={`hp-checks ${className ?? ''}`}>
      {items.map((t) => (
        <li key={t}>
          <Icon name="check" size={20} />
          {t}
        </li>
      ))}
    </ul>
  );
}

export default function Home() {
  const { me } = useSession();
  const role = me?.identity.role;
  const page = useRef<HTMLDivElement>(null);
  useHomeMotion(page);

  return (
    <div className="hp" ref={page}>
      <div className="hp-top">
        {/* header and hero share one band so the wave decoration runs behind both */}
        <div className="hp-heroband">
        <HeroScene />
        <SiteHeader loginTestid="home-login" menu />

        {/* ---------- hero ---------- */}
        <section className="hp-hero hp-wrap">
          <div className="hp-hero-copy">
            <h1 data-testid="page-title" className="hp-hero-title">
              Join <span>Fixerity</span>
            </h1>
            <p className="hp-lead">The AI-powered platform that gets home services booked, priced, and paid in under a minute.</p>
            {role ? (
              <Link href={`/${role}/dashboard`} className="btn btn-primary btn-lg" data-testid="home-dashboard">
                Go to your dashboard <Icon name="arrow-right" size={20} />
              </Link>
            ) : (
              <Link href="/register/customer" className="btn btn-primary btn-lg" data-testid="home-get-started">
                Get started today <Icon name="arrow-right" size={20} />
              </Link>
            )}
            <Checks items={HERO_CHECKS} className="hp-checks-row" />
          </div>
          {/* the six-stage demo of design/Fixerity_Gold_Landing_Animation_Corrected */}
          <div className="hp-hero-demo">
            <GoldDemo />
          </div>
        </section>
        </div>

        {/* ---------- two audiences ---------- */}
        <AudienceCards />

        {/* ---------- 3 simple steps + trust strip (design/Fixerity_Steps_Services_Wind) ---------- */}
        <StartSteps />
      </div>

      {/* ---------- services ---------- */}
      <PopularServices />

      {/* ---------- how it works + the AI assistant (design/Fixerity_How_It_Works_V2_Native_Assets) ---------- */}
      <HowItWorks />

      {/* ---------- why choose + real projects, full width (design/Fixerity_Why_Choose_Projects_FullBleed) ---------- */}
      <WhyChooseAndProjects />

      {/* ---------- testimonials + app band, full width (design/Fixerity_Testimonials_App_Card_Background_Update; mockup content, no app exists yet) ---------- */}
      <TestimonialsAndApp reviews={TESTIMONIALS} />

      {/* ---------- FAQ ---------- */}
      <section className="hp-section hp-wrap" id="faq">
        <h2 className="hp-h2">Frequently Asked Questions</h2>
        <div className="hp-faq">
          <div className="hp-faq-list">
            {FAQ.map(([q, a]) => (
              <details key={q}>
                <summary>
                  {q}
                  <Icon name="chevron-down" size={20} />
                </summary>
                <p>{a}</p>
              </details>
            ))}
          </div>
          <aside className="hp-faq-help">
            <span className="hp-question" aria-hidden="true">
              ?
            </span>
            <h3>Still have questions?</h3>
            <p>Our support team is here to help.</p>
            <span className="btn btn-outline hp-contact" title="Coming soon">
              Contact Support <Icon name="arrow-right" size={18} />
            </span>
          </aside>
        </div>
      </section>

      {/* ---------- closing call to action ---------- */}
      <section className="hp-cta">
        <div className="hp-wrap">
        <div className="hp-cta-band">
          <div>
            <h2>Ready to Get Your Home Project Done?</h2>
            <p>Join thousands of homeowners and tradespeople who trust Fixerity.</p>
          </div>
          <Link href="/register/customer" className="btn hp-cta-btn" data-testid="home-join-today">
            Join Fixerity Today <Icon name="arrow-right" size={20} />
          </Link>
        </div>
        </div>
      </section>

      {/* ---------- footer ---------- */}
      <footer className="hp-footer">
        <div className="hp-wrap hp-footer-grid">
          <div className="hp-footer-brand">
            <Brand />
            <p>The AI-powered platform for home services. Find, book, and manage trusted pros — all in one place.</p>
          </div>
          {FOOTER.map((col) => (
            <nav key={col.title} aria-label={col.title}>
              <h3>{col.title}</h3>
              <ul>
                {col.links.map(([label, href]) => (
                  <li key={label}>{href ? <Link href={href}>{label}</Link> : <span title="Coming soon">{label}</span>}</li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
        <div className="hp-wrap hp-footer-bottom">
          <span>© 2026 Fixerity. All rights reserved.</span>
          <span>English</span>
        </div>
      </footer>
    </div>
  );
}

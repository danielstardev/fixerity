'use client';

import Image from 'next/image';
import { useEffect, useRef } from 'react';
import './how-it-works.css';

/*
 * "How Fixerity Works" + "Meet Your Fixerity AI", from design/Fixerity_How_It_Works_V2_Native_Assets.
 *
 * Everything here is real markup: headings, card text, names, prices, buttons, the speech bubble and the
 * capability list are live text, laid out by the kit's CSS. The only pictures are the kit's standalone
 * artwork (laptop, deck, robot, three portraits) and its vector icons and decorations. The markup is the
 * kit's src/workflow.html, converted to JSX with its classes and data attributes unchanged.
 *
 * Motion is the kit's script (public/fixerity-workflow/workflow.js), with the flow the owner asked for:
 * parts fade and rise in when first seen, the four cards play together, the assistant's speech and list
 * play together, and the scenes repeat while on screen (see the note at the top of that script).
 * "Get Started" and "Book Now" in the cards are drawings of buttons, not controls: nothing here sends a
 * request, books or charges. Without JavaScript the finished section is simply shown.
 */

const B = '/fixerity-workflow';
const REQUEST = 'e.g., Build a deck, remodel kitchen, fix a roof...';
const SPEECH = 'Tell me what you need, and I’ll find the right pro for you.';

const PROS = [
  { avatar: 'avatar-elite', name: 'Elite Builders', rating: '4.9 (128)', quote: '$5,200' },
  { avatar: 'avatar-homepro', name: 'HomePro Services', rating: '4.8 (96)', quote: '$5,480' },
  { avatar: 'avatar-apex', name: 'Apex Renovation', rating: '4.8 (73)', quote: '$5,700' },
] as const;
const DONE = ['Work Completed', 'Confirm & Review', 'Release Payment'];
const FEATURES = ['Understand your request in plain language', 'Find the right local professionals', 'Compare prices and availability', 'Help you book and manage the job', 'Keep everything organized in one place'];

interface WorkflowApi {
  destroy(): void;
}
declare global {
  interface Window {
    FixerityWorkflow?: { mount(root: HTMLElement, opts: { auto: boolean }): WorkflowApi };
  }
}

const icon = (name: string): string => `${B}/icons/${name}.svg`;

function Connector({ id }: { id: string }) {
  return (
    <span className="fw-connector" data-connector={id} aria-hidden="true">
      <i />
      <img src={icon('next-gold')} alt="" />
    </span>
  );
}

function Rating({ value }: { value: string }) {
  return (
    <small>
      <img src={icon('star')} alt="Rating" /> {value}
    </small>
  );
}

export function HowItWorks() {
  const root = useRef<HTMLElement>(null);

  useEffect(() => {
    let api: WorkflowApi | undefined;
    let gone = false;
    const start = (): void => {
      if (gone || api || !root.current || !window.FixerityWorkflow) return;
      api = window.FixerityWorkflow.mount(root.current, { auto: true });
    };
    let script: HTMLScriptElement | null = null;
    if (window.FixerityWorkflow) start();
    else {
      // the script is loaded once for the page
      script = document.querySelector<HTMLScriptElement>('script[data-fixerity-workflow]');
      if (!script) {
        script = document.createElement('script');
        script.src = `${B}/workflow.js`;
        script.defer = true;
        script.dataset.fixerityWorkflow = '';
        document.head.append(script);
      }
      script.addEventListener('load', start);
    }
    return () => {
      gone = true;
      script?.removeEventListener('load', start);
      api?.destroy();
    };
  }, []);

  return (
    <section ref={root} className="fw-workflow" id="how-it-works" aria-labelledby="fw-title" data-fw-workflow data-testid="home-how-it-works">
      <div className="fw-surface lp-container">
        <header className="fw-heading">
          <h2 id="fw-title">
            <span className="fw-heading-line" />
            <span>
              How Fixerity <em>Works</em>
            </span>
            <span className="fw-heading-line" />
          </h2>
          <p>A smarter, faster way to get home services done.</p>
        </header>

        <ol className="fw-steps">
          <li className="fw-step fw-step-one" data-scene="one">
            <span className="fw-number">
              <span>1</span>
            </span>
            <header className="fw-card-copy">
              <h3>Tell Us What You Need</h3>
              <p>
                Describe your project in
                <br className="fw-desktop-break" /> plain words.
              </p>
            </header>
            <div className="fw-card-art fw-laptop-scene" aria-label="Example of writing a service request">
              <Image className="fw-laptop-photo" src={`${B}/images/laptop-blank.png`} alt="" fill sizes="(max-width: 760px) 340px, 420px" />
              <div className="fw-screen">
                <div className="fw-screen-brand">
                  <img src={icon('fixerity-mark')} alt="" />
                  Fixerity
                </div>
                <div className="fw-screen-field">
                  <span className="fw-sr">{REQUEST}</span>
                  <span data-type="request" aria-hidden="true">
                    {REQUEST}
                  </span>
                  <span className="fw-caret" data-caret="request" aria-hidden="true" />
                </div>
                <span className="fw-mock-button fw-get-started">
                  Get Started <img src={icon('arrow-right')} alt="" />
                </span>
              </div>
            </div>
            <Connector id="one" />
          </li>

          <li className="fw-step fw-step-two" data-scene="two">
            <span className="fw-number">
              <span>2</span>
            </span>
            <header className="fw-card-copy">
              <h3>Get Matched</h3>
              <p>
                Our AI finds up to 3
                <br className="fw-desktop-break" /> qualified pros for you.
              </p>
            </header>
            <div className="fw-card-art fw-matching-scene">
              <div className="fw-network" aria-hidden="true" />
              <div className="fw-match-label">
                <img src={icon('fixerity-mark')} alt="" />
                <span>AI Matching...</span>
                <i className="fw-sheen" />
              </div>
              <div className="fw-match-list">
                {PROS.map((pro) => (
                  <div key={pro.name} className="fw-match-row" data-match-row>
                    <img className="fw-avatar" src={`${B}/images/${pro.avatar}.png`} alt="" />
                    <div>
                      <strong>{pro.name}</strong>
                      <Rating value={pro.rating} />
                    </div>
                    <img className="fw-match-check" src={icon('check-mark')} alt="" />
                  </div>
                ))}
              </div>
            </div>
            <Connector id="two" />
          </li>

          <li className="fw-step fw-step-three" data-scene="three">
            <span className="fw-number">
              <span>3</span>
            </span>
            <header className="fw-card-copy">
              <h3>Compare &amp; Book</h3>
              <p>
                Review quotes, ratings, and
                <br className="fw-desktop-break" /> availability, then book.
              </p>
            </header>
            <div className="fw-card-art fw-compare-scene">
              <div className="fw-compare-list">
                {PROS.map((pro, i) => (
                  <div key={pro.name} className={i === 0 ? 'fw-quote-row fw-top-quote' : 'fw-quote-row'}>
                    <img className="fw-avatar" src={`${B}/images/${pro.avatar}.png`} alt="" />
                    <div>
                      <strong>{pro.name}</strong>
                      <Rating value={pro.rating} />
                    </div>
                    <b>{pro.quote}</b>
                    {i === 0 && <i className="fw-sheen" />}
                  </div>
                ))}
              </div>
              <span className="fw-mock-button fw-book" data-book>
                Book Now <img src={icon('arrow-right')} alt="" />
              </span>
              <img className="fw-mouse" data-mouse src={icon('cursor')} alt="" aria-hidden="true" />
              <span className="fw-ripple" data-ripple aria-hidden="true" />
            </div>
            <Connector id="three" />
          </li>

          <li className="fw-step fw-step-four" data-scene="four">
            <span className="fw-number">
              <span>4</span>
            </span>
            <header className="fw-card-copy">
              <h3>Job Done</h3>
              <p>
                Track progress, confirm
                <br className="fw-desktop-break" /> completion, and release
                <br className="fw-desktop-break" /> payment securely.
              </p>
            </header>
            <div className="fw-card-art fw-completion-scene">
              <Image className="fw-deck-photo" src={`${B}/images/deck.png`} alt="Timber pergola and completed deck" fill sizes="(max-width: 760px) 340px, 400px" />
              <div className="fw-completed" data-completed>
                <h4 data-done-header>
                  <img src={icon('check-green')} alt="" />
                  Job Completed
                </h4>
                <ul>
                  {DONE.map((row) => (
                    <li key={row} data-done-row>
                      <img src={icon('check-square')} alt="" />
                      {row}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </li>
        </ol>

        <div className="fw-assistant">
          <div className="fw-assistant-character" data-scene="robot">
            <div className="fw-robot-space">
              <Image className="fw-robot" src={`${B}/images/fixerity-robot.png`} alt="Gold and white Fixerity AI robot" fill sizes="(max-width: 760px) 420px, 660px" />
              <span className="fw-robot-shine" aria-hidden="true" />
            </div>
            <div className="fw-bubble" data-bubble>
              <h3 data-greeting>
                Hi! I’m your <em>Fixerity AI.</em>
              </h3>
              <p>
                <span className="fw-sr">{SPEECH}</span>
                <span data-type="robot" aria-hidden="true">
                  {SPEECH}
                </span>
                <span className="fw-caret" data-caret="robot" aria-hidden="true" />
              </p>
            </div>
          </div>
          <div className="fw-assistant-copy" data-scene="features">
            <h2>
              Meet Your <em>Fixerity AI</em>
            </h2>
            <p>Your personal home service assistant.</p>
            <ul>
              {FEATURES.map((f) => (
                <li key={f} data-feature>
                  <img src={icon('check-gold')} alt="" />
                  {f}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
      {/* full-width decoration: laid out against the band, not the content rail */}
      <img className="fw-waves" src={`${B}/decor/gold-waves.svg`} alt="" aria-hidden="true" />
    </section>
  );
}

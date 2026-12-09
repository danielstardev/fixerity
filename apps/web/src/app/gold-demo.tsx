'use client';

import Image from 'next/image';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import './gold-demo.css';

/*
 * The landing-page demo. Stages and timing: design/Fixerity_Gold_Landing_Animation_Corrected.
 * Panel look and the two layouts: design/Fixerity_Gold_Hero_Responsive_Update.
 * Panel outline and robot halo: design/Fixerity_Outline_Only_Source_Corrected.
 *
 * - Everything is live HTML and SVG: real cards and text that move and change in place. The
 *   reference pictures in the kits are not used as backgrounds.
 * - It is an illustration. Nothing here calls the booking or payment API, and the real controls
 *   (the step dots) sit outside the picture.
 * - The clock stops while the demo is off screen or the tab is hidden.
 * - There are two layouts, not one layout shrunk: a wide panel (agent on the left, shops on the
 *   right) and a narrow one for phones (request and agent in a row, shops full width below, the
 *   links running down a side rail). Each is drawn on its own grid and fitted to the column, and
 *   the link paths are computed from that layout's card positions.
 */

/**
 * The one timeline: [time in ms, stage 1-7, phase inside the stage].
 * Stage 1 is the cinematic entrance: 0-2.5 s the scene assembles (CSS delays inside the stage, see
 * gold-demo.css), 2.5-3.5 s it holds still, 3.5-4.2 s it hands off to stage 2. That is 1.2 s more
 * than before, so the later cues moved by 1.2 s and the loop is 21.2 s; stages 2-6 are as long as
 * they were.
 */
const CUES: readonly (readonly [number, number, number])[] = [
  [0, 1, 0], // frame (first time only), badge, heading, portrait, bubble, words, waveform
  [3500, 1, 1], // handoff: portrait and heading 1 fade, the bubble moves to the agent, heading 2 and the agent fade in
  [4200, 2, 0], // shop cards appear, links draw, particles go out
  [7200, 3, 0], // cards answer in place, particles come back
  [10200, 4, 0], // eligible quotes move into the ranked list
  [13200, 5, 0], // the chosen card expands with the job details
  [14500, 5, 1], // the pointer moves to the button
  [15400, 5, 2], // the pointer presses it
  [16200, 6, 0], // confirmation, only after that approval
  [20200, 7, 0], // gold wave covers the canvas and the loop restarts
];
const LOOP = 21200;

const STEPS: { title: string; text: string }[] = [
  { title: 'Describe Your Project', text: 'Tell your AI agent what you need in plain words.' },
  { title: 'Your AI Agent Gets to Work', text: 'Your agent understands your request and contacts qualified shop agents.' },
  { title: 'Shops Respond with Quotes', text: 'Qualified tradespeople review your request and send their best offers.' },
  { title: 'See Your Top Matches', text: 'Get a ranked list based on price, time to finish, and star ratings.' },
  { title: 'You Approve and Confirm', text: 'Choose the best match and approve the job. Nothing is booked before you do.' },
  { title: 'Job Booked. You’re All Set!', text: 'The job is confirmed for today and your payment is protected.' },
];

interface Shop {
  dist: string;
  result: string;
  ok: boolean;
  rank?: number;
  when?: string;
  rating?: string;
  price?: string;
}
/* the quote-to-distance pairs of the kit: 0.8 mi $365, 1.2 mi $320, 2.0 mi booked up, 2.6 mi $345, 3.1 mi outside its area */
const SHOPS: Shop[] = [
  { dist: '0.8 mi', result: 'Quoted $365', ok: true, rank: 3, when: 'Tomorrow 9 AM', rating: '4.9', price: '$365' },
  { dist: '1.2 mi', result: 'Quoted $320', ok: true, rank: 1, when: 'Done by 2 PM', rating: '4.9', price: '$320' },
  { dist: '2.0 mi', result: 'Booked up today', ok: false },
  { dist: '2.6 mi', result: 'Quoted $345', ok: true, rank: 2, when: 'Done by 4 PM', rating: '4.8', price: '$345' },
  { dist: '3.1 mi', result: 'Outside its area', ok: false },
];

/** Where everything sits, in the layout's own pixels. CSS reads these as custom properties. */
interface Layout {
  W: number;
  H: number;
  radius: number;
  /** how large the outline artwork is drawn (1 = its own pixels); its corner then matches `radius` */
  outline: number;
  fs: number;
  head: [x: number, y: number, badge: number, title: number, sub: number];
  photoW: number;
  photo1: [x: number, y: number, scale: number];
  photo6: [x: number, y: number, scale: number];
  /** the voice card: above the customer in stage 1, above the agent from stage 2 */
  bubble1: [x: number, y: number, scale: number];
  bubble2: [x: number, y: number, scale: number];
  bubbleW: number;
  /** where the card's tail sits along its lower edge, in each of those two places */
  tail: [stage1: number, stage2: number];
  agent: [left: number, top: number, width: number, robot: number, halo: number];
  status: [left: number, top: number, width: number];
  shop: [x: number, y0: number, pitch: number, w: number, h: number];
  /** narrow layout: the x of the rail the links run down beside the cards */
  rail?: number;
  panel: [x: number, y: number, w: number, h: number];
  row: [x: number, y0: number, pitch: number, w: number, h: number];
  note: [x: number, y: number, w: number];
  pick: [x: number, y: number, w: number, h: number];
  details: [x: number, y: number, gap: number, fs: number];
  confirm: [x: number, y: number, w: number, h: number];
  cursor: [x: number, y: number];
  done: [x: number, y: number, w: number];
  floor: number;
}
const WIDE: Layout = {
  W: 720,
  H: 600,
  radius: 56,
  outline: 0.42,
  fs: 15,
  head: [44, 26, 46, 24, 15.5],
  photoW: 660,
  photo1: [-70, 270, 1],
  photo6: [30, 270, 0.92],
  bubble1: [48, 167, 1],
  bubble2: [55, 96, 1],
  bubbleW: 270,
  tail: [135, 135],
  agent: [96, 222, 188, 140, 196],
  status: [40, 462, 300],
  shop: [396, 122, 78, 290, 64],
  panel: [56, 108, 608, 318],
  row: [76, 160, 82, 568, 70],
  note: [80, 442, 560],
  pick: [76, 116, 568, 76],
  details: [150, 220, 16, 16],
  confirm: [190, 366, 340, 56],
  cursor: [470, 392],
  done: [200, 108, 320],
  floor: 100,
};
const NARROW: Layout = {
  W: 320,
  H: 710,
  radius: 30,
  outline: 0.22,
  fs: 14,
  head: [18, 16, 32, 17, 13],
  photoW: 420,
  photo1: [-64, 500, 1.3],
  photo6: [-64, 500, 1],
  bubble1: [10, 328, 1],
  bubble2: [32, 98, 1],
  bubbleW: 256,
  tail: [72, 128],
  agent: [100, 212, 120, 84, 112],
  status: [20, 338, 280],
  shop: [12, 378, 56, 276, 48],
  rail: 304,
  panel: [8, 156, 304, 290],
  row: [18, 202, 76, 284, 64],
  note: [20, 456, 280],
  pick: [18, 160, 284, 68],
  details: [22, 250, 14, 14],
  confirm: [30, 374, 260, 52],
  cursor: [228, 398],
  done: [20, 156, 280],
  floor: 56,
};
/** below this column width the narrow layout is used (and is never drawn wider than NARROW_MAX) */
const WIDE_FROM = 540;
const NARROW_MAX = 380;

const shopY = (L: Layout, i: number): number => L.shop[1] + i * L.shop[2];
/**
 * The connection node: the 3 o'clock point of the halo ring. The ring is a circle of diameter
 * agent[4] centred on the robot picture's box (which is 115 x 128), so its centre and right edge
 * follow from the same numbers the page is laid out with; the node element itself is a child of
 * the ring at left 100% / top 50%, and the five links and their particles start from this point.
 */
function nodeOf(L: Layout): [x: number, y: number] {
  const [left, top, width, robot, halo] = L.agent;
  return [left + width / 2 + halo / 2, top + (robot * 128) / 115 / 2];
}
/** the link from the node to shop card `i`: to the card's left-edge midpoint, or on the narrow layout down the rail to its right edge */
function linkPath(L: Layout, i: number): string {
  const [ox, oy] = nodeOf(L);
  const y = shopY(L, i) + L.shop[4] / 2;
  const f = (n: number): string => String(Math.round(n * 100) / 100);
  if (L.rail === undefined) {
    const x = L.shop[0];
    const bend = (x - ox) * 0.45;
    return `M${f(ox)} ${f(oy)} C ${f(ox + bend)} ${f(oy)} ${f(x - bend)} ${f(y)} ${f(x)} ${f(y)}`;
  }
  // narrow: the shops are below the agent, so the link leaves the node sideways, turns down the
  // rail beside the cards and comes in to the card's right edge
  const rail = L.rail;
  const edge = L.shop[0] + L.shop[3];
  const turn = Math.min(oy + 46, y - 12);
  return `M${f(ox)} ${f(oy)} C ${f(ox + (rail - ox) * 0.7)} ${f(oy)} ${rail} ${f(oy + 8)} ${rail} ${f(turn)} L${rail} ${f(y - 8)} Q${rail} ${f(y)} ${rail - 8} ${f(y)} L${edge} ${f(y)}`;
}
const px = (n: number): string => `${n}px`;
function layoutVars(L: Layout): Record<string, string> {
  return {
    '--W': px(L.W),
    '--H': px(L.H),
    '--radius': px(L.radius),
    '--os': String(L.outline),
    '--fs': px(L.fs),
    '--hx': px(L.head[0]),
    '--hy': px(L.head[1]),
    '--hb': px(L.head[2]),
    '--ht': px(L.head[3]),
    '--hs': px(L.head[4]),
    '--pw': px(L.photoW),
    '--p1': `translate(${L.photo1[0]}px, ${L.photo1[1]}px) scale(${L.photo1[2]})`,
    '--p1-in': `translate(${L.photo1[0]}px, ${L.photo1[1] + 18}px) scale(${L.photo1[2] * 0.985})`,
    '--p6': `translate(${L.photo6[0]}px, ${L.photo6[1]}px) scale(${L.photo6[2]})`,
    '--b1': `translate(${L.bubble1[0]}px, ${L.bubble1[1]}px) scale(${L.bubble1[2]})`,
    '--b1-out': `translate(${L.bubble1[0]}px, ${L.bubble1[1] + 8}px) scale(${L.bubble1[2] * 0.97})`,
    '--b2': `translate(${L.bubble2[0]}px, ${L.bubble2[1]}px) scale(${L.bubble2[2]})`,
    '--b2-out': `translate(${L.bubble2[0]}px, ${L.bubble2[1]}px) scale(${L.bubble2[2] * 0.92})`,
    '--bw': px(L.bubbleW),
    '--tail1': px(L.tail[0]),
    '--tail2': px(L.tail[1]),
    '--ax': px(L.agent[0]),
    '--ay': px(L.agent[1]),
    '--aw': px(L.agent[2]),
    '--robot': px(L.agent[3]),
    '--halo': px(L.agent[4]),
    '--stx': px(L.status[0]),
    '--sty': px(L.status[1]),
    '--stw': px(L.status[2]),
    '--sx': px(L.shop[0]),
    '--sw': px(L.shop[3]),
    '--sh': px(L.shop[4]),
    '--panel-x': px(L.panel[0]),
    '--panel-y': px(L.panel[1]),
    '--panel-w': px(L.panel[2]),
    '--panel-h': px(L.panel[3]),
    '--rx': px(L.row[0]),
    '--rw': px(L.row[3]),
    '--rh': px(L.row[4]),
    '--nx': px(L.note[0]),
    '--ny': px(L.note[1]),
    '--nw': px(L.note[2]),
    '--kx': px(L.pick[0]),
    '--ky': px(L.pick[1]),
    '--kw': px(L.pick[2]),
    '--kh': px(L.pick[3]),
    '--dx': px(L.details[0]),
    '--dy': px(L.details[1]),
    '--dgap': px(L.details[2]),
    '--dfs': px(L.details[3]),
    '--cx': px(L.confirm[0]),
    '--cy': px(L.confirm[1]),
    '--cw': px(L.confirm[2]),
    '--ch': px(L.confirm[3]),
    '--mx': px(L.cursor[0]),
    '--my': px(L.cursor[1]),
    '--mx0': px(L.W - 30),
    '--my0': px(L.H - 34),
    '--qx': px(L.done[0]),
    '--qy': px(L.done[1]),
    '--qw': px(L.done[2]),
    '--floor': px(L.floor),
  };
}

/* the waveform inside the voice card: 24 bars, 3 px wide, 4-18 px tall, fixed (no randomness) */
const VOICE_BARS = [5, 8, 12, 7, 15, 10, 18, 9, 13, 6, 16, 11, 18, 8, 14, 6, 12, 9, 17, 10, 7, 13, 8, 5];

/* line icons of the first kit (64 grid) */
const ICONS = {
  mic: 'M25 17a7 7 0 0 1 14 0v16a7 7 0 0 1-14 0ZM18 29v4a14 14 0 0 0 28 0v-4M32 47v9M24 56h16',
  wrench: 'M42 8a15 15 0 0 0-17 19L9 43a8 8 0 0 0 12 12l16-16A15 15 0 0 0 55 21L44 31l-11-11Z',
  check: 'M14 32l12 12 25-26',
  document: 'M15 7h24l10 10v40H15ZM39 7v12h10M23 30h18M23 40h18',
  calendar: 'M16 15h32a6 6 0 0 1 6 6v28a6 6 0 0 1-6 6H16a6 6 0 0 1-6-6V21a6 6 0 0 1 6-6ZM10 26h44M21 9v12M43 9v12M22 37h4m12 0h4m-20 9h4',
  shield: 'M32 7l21 8v17c0 12-10 20-21 25C21 52 11 44 11 32V15Z M22 32l7 7 14-15',
  pin: 'M49 25c0 14-17 30-17 30S15 39 15 25a17 17 0 1 1 34 0ZM38 25a6 6 0 1 1-12 0a6 6 0 0 1 12 0Z',
  star: 'M32 5l8 17 19 3-14 13 3 19-16-9-17 9 3-19L5 25l19-3Z',
} as const;
function Gi({ name, size = 18, fill }: { name: keyof typeof ICONS; size?: number; fill?: boolean }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} fill={fill ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

export function GoldDemo() {
  const root = useRef<HTMLDivElement>(null);
  const [cue, setCue] = useState(0);
  // bumped whenever the visitor jumps or replays: restarts the clock and every running animation
  const [run, setRun] = useState(0);
  const [seen, setSeen] = useState(false);
  const [tabHidden, setTabHidden] = useState(false);
  // which layout fits the column, and how much it is enlarged or reduced to fill it
  const [fit, setFit] = useState<{ narrow: boolean; k: number } | null>(null);
  const playing = seen && !tabHidden;
  // Stage 1 always assembles from a hidden opening state ("stage 0"): the canvas is drawn in it and
  // switched to stage 1 two frames later, once the demo is on screen and its pictures are decoded,
  // so every element eases in from a defined place. That applies to the first appearance and to a
  // replay; a jump to any other stage shows that stage at once. `introRun` is the run that plays
  // the entrance, `entered` the canvas that has made the switch, and `shownOnce` keeps the frame
  // visible after its single fade-in.
  const [introRun, setIntroRun] = useState(0);
  const [entered, setEntered] = useState<string | null>(null);
  const [shownOnce, setShownOnce] = useState(false);
  const canvasKey = `${run}-${fit?.narrow ? 'n' : 'w'}`;
  const needsIntro = !shownOnce || introRun === run;
  const live = fit !== null && (!needsIntro || entered === canvasKey);
  useEffect(() => {
    if (!fit || !seen || !needsIntro || entered === canvasKey) return;
    let off = false;
    let frame = 0;
    const pictures = Array.from(root.current?.querySelectorAll<HTMLImageElement>('.gd-canvas img') ?? []);
    const outline = new window.Image();
    outline.src = '/gold/component-outline.png';
    const decoded = Promise.all([...pictures, outline].map((img) => img.decode().catch(() => undefined)));
    // never wait long for a slow picture: the entrance then simply starts without it
    const limit = new Promise((done) => window.setTimeout(done, 1500));
    void Promise.race([decoded, limit]).then(() => {
      if (off) return;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          setEntered(canvasKey);
          setShownOnce(true);
        });
      });
    });
    return () => {
      off = true;
      cancelAnimationFrame(frame);
    };
  }, [fit, seen, needsIntro, entered, canvasKey]);

  // the clock: `base` is the time already played when the current wait began
  const base = useRef(0);
  // set by a jump or replay; taken up when the clock next starts, after the old wait has been closed
  const jump = useRef<number | null>(null);
  useEffect(() => {
    if (jump.current !== null) {
      base.current = jump.current;
      jump.current = null;
    }
    if (!playing || !live) return;
    const since = performance.now();
    const next = (cue + 1) % CUES.length;
    const target = next === 0 ? LOOP : CUES[next]![0];
    let fired = false;
    const id = window.setTimeout(
      () => {
        fired = true;
        base.current = next === 0 ? 0 : target;
        setCue(next);
      },
      Math.max(0, target - base.current),
    );
    return () => {
      window.clearTimeout(id);
      if (!fired) base.current += performance.now() - since;
    };
  }, [playing, live, cue, run]);

  // run only while the demo is on screen and the tab is visible
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const onVisibility = (): void => setTabHidden(document.hidden);
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return () => document.removeEventListener('visibilitychange', onVisibility);
    }
    const io = new IntersectionObserver((entries) => setSeen(entries.some((e) => e.isIntersecting)), { threshold: 0.2 });
    io.observe(el);
    return () => {
      io.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // choose the layout from the room the column gives, then fit that layout to it
  useEffect(() => {
    const host = root.current?.parentElement;
    if (!host) return;
    const measure = (): void => {
      const room = host.clientWidth;
      if (room <= 0) return;
      const narrow = room < WIDE_FROM;
      const k = Math.min(room, narrow ? NARROW_MAX : WIDE.W) / (narrow ? NARROW.W : WIDE.W);
      setFit((was) => (was && was.narrow === narrow && Math.abs(was.k - k) < 0.002 ? was : { narrow, k }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  const goTo = useCallback(
    (stage: number): void => {
      const i = CUES.findIndex(([, st, p]) => st === stage && p === 0);
      if (i < 0) return;
      jump.current = CUES[i]![0];
      setCue(i);
      // a new run: the old canvas, with every transition and animation still in flight, is discarded
      setRun(run + 1);
      if (stage === 1) setIntroRun(run + 1);
    },
    [run],
  );

  const [, stage, phase] = CUES[cue]!;
  const shown = stage === 1 && phase === 1 ? 2 : Math.min(stage, 6);
  const L = fit?.narrow ? NARROW : WIDE;
  const links = SHOPS.map((_, i) => linkPath(L, i));
  const width = fit ? px(Math.round(L.W * fit.k * 100) / 100) : undefined;
  const frameStyle = (fit ? { ...layoutVars(L), '--gd-k': String(fit.k), width } : {}) as CSSProperties;
  // what the picture shows: the hidden opening state until it has entered
  const s = live ? stage : 0;

  return (
    <div className={`gd${shownOnce ? ' is-in' : ''}`} ref={root} data-layout={fit ? (fit.narrow ? 'narrow' : 'wide') : undefined} data-testid="gold-demo">
      <div className="gd-frame" style={frameStyle}>
        {/* the picture: decorative for assistive technology, described by the list below */}
        {fit && (
        <div key={canvasKey} className="gd-canvas" data-s={s} data-p={live ? phase : 0} data-run={playing ? 1 : 0} aria-hidden="true">
          {/* panel decoration (second kit): corner at the top right, wave along the bottom, clipped to the panel */}
          <img className="gd-corner" src="/gold/panel-corner-top.svg" alt="" />
          <img className="gd-floor" src="/gold/panel-wave-bottom.svg" alt="" />

          {/* step heading: one per stage, cross-faded */}
          {STEPS.map((step, i) => (
            <div key={step.title} className={`gd-head${live && shown === i + 1 && stage !== 7 ? ' is-on' : ''}`}>
              <b>{i + 1}</b>
              <div>
                <strong>{step.title}</strong>
                <span>{step.text}</span>
              </div>
            </div>
          ))}

          {/* stages 1 and 6: the customer and the tradesperson (the same photo both times) */}
          <div className="gd-photo">
            <Image src="/home/hero-people.png" alt="" width={1774} height={887} priority sizes="(max-width: 760px) 130vw, 760px" />
          </div>

          {/* the customer's voice request: one card for both frames. It appears above the customer,
              then moves above the agent; it stays the customer's words throughout. The waveform is part
              of the card and settles when the "speech" ends. Nothing here uses a microphone. */}
          <div className="gd-bubble">
            <span className="gd-mic">
              <Gi name="mic" size={17} />
            </span>
            <div className="gd-say">
              <small>
                <span className="is-1">Your voice request</span>
                <span className="is-2">Customer voice request</span>
              </small>
              <p>
                <span className="gd-w" style={{ '--w': 0 } as CSSProperties}>
                  Furnace out,
                </span>{' '}
                <span className="gd-w" style={{ '--w': 1 } as CSSProperties}>
                  Fremont,
                </span>{' '}
                <span className="gd-w" style={{ '--w': 2 } as CSSProperties}>
                  today.
                </span>
              </p>
            </div>
            <div className="gd-voice">
              {VOICE_BARS.map((h, i) => (
                <i key={i} style={{ '--h': px(h), '--beat': `${[150, 170, 190][i % 3]}ms`, '--vd': `${(i % 6) * 24}ms` } as CSSProperties} />
              ))}
            </div>
            <span className="gd-tail" />
          </div>

          {/* stages 2 and 3: the customer's agent. The robot is the first kit's artwork, moved only as
              a whole; the glow and the halo are separate layers behind it. */}
          <div className="gd-agent">
            <div className="gd-bot">
              <span className="gd-bot-glow" />
              {/* the ring's own box: its edge is the centre of the luminous stroke, so the node at
                  left 100% / top 50% sits exactly on the 3 o'clock point of the halo */}
              <span className="gd-ring">
                <img className="gd-bot-halo" src="/gold/robot-outline.svg" alt="" />
                <i className="gd-node" />
              </span>
              <img className="gd-bot-art" src="/gold/ai-robot.png" alt="" width={115} height={128} />
            </div>
            <em>Your agent</em>
          </div>
          <div className="gd-agent-status">
            <span className="is-a">
              <i className="gd-spin" />
              Contacting 5 shop agents…
            </span>
            <span className="is-b">
              <Gi name="check" size={14} />3 quotes are back
            </span>
          </div>

          {/* dotted links from the agent to each shop, revealed along their length */}
          <svg className="gd-links" viewBox={`0 0 ${L.W} ${L.H}`} width={L.W} height={L.H}>
            {links.map((d, i) => (
              <g key={i} style={{ '--i': i } as CSSProperties}>
                <mask id={`gd-m${i}`} maskUnits="userSpaceOnUse" x="0" y="0" width={L.W} height={L.H}>
                  <path className="gd-link-draw" d={d} pathLength={1} />
                </mask>
                <path className="gd-link" d={d} mask={`url(#gd-m${i})`} />
                <circle className="gd-link-end" cx={L.rail === undefined ? L.shop[0] : L.shop[0] + L.shop[3]} cy={shopY(L, i) + L.shop[4] / 2} r="4" />
              </g>
            ))}
          </svg>
          {/* gold particles that travel along those links */}
          {SHOPS.map((s, i) => (
            <i key={`d${i}`} className={`gd-dot${s.ok ? '' : ' is-no'}`} style={{ '--i': i, offsetPath: `path('${links[i]}')` } as CSSProperties} />
          ))}

          {/* stage 4: the ranked list the quotes move into */}
          <div className="gd-panel">
            <strong>Ranked for you</strong>
            <span>Price · finish time · rating</span>
          </div>
          <p className="gd-note">3 of 5 shops can take the job. One is booked up, one is outside its area.</p>

          {/* the shop cards: the same five elements from stage 2 to stage 5 */}
          {SHOPS.map((s, i) => (
            <div
              key={s.dist}
              className={`gd-card${s.ok ? '' : ' is-no'}${s.rank === 1 ? ' is-pick' : ''}`}
              style={{ '--i': i, '--r': (s.rank ?? 1) - 1, '--sy': px(shopY(L, i)), '--ry': px(L.row[1] + ((s.rank ?? 1) - 1) * L.row[2]) } as CSSProperties}
            >
              <div className="gd-shop">
                <span className="gd-ico">
                  <Gi name="wrench" size={20} />
                </span>
                <div>
                  <b>
                    Shop agent <small>· {s.dist}</small>
                  </b>
                  <span className="gd-status">
                    <span className="is-reading">Reading the brief…</span>
                    <span className={`is-result${s.ok ? ' is-quote' : ''}`}>{s.result}</span>
                  </span>
                </div>
                <span className="gd-busy">
                  <i />
                  <i />
                  <i />
                </span>
              </div>
              {s.ok && (
                <div className="gd-rank">
                  <span className="gd-num">{s.rank}</span>
                  <div>
                    <b>{s.when}</b>
                    <span>
                      <Gi name="star" size={13} fill /> {s.rating} · Heating &amp; air
                    </span>
                  </div>
                  <strong>{s.price}</strong>
                </div>
              )}
              {s.rank === 1 && (
                <span className="gd-picked">
                  <Gi name="check" size={16} />
                </span>
              )}
            </div>
          ))}

          {/* stage 5: what the customer approves */}
          <ul className="gd-details">
            <li style={{ '--i': 0 } as CSSProperties}>
              <Gi name="document" size={21} /> Job details &amp; price
            </li>
            <li style={{ '--i': 1 } as CSSProperties}>
              <Gi name="calendar" size={21} /> Scheduled for today by 2 PM
            </li>
            <li style={{ '--i': 2 } as CSSProperties}>
              <Gi name="shield" size={21} /> Payment protected until the job is done
            </li>
          </ul>
          {/* a picture of a button inside the illustration, not a control */}
          <div className="gd-confirm">
            <Gi name="check" size={20} /> Confirm and Book
            <span className="gd-burst" />
          </div>
          <svg className="gd-cursor" viewBox="0 0 24 24" width="30" height="30">
            <path d="M5 3l14 8-6 2 4 7-3 1.6-4-7-5 4Z" fill="#101010" stroke="#fff" strokeWidth="1.4" strokeLinejoin="round" />
          </svg>

          {/* stage 6: shown only after the approval above */}
          <div className="gd-done">
            <span className="gd-done-mark">
              <Gi name="check" size={26} />
            </span>
            <strong>Job Confirmed!</strong>
            <ul>
              <li>
                <Gi name="calendar" size={19} /> Today by 2 PM
              </li>
              <li>
                <Gi name="shield" size={19} /> Payment protected
              </li>
              <li>
                <Gi name="pin" size={19} /> Your pro is 1.2 mi away
              </li>
            </ul>
          </div>

          {/* stage 7: the gold wave that resets the loop */}
          <div className="gd-sweep">
            <img src="/gold/brand-mark.svg" alt="" width={76} height={76} />
          </div>
        </div>
        )}
        {/* the panel outline (design/Fixerity_Outline_Only_Source_Corrected): the kit artwork laid over the
            panel edge as a nine-slice frame, its glow free to spill outside; it never takes a click */}
        {fit && <div className="gd-outline" aria-hidden="true" />}
      </div>

      {/* real controls, outside the picture */}
      <div className="gd-bar" style={width ? { width } : undefined}>
        <div className="gd-dots" role="group" aria-label="Demo steps">
          {STEPS.map((s, i) => (
            <button key={s.title} type="button" className={shown === i + 1 ? 'is-on' : undefined} aria-label={`Step ${i + 1}: ${s.title}`} aria-current={shown === i + 1 ? 'step' : undefined} onClick={() => goTo(i + 1)} data-testid={`gold-demo-step-${i + 1}`} />
          ))}
        </div>
      </div>

      {/* the same story in words */}
      <ol className="gd-sr">
        {STEPS.map((s) => (
          <li key={s.title}>
            {s.title}. {s.text}
          </li>
        ))}
        <li>This is an illustration: no booking or payment is made.</li>
      </ol>
    </div>
  );
}

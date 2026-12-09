/* Native components: animate the real HTML nodes, never screenshot crops.
   From design/Fixerity_How_It_Works_V2_Native_Assets (src/workflow.js). The effects are the kit's; the flow is the
   one the owner asked for on 2026-12-06, which differs from the kit's single 17.6 s play-once timeline:
   - each part fades and rises into place the first time it is seen (class fw-shown, styled in the page CSS);
   - every scene starts when its own element is on screen, at every width, so the four step cards play together;
   - the assistant speaks faster, and its capability list starts with the speech and arrives quickly;
   - scenes repeat: every CYCLE seconds a scene on screen plays again, then rests on the finished state; a scene
     that leaves the screen stops on the finished state and starts afresh when it returns;
   - the cursor in card 3 never vanishes: at the start of each round it glides away from the button, then comes
     back and clicks.
   Reduced motion shows the finished state only. Nothing here sends a request or triggers a booking. */
(function () {
  "use strict";
  const END = 17.6;
  const CYCLE = 6.4; // seconds between two rounds of a scene: the longest scene (3.4 s) plus a rest
  const segments = {
    one:[0,3.42],two:[3.35,5.78],three:[5.92,8.43],four:[8.31,11.52],
    robot:[11.2,14.4],features:[14.4,16.2]
  };
  const clamp = (x,a=0,b=1) => Math.max(a,Math.min(b,x));
  const progress = (t,a,b) => clamp((t-a)/(b-a));
  const ease = (x) => {x=clamp(x); return x*x*(3-2*x)};
  const rise = (t,a,b) => ease(progress(t,a,b));
  const pulse = (t,a,b,c,d) => rise(t,a,b)*(1-rise(t,c,d));
  function mount(root,opts={}) {
    if(!root)throw new TypeError("A workflow root element is required");
    if(root.__fwWorkflow)return root.__fwWorkflow;
    const q=s=>root.querySelector(s), qa=s=>Array.from(root.querySelectorAll(s));
    const request=q('[data-type="request"]'), robotText=q('[data-type="robot"]');
    const requestCopy=request.textContent, robotCopy=robotText.textContent;
    const requestCaret=q('[data-caret="request"]'),robotCaret=q('[data-caret="robot"]');
    const getStarted=q('.fw-get-started'),matchSheen=q('.fw-match-label .fw-sheen');
    const matches=qa('[data-match-row]'),topQuote=q('.fw-top-quote'),quoteSheen=q('.fw-top-quote .fw-sheen');
    const book=q('[data-book]'),mouse=q('[data-mouse]'),ripple=q('[data-ripple]');
    const done=q('[data-completed]'),doneHeader=q('[data-done-header]'),doneRows=qa('[data-done-row]');
    const greeting=q('[data-greeting]'),bot=q('.fw-robot'),botShine=q('.fw-robot-shine');
    const features=qa('[data-feature]'),connectors=qa('.fw-connector > i');
    const motion=window.matchMedia('(prefers-reduced-motion: reduce)');
    let time=END,playing=false,last=0,raf=0,observer=null,resizeObserver=null,mode='',entered=false,manual=false,mobileRAF=0,disposed=false;
    const clocks=new Map(),seenScenes=new Set();
    const opacity=(el,v)=>el.style.opacity=String(clamp(v));
    const transform=(el,v)=>el.style.transform=v;
    const type=(el,caret,copy,t,a,b)=>{
      const count=Math.floor(copy.length*progress(t,a,b));
      const visible=t<a?'':copy.slice(0,count);
      if(el.textContent!==visible)el.textContent=visible;
      caret.style.display=t>=a-.3&&t<b+.27&&Math.floor(t*3)%2===0?'inline-block':'none';
    };
    const showRow=(el,t,a,b,dy=7)=>{
      const v=rise(t,a,b);opacity(el,v);transform(el,'translateY('+((1-v)*dy).toFixed(2)+'px) scale('+(0.98+.02*v).toFixed(4)+')');
    };
    const shine=(el,t,a,b)=>{
      const v=progress(t,a,b);
      opacity(el,pulse(t,a,a+.14,b-.18,b)*.8);
      el.style.setProperty('--sweep',(-110+220*v)+'%');
    };
    function paint(globalTime,sceneTimes=null) {
      time=clamp(globalTime,0,END);
      const scene=k=>motion.matches?END:(sceneTimes?.[k]??time);
      let t=scene('one');
      type(request,requestCaret,requestCopy,t,.38,2.72);
      const startPulse=pulse(t,2.73,2.88,3.13,3.42);
      transform(getStarted,'scale('+(1-.035*startPulse)+')');
      getStarted.style.filter=startPulse?'brightness('+(1+.16*startPulse)+')':'';
      t=scene('two');
      shine(matchSheen,t,3.35,5.66);
      matches.forEach((el,i)=>showRow(el,t,3.85+i*.64,4.22+i*.64,7));
      t=scene('three');
      shine(quoteSheen,t,5.92,7.14);
      const away=rise(t,5.92,6.4)*(1-rise(t,6.5,7.56)),press=pulse(t,7.6,7.72,7.81,7.98);
      opacity(mouse,1);
      transform(mouse,'translate('+(-125*away)+'%, '+(-165*away)+'%) scale('+(1-.11*press)+')');
      transform(book,'rotate(-4deg) scale('+(1-.055*press)+')');
      const highlight=pulse(t,7.5,7.69,7.99,8.43);
      book.style.filter=highlight?'brightness('+(1+.13*highlight)+') drop-shadow(0 0 '+(9*highlight)+'px #ffc741)':'';
      opacity(ripple,pulse(t,7.65,7.75,7.88,8.18));transform(ripple,'scale('+(0.43+1.1*progress(t,7.65,8.18))+')');
      t=scene('four');
      showRow(doneHeader,t,8.55,8.95,4);
      doneRows.forEach((el,i)=>showRow(el,t,9.08+i*.56,9.41+i*.56,5));
      const donePulse=pulse(t,10.49,10.67,11.05,11.52);
      done.style.filter=donePulse?'drop-shadow(0 0 '+(9*donePulse)+'px #ffd04e)':'';
      t=scene('robot');
      const botOn=pulse(t,11.2,11.5,13.6,14.4);
      transform(bot,'translateY('+(-3.5*botOn*(.5+.5*Math.sin((t-11.2)*2.7)))+'px) rotate('+(botOn*.6*Math.sin((t-11.2)*2.2))+'deg)');
      opacity(botShine,botOn*(.18+.25*(.5+.5*Math.sin(t*4.3))));
      opacity(greeting,rise(t,11.3,11.52));
      type(robotText,robotCaret,robotCopy,t,11.55,12.8);
      t=scene('features');
      features.forEach((el,i)=>{
        const a=14.72+i*.2;showRow(el,t,a,a+.32,6);
        const check=el.querySelector('img');
        transform(check,'scale('+(0.82+.27*rise(t,a,a+.16)-.09*rise(t,a+.16,a+.38))+')');
      });
      connectors.forEach((el,i)=>{
        const a=(sceneTimes?[2.35,2.65,2.95]:[3.25,5.56,8.31])[i],t=sceneTimes?scene('one'):time;
        opacity(el,motion.matches?0:pulse(t,a,a+.1,a+.2,a+.55));
        transform(el,'scale('+(0.85+.65*progress(t,a,a+.55))+')');
      });
      // In final or reduced-motion state, remove all transient transform/visibility changes.
      if((time>=END&&!sceneTimes)||motion.matches) {
        request.textContent=requestCopy;robotText.textContent=robotCopy;
        [requestCaret,robotCaret].forEach(el=>el.style.display='none');
        [getStarted,mouse,book,done,bot,matchSheen,quoteSheen,ripple,botShine,greeting,doneHeader,...matches,...doneRows,...features,...connectors].forEach(el=>{
          el.style.removeProperty('transform');el.style.removeProperty('opacity');el.style.removeProperty('filter');el.style.removeProperty('--sweep');
        });
        features.forEach(el=>el.querySelector('img').style.removeProperty('transform'));
      }
      if(typeof opts.onFrame==='function')opts.onFrame({time,playing,duration:END});
    }
    function cancelDesktop(){playing=false;last=0;cancelAnimationFrame(raf);raf=0}
    function cancelMobile(){cancelAnimationFrame(mobileRAF);mobileRAF=0;clocks.clear()}
    function stopObservers(){observer?.disconnect();observer=null}
    function pause(){cancelDesktop();cancelMobile()}
    function finish(){pause();paint(END)}
    function tick(now){
      if(!playing||disposed)return;
      if(last)time=Math.min(END,time+(now-last)/1000);
      last=now;paint(time);
      if(time>=END){playing=false;last=0;root.dispatchEvent(new CustomEvent('fixerity:finished'));return}
      raf=requestAnimationFrame(tick);
    }
    function play(restart=false){
      if(disposed||motion.matches){finish();return}
      cancelDesktop();cancelMobile();
      if(restart||time>=END)time=0;
      playing=true;paint(time);raf=requestAnimationFrame(tick);
    }
    function mobileTick(now){
      mobileRAF=0;
      if(disposed||manual||motion.matches)return;
      const times={};let active=false;
      for(const [key,[start,end]] of Object.entries(segments)){
        if(!clocks.has(key)){times[key]=END;continue}
        const elapsed=(now-clocks.get(key))/1000; // negative while the part is still fading in
        const value=start+(elapsed<0?elapsed:elapsed%CYCLE);
        times[key]=value>=end?END:value;active=true;
      }
      paint(END,times);
      if(active)mobileRAF=requestAnimationFrame(mobileTick);else paint(END);
    }
    function setupObserver(){
      if(manual||disposed||opts.auto===false||motion.matches)return;
      const newMode='scenes';
      if(newMode===mode&&observer)return;
      stopObservers();finish();mode=newMode;
      if(!('IntersectionObserver'in window)){play(true);return}
      if(newMode==='desktop'){
        observer=new IntersectionObserver(entries=>entries.forEach(entry=>{
          if(entry.isIntersecting&&!entered){entered=true;play(true)}
          else if(!entry.isIntersecting&&playing)finish()
        }),{threshold:.16});observer.observe(root);
      } else {
        observer=new IntersectionObserver(entries=>{
          entries.forEach(entry=>{
            const scene=entry.target.dataset.scene;
            if(entry.isIntersecting&&!clocks.has(scene)){
              seenScenes.add(scene);clocks.set(scene,performance.now()+380);if(!mobileRAF)mobileRAF=requestAnimationFrame(mobileTick);
            } else if(!entry.isIntersecting&&clocks.has(scene)) {
              clocks.delete(scene);if(!mobileRAF)mobileRAF=requestAnimationFrame(mobileTick);
            }
          })
        },{threshold:.35});
        qa('[data-scene]').forEach(el=>observer.observe(el));
      }
    }
    const onMotion=()=>{if(motion.matches){stopObservers();finish()}else setupObserver()};
    const onVisibility=()=>{if(document.hidden&&playing)finish()}; // looping scenes are simply not drawn while the tab is hidden
    motion.addEventListener?.('change',onMotion);document.addEventListener('visibilitychange',onVisibility);
    function takeControl(){manual=true;stopObservers();resizeObserver?.disconnect();cancelMobile()}
    const api={
      play(){takeControl();play()},replay(){takeControl();play(true)},pause(){takeControl();pause()},finish(){takeControl();finish()},
      seek(value){takeControl();pause();paint(Number.isFinite(+value)?+value:END)},
      get time(){return time},get playing(){return playing},duration:END,
      destroy(){disposed=true;entrance?.disconnect();root.classList.remove('fw-ready');stopObservers();resizeObserver?.disconnect();finish();motion.removeEventListener?.('change',onMotion);document.removeEventListener('visibilitychange',onVisibility);delete root.__fwWorkflow}
    };
    root.__fwWorkflow=api;paint(END);
    let entrance=null;
    if(opts.auto!==false&&'IntersectionObserver'in window&&!motion.matches){
      // a part is hidden (page CSS, .fw-ready) until it is first seen, then it fades and rises into place
      root.classList.add('fw-ready');
      entrance=new IntersectionObserver(entries=>entries.forEach(entry=>{if(entry.isIntersecting){entry.target.classList.add('fw-shown');entrance.unobserve(entry.target)}}),{threshold:.15});
      qa('.fw-heading,.fw-step,.fw-assistant-character,.fw-assistant-copy,.fw-house').forEach(el=>entrance.observe(el));
    }
    if(opts.auto!==false){
      setupObserver();
      if('ResizeObserver'in window){resizeObserver=new ResizeObserver(setupObserver);resizeObserver.observe(root)}
    }
    return api;
  }
  window.FixerityWorkflow={mount,duration:END};
})();

# Cinema research: how award-level sites get the "wow" without losing the sale

Written for the Snidget landing redesign (Phase 1, Nov 2026). The three prototypes in this folder apply these findings.

## 1. What the best sites actually do

- **One world, one idea.** Igloo Inc (Awwwards Site of the Year 2024 and Developer Site of the Year, by Abeto with Bureaux) is a single real-time 3D world that you move through by scrolling. The jury praised how an immersive 3D experience still had *easy* scroll navigation. The team even rendered UI text in WebGL so type effects matched the scene. Lesson: the spectacle *is* the navigation. It is not decoration placed next to it.
  Sources: [Awwwards SOTY 2024](https://www.awwwards.com/annual-awards-2024/site-of-the-year), [Igloo Inc case study](https://awwwards.com/igloo-inc-case-study.html), [three.js forum thread](https://discourse.threejs.org/t/landing-site-igloo-inc/67249)
- **Scroll is the timeline.** Most current winners combine three.js for the hero world with GSAP ScrollTrigger for pinned, scrubbed chapters. Many add Lenis for smoothing. The Trionn write-up explains why the authors skipped React Three Fiber: direct control of one render loop is easier to keep fast.
  Source: [Codrops: The Architecture Behind Trionn](https://tympanus.net/codrops/2026/07/15/the-architecture-behind-trionn-coordinating-gsap-three-js-lenis-and-web-audio/)
- **Narrative engineering.** Codrops' "ZERO" case study is a good reference for splitting a story into chapters, each with its own state, and for loading heavy assets lazily so the first paint stays light.
  Source: [Codrops: ZERO](https://tympanus.net/codrops/2026/07/17/zero-the-engineering-behind-a-defiant-interactive-narrative/)
- **The Apple / Stripe / Linear pattern.** These sites keep calm, premium typography and a lot of empty space, and use *one* signature moving object per section. The motion explains the product (what it does), and the copy closes the sale (why and how much).

## 2. Spectacle vs conversion

- A WebGL hero should **never block understanding of the offer**: the headline, what it does and the CTA must work with the canvas turned off. Initialise the heavy part after first paint. Sources: [WebGL landing guidance (Tessl skill)](https://tessl.io/registry/skills/github/MengTo/Skills/webgl-landing-steering), [launch microsite case](https://www.hontran.dev/blog/product-launch-microsite-developer)
- Counter-example: one developer rebuilt a WebGL hero in CSS because it added weight and GPU work before the visitor had done anything useful. Spend the budget on a hero that *demonstrates* the product, not ambient eye-candy. Source: [DEV: rebuilt with CSS instead of WebGL](https://dev.to/thexper_f46a597a4e23988d2/why-i-rebuilt-my-rpg-map-editor-landing-page-with-css-instead-of-webgl-55gf)
- GitHub's homepage team describe the same trade-off at scale: rich 3D only where it is earned, with static fallbacks and lazy loading. Source: [GitHub blog: making the new homepage fast](https://github.blog/engineering/user-experience/making-githubs-new-homepage-fast-and-performant/)
- **What this means for Snidget:** each prototype's wow moment *is* the product promise (a scout flying the sites and bringing back matches with a why). Every prototype also has an honest interactive moment (tap a star / type a job title / drop a CV) whose output is labelled **example / demo data**.

## 3. Performance budget (mobile WebGL)

- **Cap the device pixel ratio.** min(devicePixelRatio, 1.5) is the most common and effective mobile fix. All prototypes cap DPR at 1.5. Sources: [three.js forum: low fps on iOS with full DPR](https://discourse.threejs.org/t/low-fps-on-ios-mobile-with-pixel-ration-set-as-window-devicepixelratio/4963), [Limit DPR article](https://salivity.github.io/three.js/article/three-js-mobile-performance-limit-device-pixel-ratio)
- **Draw calls:** about 100–200 for low-end mobile is a common rough target (PlayCanvas guideline). Merge geometry and use one Points object instead of thousands of meshes. Prototype A uses about 8 draw calls; C uses 1. Sources: [PlayCanvas optimisation guidelines](https://developer.playcanvas.com/user-manual/optimization/guidelines/), [Codrops: efficient three.js scenes](https://tympanus.net/codrops/2025/02/11/building-efficient-three-js-scenes-optimize-performance-while-maintaining-quality/)
- **No post-processing on mobile.** "Bloom" is faked with additive point sprites and a few big soft gradient sprites, which cost almost nothing.
- **Pause when not needed.** Stop the RAF loop when `document.hidden`. A also renders at half rate once the sky is only a backdrop (pricing/CTA). C runs one buffer upload and one draw per frame.
- **Byte budget (this folder, uncompressed / gzip):** three.js r160 UMD 670 KB / 167 KB (A only), GSAP 73 KB / 28 KB, ScrollTrigger 45 KB / 18 KB (B only). Page code is 25–45 KB per prototype. In production, a tree-shaken ES-module build of three would bring A's library down to about 120–150 KB gzip.

## 4. Character animation on the web

- **Rive** (state machines, small runtime, about 78 KB WASM) is the strongest option for an interactive mascot with moods. **Lottie** suits linear animations. Vendor claims vary; size depends on how the file is built. Sources: [Rive vs Lottie (Rive)](https://rive.app/blog/rive-as-a-lottie-alternative), [LottieFiles or Rive (LottieFiles)](https://lottiefiles.com/blog/working-with-lottie-animations/lottiefiles-or-rive), [Callstack comparison](https://callstack.com/blog/lottie-vs-rive-optimizing-mobile-app-animation), [Rive WASM size note](https://dev.to/alex_barashkov/optimization-techniques-for-rive-animations-in-react-apps-1a8p)
- **For now:** the scout is a hand-built SVG with named parts (`.ch-wing`, `.ch-pupil`, `.ch-eyes`, `.ch-mouth`) driven by code. It blinks at random, its eyes follow the cursor, its wing flaps faster with speed, it banks on turns, and its mood changes (happy / wow / proud). Everything lives in `shared/character.js`, so the star character can be swapped in one file. If the owner wants richer acting later, rebuild the chosen character in Rive with the same states.

## 5. Reduced motion and accessibility

- WCAG 2.3.3 (AAA): motion triggered by interaction must be possible to turn off unless it is essential. The `prefers-reduced-motion` media query is the W3C's sufficient technique (C39). Parallax, zooms and spinning are the usual vestibular triggers. Sources: [W3C Understanding 2.3.3](https://w3.org/WAI/WCAG21/Understanding/animation-from-interactions), [web.dev: motion](https://web.dev/learn/accessibility/motion), [WebKit: responsive design for motion](https://webkit.org/?p=7551)
- WCAG 2.2.2 (Pause, Stop, Hide): auto-playing motion needs a pause control, so reduced-motion detection alone is not enough. Every prototype has a visible **Pause motion** control that switches to the same still mode. Source: [OpenReplay: accessible animations with GSAP](https://blog.openreplay.com/accessible-animations-gsap/)
- With GSAP, `gsap.matchMedia()` / `gsap.context()` builds the pinned, scrubbed version or the plain version, and cleanly reverts when the preference changes. In the reduced branch, drop pin and scrub and keep content readable without JS. Source: [GSAP matchMedia docs](https://gsap.com/docs/v3/GSAP/gsap.matchMedia/)
- **What the prototypes do in still mode:** no pinning or scrubbing; the flight story becomes normal stacked text; the caught jobs show as a static grid; WebGL renders one frame (A) or the particles snap into place with no movement (C); the try-it result appears instantly.

## 6. Licences (verified)

- **three.js r160:** MIT, see `vendor/LICENSE-three.txt`. r160 is the last release with the UMD `build/three.min.js`, which was removed in r161. The prototypes need UMD because ES modules do not load from `file://` when you double-click. Source: [three.js forum: UMD r161](https://discourse.threejs.org/t/umd-version-of-three-js-v-161/60912)
- **GSAP 3.15.1 + ScrollTrigger:** "Standard No-Charge License" (Webflow, effective 30 Apr 2025). It is free for commercial sites and SaaS. The only prohibited use is in no-code animation builders that compete with Webflow. See `vendor/LICENSE-gsap.txt`. Sources: [gsap.com/standard-license](https://gsap.com/standard-license), [Webflow: GSAP becomes free](https://webflow.com/blog/gsap-becomes-free)
- Everything is self-hosted, so it is compatible with the production CSP (no CDNs).

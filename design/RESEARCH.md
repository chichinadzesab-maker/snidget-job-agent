# Design research (Nov 2026)

This research came before the redesign. It records what we studied, what we take from each source, and what we deliberately do differently.

## 1. Best-in-class product sites

| Product | What they do well | What we take | What we do differently |
|---|---|---|---|
| **Linear** (linear.app) | A short declarative H1 with a one-line subhead. Dense, realistic screenshots of the real product, not illustrations. Numbered "Fig 0.1" cards. Small labels against big headings. A dated changelog as proof that the product is alive. | Real-looking UI as the hero proof. Small mono labels ("Fig"-style captions). Strong contrast between big and small type. | We have no logos or 50k-team counts. Our proof is how the product behaves (sites checked, a reason for every job), never borrowed authority. |
| **Raycast** (raycast.com) | One short headline that ends in a period. A single repeated primary CTA. Pricing kept on a separate page. Stats that are specific ("99.8% crash-free"). | Sentence-case headlines that end in periods. One primary action per screen. Specific, checkable numbers. | We show pricing on the landing page: buyers in our market are price-sensitive and wary of auto-renewals. |
| **Vercel / Geist** | Hairline grids, mono metadata, near-black neutrals, colour used only as signal. | Hairline borders (1px, low alpha) instead of glows. Mono for data. Neutral surfaces with colour that carries meaning. | We are a consumer product, not dev infrastructure, so the tone is warmer, with a mascot and a story. |
| **Stripe** | Crafted UI mockups drawn as live HTML (forms and meters with sample values) rather than flat screenshots. Stat bands. A rhythm that alternates visual cards with text sections. | Mockups built in HTML/SVG, so they stay sharp, tiny and themeable. Alternating rhythm. | No wave gradients: our one gradient belongs to the scout's flight trail. |
| **Arc / Framer** | Personality through motion and a character, with playful micro-interactions. | A mascot with a single, meaningful motion (flight = search). | Motion only means something: the scout moves when it is actually working. |

## 2. Job-search and AI-agent products

| Product | Pattern | Our take |
|---|---|---|
| **Simplify** | "Your AI agent for the job search". Splits into Copilot (autofill) and Autopilot. Mostly text, FAQ heavy. | The "agent" framing is now common, so the agent alone is not a differentiator. Our scout plus "the reason it fits" is. |
| **LazyApply** | Hype: "never get blocked", "100's of hours", unsourced "50000+ users" and 4.9 stars, stock avatars, strikethrough prices. | **Anti-pattern.** It reads as untrustworthy. We say "about", never promise a job, use no fake reviews or avatars, and state renewal terms next to every price. |
| **Huntr / Teal** | Trackers with Kanban boards, light and friendly, plus a Chrome extension. | We keep a simple tracker (stages), but the hero is the daily shortlist, not a board. |
| **JobHuntr / Jobright** | Desktop agents that apply 24/7, with pause/resume controls. | We stress *control*: nothing is sent without your OK. The scout returns with a catch, and you decide what happens next. |

## 3. UX research takeaways

- **Pricing transparency builds trust.** Vague pricing breeds distrust, and clear prices pre-qualify buyers. Third-party badges help, but a perfect 5.0 triggers skepticism. Put trust signals where the decision happens: next to pricing and the CTA. (Leadfeeder, Twine and Veza Digital pricing-page guides, 2025–26. These are practitioner sources, treated as directional.)
- **Progress for long waits (over 10 s)** (NN/g, *Progress Indicators*):
  - Show percent done.
  - Explain what is happening ("source 9 of 22").
  - Give a rough time.
  - Pace progress so it never stalls at the end.
  - Let people leave.

  **Applied:** the run card shows the phase, a counter, the percentage and "you can close this page". The flight is the *visual* layer on top of the honest numbers, never a replacement for them.
- **Accessible motion** (W3C WCAG 2.3.3 and 2.2.2, technique C39, web.dev *Motion*):
  - Honour `prefers-reduced-motion`.
  - Motion that starts on its own and lasts more than 5 s needs a pause control or must be decorative and subtle.

  **Applied:**
  - The landing hero flight loops slowly, is `aria-hidden`, has a text alternative and stops on reduced motion, where we show the finished map as a still.
  - The app flight runs only while a real run is active.
- **Touch targets and the bottom bar** (NN/g *Touch Target Size*, about 1 cm minimum; Apple 44 pt; Material 48 dp; Smashing *Golden rules of bottom navigation*: five or fewer destinations or the tabs get cramped).

  **Applied:**
  - Bottom-bar targets are at least 48 px tall.
  - Labels are short, the icons carry the meaning, and the active state does not rely on colour alone (a pill behind the icon).
  - We have 6 tabs when signed in to the hosted app. That is over the guideline, so we keep labels to one line and shorten "Gmail & schedule" visually. Owner question: merge Settings with Gmail & schedule?
- **Dashboard clarity:**
  - One hero number with secondary stats demoted.
  - The status of the agent ("resting / searching") visible at all times.
  - No 5-equal-cards grid where everything shouts.

## 4. Where Snidget stays unique

1. **The scout and its flight map.** Job sites are dots in a quiet constellation. The scout's path *is* the progress bar's story: dots light up as they are checked, and a few turn green (catches). Nobody else visualises the search itself.
2. **"Why it fits" is the product.** Every job card leads with the reason, set larger than the metadata.
3. **Honest numbers as design material.** Mono, tabular figures, the word "about", and the fine print beside the price, never hidden.
4. **One gradient, used once.** Violet→cyan is the scout's trail and mark. Everything else is neutral ink with signal colours.

## Sources

- Linear: https://linear.app/
- Raycast: https://www.raycast.com/
- Vercel: https://vercel.com/
- Stripe: https://stripe.com/
- Simplify: https://simplify.jobs/
- LazyApply: https://lazyapply.com/
- Huntr reviews and comparisons: https://www.loopcv.pro/nl/directory/huntr/ and https://jobright.ai/compare/huntr
- JobHuntr: https://www.producthunt.com/products/jobhuntr-2
- NN/g, Progress Indicators: https://www.nngroup.com/articles/progress-indicators/
- NN/g, Touch Target Size: https://www.nngroup.com/articles/touch-target-size/
- Smashing, Golden Rules of Bottom Navigation: https://smashingmagazine.com/2016/11/the-golden-rules-of-mobile-navigation-design
- W3C, Understanding SC 2.3.3 Animation from Interactions: https://w3.org/WAI/WCAG21/Understanding/animation-from-interactions
- W3C technique C39 (prefers-reduced-motion): https://www.w3.org/WAI/WCAG22/Techniques/css/C39.html
- web.dev, Animation and motion: https://web.dev/learn/accessibility/motion
- Pricing pages: https://www.leadfeeder.com/blog/conversion-optimization/8-tips-for-designing-b2b-saas-pricing-pages-that-convert/ , https://www.twine.net/blog/saas-pricing-page-design/ , https://www.vezadigital.com/post/best-saas-pricing-page-examples

*Teal (tealhq.com) blocked automated reading (HTTP 403), so it was reviewed from memory only.*

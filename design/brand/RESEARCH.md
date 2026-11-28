# Snidget typographic identity: research and three directions

Written Nov 27, 2026, after the owner turned down the system font, Sora, Geist, Plus Jakarta Sans and Manrope ("all look similar"). These notes are desk research from brand case studies and foundry pages I already knew. They were not re-checked live. Verify any claim before quoting it publicly.

## 1. How distinctive brands build a type identity

| Brand | Display / brand face | Body | What makes it theirs |
|---|---|---|---|
| Airbnb | **Cereal**, custom by Dalton Maag (2018) | Cereal | Its own family with friendly round terminals. The owned face *is* the brand. ([airbnb.design/introducing-airbnb-cereal](https://airbnb.design/introducing-airbnb-cereal/)) |
| Mailchimp | **Cooper Light** (a 1920s soft serif), used huge | Means (custom) | An unexpected, unfashionable serif with a lot of warmth, plus hand-drawn illustration. Collins rebrand, 2018. ([wearecollins.com/work/mailchimp](https://www.wearecollins.com/work/mailchimp)) |
| Spotify | Circular, then **Spotify Mix** (custom, 2024) | Spotify Mix | A geometric face tuned to be theirs, plus duotone colour and very tight, very big headlines. |
| Duolingo | **Feather Bold** (custom) | DIN Next Rounded | Chunky, rounded letters that match the owl. The character and the type share one shape language. ([design.duolingo.com](https://design.duolingo.com/identity/typography)) |
| Anthropic | **Styrene** (Commercial Type) | **Tiempos** (Klim) | A quirky grotesque paired with an editorial serif. It reads "thoughtful", unlike the sans-only AI look. Brand by the agency Geist. |
| OpenAI | **OpenAI Sans** (custom, 2025) | OpenAI Sans | Calm geometric with a few signature glyphs. They own the details, not a loud style. ([openai.com/brand](https://openai.com/brand/)) |
| Stripe | **Söhne** (Klim) | Söhne | Restrained type, made distinctive by gradients and motion. Type alone would be generic. |
| Linear / Raycast / Framer | Inter / Inter Display (+ custom tweaks) | Inter | Distinctive through *craft* (tight tracking, dimmed secondary text, crisp numbers), not through the typeface. This is exactly the "template look" the owner now rejects. |
| Vercel | **Geist** (own OFL family, 2023) | Geist | Owning the font builds developer credibility, but now that everyone can use it, it is everywhere. ([vercel.com/font](https://vercel.com/font)) |
| Notion | Inter + custom serif/illustration | Inter | Personality comes from the illustrations and the serif accents. |
| Perplexity | Editorial serif + mono touches | Grotesk | A "library / research" mood, using serif headlines to signal trust. |
| Arc (The Browser Co.) | Expressive custom/serif marketing type, colour-washed | Grotesk | Every page feels made by hand, with italic and serif accents and playful layout. |

**Patterns that make a brand feel unique rather than generic**
1. **Contrast between two voices.** A characterful display face paired with a calm body face (Anthropic, Mailchimp, Perplexity). Pairing a sans with a sans (what we tried five times) gives no contrast, so it all "looks similar".
2. **One rule that is never broken.** Examples: Mailchimp's huge Cooper, Spotify's ultra-tight headlines, Stripe's single gradient. Repetition of a rule creates the identity, not the font file alone.
3. **The wordmark is drawn, not typed.** At least one custom glyph (a ligature, a dot, a tail) that a font user cannot reproduce.
4. **Character and type share a shape language.** Duolingo is the clearest case. Our scout is a tilted, rounded page with one wing and a dotted trail, so the type should echo tilt, roundness or trails.
5. **Signature micro-details.** Numerals (old-style, mono, zero-padded), a label style (mono, small caps), and a highlight style (italic, marker, bracket). Applied consistently, these do more than the font choice.
6. **Avoid the 2023–25 AI-template tells:** Inter or Geist everywhere, gradient text on every heading, sparkle icons, uppercase cyan eyebrows.

## 2. Licenses (verified)

- **SIL Open Font License 1.1 (OFL):** Instrument Serif, Instrument Sans, Bricolage Grotesque, Unbounded, Space Grotesk, Space Mono, Geist Mono. Confirmed by `"license": "OFL-1.1"` in each @fontsource package and by Geist's OFL. Commercial use, self-hosting, subsetting and logos are all allowed. The only restriction is that we cannot sell the fonts on their own.
- **ITF Free Font License (FFL) v2.0, 17 Aug 2026:** Satoshi (Fontshare). I read the license text (`License/FFL.txt` in the official Satoshi download). It says: "use … for personal or commercial purposes, free of charge"; "You may self-host the Font Software … through standard webfont technologies such as CSS @font-face"; "Logos and wordmarks created using the Font Software may be registered as trademarks". **Catch:** the FFL counts *subsetting and format conversion* as Derivative Works, and the "Limitations" section forbids modifying the files. So we must ship Fontshare's official woff2 files unchanged: no subsetting, no pyftsubset.

## 3. The three directions

Boards: `A-hero.png`, `A-app.png`, `B-hero.png`, `B-app.png`, `C-hero.png`, `C-app.png`, `overview.png` (in this folder). They were rendered from an HTML build script kept in the session scratchpad (not in the repo).

### A · Night Edition (editorial)
- **Fonts:** Instrument Serif (display, roman and italic, OFL) · Instrument Sans (body, OFL) · Geist Mono (labels, OFL, already self-hosted).
- **Wordmark:** lowercase italic serif *snidget*. The i's dot is a small glowing cyan star, and a faint dotted flight-arc can trail into it.
- **Signature details:** (1) every headline has exactly one italic word in "moonlight" cyan (*shortlist.*, *Saba.*); (2) the "Why it fits" text is set as an italic serif pull-quote on a cyan hairline; (3) big serif numerals for stats and salaries, with tiny mono captions; (4) masthead labels such as "№ 01 —" and "Issue 112", plus hairline rules, so the daily shortlist feels like a nightly edition.
- **Vibe:** a quiet, beautiful night paper delivered by a loyal courier. Premium and calm, with cheek coming from the copy rather than the type.

### B · Cheeky Scout (confident)
- **Fonts:** Bricolage Grotesque (display, variable width and optical size, OFL), set condensed at 800 · Satoshi (body, ITF FFL, ship the files unmodified).
- **Wordmark:** chunky condensed *snidget*. The g's tail turns into a dotted flight trail that loops out to the mini scout.
- **Signature details:** (1) one phrase per screen sits on a tilted cyan or amber marker swipe; (2) rotated "sticker" chips ("2,714 sites. Daily.", "Zero 'entry level, 5+ yrs'"); (3) the scout talks in white speech bubbles, and "Why it fits" is its own bubble; (4) chunky offset-shadow buttons and big punchy numerals (fit score 94).
- **Vibe:** loud, funny and on your side. It feels like a friend roasting the job market, and it is the most memorable on social media and in ads.

### C · Night Flight (mission control)
- **Fonts:** Unbounded (wide display, OFL) · Space Grotesk (body, OFL) · Space Mono (telemetry, OFL).
- **Wordmark:** wide bold *snidget*. The i's dot is the scout itself, so the logo and the mark lock up together.
- **Signature details:** (1) cyan HUD corner brackets on cards and on the "[ Start free ]" button; (2) telemetry labels such as "Flight 112 · 21:04 ET · landed"; (3) mono, zero-padded numbers (038, $070,000, 02:00); (4) a radar route map with lit dots and green "catches".
- **Vibe:** a precise little spacecraft on a nightly mission. It is the most "AI agent", but it is also the closest to crypto/web3 aesthetics.

## 4. Recommendation: A · Night Edition (and borrow B's talking scout)

- **It is the furthest from what was rejected.** All five rejected fonts were geometric sans. A serif display with italic accents changes the voice of the whole brand, not just the letter shapes.
- **It is the hardest to mistake for a template in this category.** Job boards, auto-apply tools and AI agents are almost all sans-serif with gradient text. A night *edition* also fits the product: one curated shortlist, every morning.
- **It suits the night sky.** Hairlines, serif and a single cyan italic look cinematic on the star field and keep the scout as the one glowing thing, as DESIGN-DIRECTION.md requires.
- **It is practical.** All three fonts are OFL, so we can subset freely. Instrument Serif has a single weight, so it costs little to load.
- **Risk:** Instrument Serif has become popular since 2024, so the ownable parts must carry the identity: the star-dot wordmark, the one-italic-word rule, the № / Issue numbering and the serif pull-quote "Why it fits". Phase 2 could draw a custom italic "g" for the wordmark.
- **Borrow from B:** the scout's speech bubble for "Why it fits" and empty states. That keeps the cheeky voice that the serif alone would lose.

If the owner wants more fun than polish, pick **B**. It has the strongest personality, but the loudest headlines may tire people in a daily-use app.

## 5. Update: the owner chose B (Nov 27, 2026)

Owner's verdict: A was rejected, B scored 7/10, and C landed in between. B is now explored in three variations (`B1-*`, `B2-*`, `B3-*`, plus `B-overview.png`):

- **B1, refined cheeky.** Uses one marker swipe, one sticker and a product preview card. Buttons are calmer pills.
- **B2, cheeky meets night flight.** The scout is the dot on the i. Adds the route map, Space Mono telemetry numbers, HUD brackets and a jokey caption under each number.
- **B3, max personality.** Bigger headlines, several scouts with speech bubbles, an amber "no ghosting" ticker, and settings labels written in the scout's voice.

**Wordmark.** The final wordmark files are `wordmark-B.svg`, `wordmark-B-light.svg`, `wordmark-B-idot.svg` and `wordmark-B-idot-light.svg`, with a preview in `wordmark-B.png`.
- The letters are Bricolage Grotesque at wght 800, wdth 88 and opsz 96, tracking −0.025em. They are converted to outlines with fontkit, so the files need no font.
- In the main version, the tail of the g becomes a dotted violet-to-cyan flight trail that ends at the scout.
- Dots are used on purpose rather than a solid curve, to stay clear of any swoosh-like shape.

**Body font.** Satoshi stays. Ship Fontshare's official `Satoshi-Variable.woff2` (43 KB) unchanged, because the FFL forbids subsetting or converting it. The wordmark itself contains no Satoshi.

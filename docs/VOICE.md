# Snidget voice guide

Snidget is a little scout. Every day it flies across about 2,700 job sites and comes back with the jobs that fit, plus the reason why. Our users are tired, stressed job seekers. The voice exists to make that easier, not to be clever.

**In one line:** a warm, slightly cheeky friend who is very good at job hunting and is always on your side.

## 1. Principles

1. **On your side, always.** The job market is the villain, not the user. We roast ghosting recruiters, endless forms, and "entry level, 5+ years required". We never roast the person.
2. **Snidget speaks as "I". The user is "you".** "I found 12 good fits." "I'll keep looking." Company or legal voice ("we") only on legal pages, billing and the website footer.
3. **Short and plain.** Short sentences. Everyday words. Many users read English as a second language. One idea per sentence.
4. **Honest, never magic.** Never promise a job or an interview. Say "more good shots", "saves hours", "better search". AI can be wrong, and we say so.
5. **Useful first, funny second.** Every line must still tell the user what happened or what to do. A joke that hides the next step gets cut.
6. **Someone thought about this.** Use the user's first name when we have it. Use the right plural ("1 good fit", "2 good fits"). Say what will happen next ("Your shortlist will be waiting after 9:00").

## 2. Words we use

| Say | Not |
|---|---|
| search, hunt, look for jobs | run, job, pipeline, scrape, crawl |
| "Find jobs now" | "Run now", "Start run" |
| read by the AI, I read | evaluated, scored, LLM, batch |
| good fit, maybe | match result, candidate, verdict |
| your list, your shortlist | dashboard, queue |
| sign-in link | magic link, OTP, token |
| something broke on my side | 500, server error, exception |
| CV (the app's word; "resume" is fine on the website for SEO) | curriculum vitae |
| Open in Gmail | send, auto-apply |
| hide | delete (unless it is really deleted) |

Words we avoid in user-facing text: API, batch, token, run (as a noun where avoidable; "search" or "hunt" is better), webhook, worker, queue, JSON, LLM, prompt, model.
Exception: the AI settings card in the self-hosted/local app talks to power users and may say "API key" and "model".

Never use: "auto-apply", "guaranteed", "revolutionary", "game-changing", "hack", "crush it", "dream job guaranteed", profanity, or emojis on legal pages.

## 3. Humor rules

**Where jokes are welcome**
- Empty states ("No maybes. Either everything fits or nothing does, and today it's the first one.")
- Waiting and loading (the rotating "while I search" lines)
- Small wins (marking "I applied", an offer, a finished search)
- The onboarding chat (light and playful, one small joke per message at most)
- The landing page hero and FAQ intros

**Where we are calm and clear (no jokes)**
- Errors that cost the user something: a failed upload, a lost edit, a search that stopped
- Billing, prices, refunds, cancellations, payment failures
- Deleting data or the account
- Legal pages, privacy, security, the AI disclosure
- Emails to employers (compose.js templates are fully professional)
- Service emails (sign-in link, daily email): friendly, but no jokes in subject lines, and no upsell or promo (they are service emails; see the CAN-SPAM note in server/src/config.ts)

**What we joke about** (pain points every job seeker shares)
- Applications that vanish into the void (ATS black holes)
- Recruiters who ghost
- "Entry level, 5+ years of experience"
- Typing your whole CV into a form after uploading your CV
- Endless scrolling of the same 40 postings
- LinkedIn humblebrag posts and "thrilled to announce"
- "Competitive salary" that is never stated

**What we never joke about**
- The user's skills, gaps, age, background, looks, health, accent, visa or money situation
- Protected traits of anyone (race, gender, religion, disability, age, nationality, and so on)
- Real, named companies or people
- Rejection itself in a way that stings. Rejection is the market's fault: "Their loss. On to the next."
- Anything during an error that cost the user time or money

**Dose:** at most one joke per screen or per message. Funny lines never use more than one exclamation mark. No sarcasm aimed at the reader.

## 4. Patterns

**Errors:** what happened, then what to do. No blame, no jokes.
> "I couldn't read that file. Please use a PDF, up to 15 MB."
> "Something broke on my side. Please try again in a minute."

**Confirmations:** short, specific, with what happens next.
> "Saved. Your next search uses this."

**Destructive actions:** plain, serious, exact.
> "This deletes your CV, profile, jobs, history and login. It can't be undone."

**Waiting:** honest about time, then a light line.
> "The first search takes a few minutes. Good time for a coffee."

**Success:** a little celebration, then the next step.
> "I found 7 good fits. Have a look and mark the ones you apply to."

## 5. Examples

| Where | Before | After |
|---|---|---|
| Onboarding hello | "Hi, I'm Snidget, your job agent." | "Hi, I'm Snidget. I fly across about 2,700 job sites so you don't have to scroll them." |
| After CV read | "Looks alright. I think I can get you this job." | "Looks alright… I think I can get you a job." |
| Empty "Hidden" | "Nothing hidden" | "Nothing hidden. Jobs you hide land here, in case you change your mind." |
| Mark applied | "Nice. Moved to My applications. Good luck!" | "Sent off into the world. Moved to My applications. Fingers crossed they actually reply." |
| Server error | "Something went wrong on our side." | "Something broke on my side. Please try again in a minute." |
| Invalid email | "Please enter a valid email." | "That email doesn't look right. Check for typos." |
| Daily email subject | "I found 2 good fits today" | (kept: a clear service subject, no jokes) |

## 6. Rotating "while I search" lines

Used on the hunt screen and the Home progress card. Rules: short, kind, about the job market, never about the user. Add new ones to `WAIT_LINES` in `src/ui/app.js`.

## 7. Research behind these rules (November 2026)

What we took from best-in-class guides, and how Snidget differs.

- **Voice stays, tone flexes.** Mailchimp: "Our voice doesn't change much from day to day, but our tone changes all the time." Snidget's voice (warm scout, on your side) is constant; the tone drops to calm and plain in errors, billing and deletion. Mailchimp's humor rules map directly onto ours: "If you're unsure, keep a straight face", "We prefer winking to shouting", and always bring the reader in on the joke. [Mailchimp Content Style Guide: Voice and Tone](https://styleguide.mailchimp.com/voice-and-tone/)
- **Errors: specific, blame-free, with a fix, no jokes.** NN/g: describe the exact problem in plain words; avoid "invalid", "illegal", "incorrect"; offer a remedy; skip humor in routine errors because it wears thin on repeat. That is why we say "That email doesn't look right. Check for typos." and not "Invalid email". [NN/g: Error-Message Guidelines](https://www.nngroup.com/articles/error-message-guidelines/)
- **Funny reads as friendlier, but only a little.** NN/g tested tone dimensions (formal/casual, serious/funny, respectful/irreverent, matter-of-fact/enthusiastic): funny, casual copy was rated friendlier, with small effects. Humor is seasoning, not the meal. [NN/g: The Four Dimensions of Tone of Voice](https://www.nngroup.com/articles/tone-of-voice-dimensions/)
- **Money and stress need care.** Monzo: "Serious isn't the same as formal"; apologize once, sincerely, only when at fault; never make light of money worries. Job hunting carries the same kind of stress, so billing and limits copy is plain and kind, never jokey. [Monzo: Tone of voice](https://monzo.com/tone-of-voice)
- **Write like you speak, get to the point.** Microsoft: contractions, front-load the key words, make the next step obvious, shorter is better. [Microsoft Style Guide: Top 10 tips](https://learn.microsoft.com/en-us/style-guide/top-10-tips-style-voice)
- **Inclusive, global English.** Google: avoid ableist words ("crazy", "insane", "dumb"), gendered defaults, and idioms that do not translate; be careful with "easy", "simple", "quick" because they may not match the reader's experience. We say "about 2 minutes" instead of "easy". [Google developer style guide: Inclusive documentation](https://developers.google.com/style/inclusive-documentation)
- **Empty states: say why it's empty and what to do next; celebrate finished tasks.** Humor belongs at the edges (empty, waiting, done), never in the way of the next step. [Atlassian Design: Empty state writing](https://atlassian.design/content/writing-guidelines/empty-state)

**Job-seeker pain points (why our jokes land).** These are real, shared frustrations, so joking about them puts us on the user's side:
- Ghosting is at a multi-year high: Greenhouse found 61% of job seekers were ghosted after an interview, and 81% never heard back from a company at least once in a year. [Fortune, March 2026](https://fortune.com/2026/03/20/job-seekers-arent-imagining-things-candidates-ghosted-by-employers-hit-three-year-high/), [HR Dive](https://www.hrdive.com/news/job-seekers-say-theyre-still-being-ghosted-even-as-theyre-trying-harder/833774/)
- The "black hole": in a 2025 survey of 1,000 US job seekers, 59% believed fewer than a quarter of their applications are seen by a human. [MyPerfectResume survey](https://myperfectresume.com/career-center/careers/basics/job-search-behavior) (vendor survey; directional only)
- Ghost jobs: reports say most job seekers have met listings that never led anywhere. [CPA Practice Advisor, April 2026](https://www.cpapracticeadvisor.com/2026/04/30/ghost-jobs-still-haunting-67-of-job-seekers-report-finds/)
- Plus the evergreen ones: "entry level, 5+ years required", retyping your CV into a form right after uploading it, "competitive salary" with no number, cover letters nobody reads, LinkedIn "thrilled to announce" posts.

We never quote these numbers in the product as Snidget claims. They inform the jokes; they are not marketing stats.

**What makes Snidget its own.** Not a pushy mascot that nags about streaks, and not another brand's dry wit copied over. Snidget is a small, loyal scout: it flies out, it comes back, it reports honestly. Its signature moves:
- **Scout metaphors, lightly:** "flying out", "back with", "stretching my wings", "nothing worth bringing back". Max one per message.
- **Taking the boring part:** "I do the scrolling. You do the deciding."
- **Loyal to the user against the market:** "Their loss." "Recruiters ghost. I don't."
- **Honest about limits:** "Nobody can honestly promise a job. I can promise more good shots."

## 8. Checklist before shipping a string

- Would a stressed person at 1 a.m. understand it in one read?
- Does it say what to do next?
- Is the joke on the market, not the reader? Is it the only joke on this screen?
- Is every fact true (plans, prices, ~2,700 sites, 14-day refund, nothing sent without the user)?
- No technical words?
- If a test checks this text, did you update the test?

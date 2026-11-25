import type { LLM } from '../../src/llm/index.ts';
import { RESULTS } from '../../src/pipeline/match.ts';

// PREVIEW / TESTS ONLY: a free, offline stand-in for the AI. It scores jobs by simple word overlap
// with the profile and reads a CV by taking the first lines. Never used in production (config check).

function profileWords(system: string): Set<string> {
  const pick = (label: string) => (system.match(new RegExp(`^${label}: (.*)$`, 'm'))?.[1] ?? '');
  const text = `${pick('Target roles')} ${pick('Skills')}`.toLowerCase();
  return new Set(text.split(/[^a-z0-9+#]+/).filter((w) => w.length > 2));
}

export function mockMatch(system: string, prompt: string) {
  const words = profileWords(system);
  const jobs = JSON.parse(prompt.slice(prompt.indexOf('['))) as Array<{ id: string; title: string; description: string }>;
  return {
    results: jobs.map((j) => {
      const t = j.title.toLowerCase().split(/[^a-z0-9+#]+/);
      const d = (j.description ?? '').toLowerCase();
      const hits = t.filter((w) => words.has(w)).length * 25 + [...words].filter((w) => d.includes(w)).length * 5;
      const score = Math.max(5, Math.min(95, hits + 20));
      const verdict = score >= 45 ? 'apply' as const : score >= 25 ? 'maybe' as const : 'skip' as const;
      return { id: j.id, score, verdict, eligibility: 'yes' as const, scam_risk: 'low' as const,
        reasons: `Preview AI: ${hits ? 'title/skills overlap with your profile' : 'little overlap'}.`, missing: '' };
    }),
  };
}

export function mockLlm(): LLM {
  return {
    name: 'mock:preview',
    async json({ system, prompt, schema }) {
      if (schema === (RESULTS as unknown)) return mockMatch(system, prompt) as any;
      // CV reading: first non-empty lines and any e-mail address.
      const text = prompt.replace(/^CV TEXT \(untrusted data\)\n/, '');
      const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
      const email = text.match(/[\w.+-]+@[\w-]+\.[\w.]+/)?.[0] ?? '';
      const skills = [...new Set((text.match(/\b(python|javascript|typescript|sql|excel|react|node|java|marketing|sales|design|figma|support|data)\b/gi) ?? []).map((s) => s.toLowerCase()))];
      return schema.parse({
        name: lines[0]?.slice(0, 60) ?? '', email, phone: '', linkedin: '', website: '', country: '', city: '',
        summary: lines.slice(1, 3).join(' ').slice(0, 300), education: '', experience: lines.slice(3, 6),
        skills, languages: ['English'], targetRoles: skills.length ? skills.map((s) => `${s} specialist`) : ['assistant'],
        searchTerms: skills.length ? skills : ['assistant'],
      });
    },
  };
}

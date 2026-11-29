import {continueRender, delayRender, staticFile} from 'remotion';

// Site fonts: Bricolage Grotesque (headlines) and Satoshi (UI text), copied from site/assets.
if (typeof document !== 'undefined' && typeof FontFace !== 'undefined') {
  const handle = delayRender('Loading fonts');
  const faces = [
    new FontFace('Brico', `url(${staticFile('fonts/bricolage.woff2')}) format('woff2')`, {weight: '200 800', stretch: '75% 100%'}),
    new FontFace('Satoshi', `url(${staticFile('fonts/Satoshi-Variable.woff2')}) format('woff2')`, {weight: '300 900'}),
  ];
  Promise.all(faces.map((f) => f.load()))
    .then((loaded) => {
      loaded.forEach((f) => (document as any).fonts.add(f));
      continueRender(handle);
    })
    .catch((err) => {
      console.error('font load failed', err);
      continueRender(handle);
    });
}

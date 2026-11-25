// ONE place to change the brand. Edit the values below.
window.BRAND = {
  name: 'Snidget',
  tagline: 'Your AI job agent',
  seller: 'Saba Tchitchinadze',
  email: '[CONTACT EMAIL]',
  address: '[SELLER ADDRESS]',
  domain: '' // set when the domain is bought
};
(function () {
  function run() {
    var B = window.BRAND;
    var map = { brand: B.name, tagline: B.tagline, seller: B.seller, email: B.email, address: B.address, domain: B.domain };
    document.querySelectorAll('[data-brand],[data-seller],[data-email],[data-address],[data-domain],[data-tagline]').forEach(function (el) {
      Object.keys(map).forEach(function (k) {
        if (el.hasAttribute('data-' + k)) el.textContent = map[k];
      });
    });
    document.title = document.title.replace(/\{brand\}/g, B.name);
    document.querySelectorAll('a[data-mailto]').forEach(function (a) { a.href = 'mailto:' + B.email; a.textContent = B.email; });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
})();

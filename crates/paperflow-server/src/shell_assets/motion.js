/* Paper Flow — Motion & Polish layer (purely additive, no app logic touched) */
(function () {
  'use strict';
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var root = document.documentElement;

  // Ambient orbs
  if (!reduce) {
    var orbs = document.createElement('div');
    orbs.className = 'pf-orbs';
    orbs.setAttribute('aria-hidden', 'true');
    orbs.innerHTML = '<span class="pf-orb a"></span><span class="pf-orb b"></span><span class="pf-orb c"></span>';
    document.body.insertBefore(orbs, document.body.firstChild);
  }

  // Scroll progress + gentle orb parallax
  var bar = document.createElement('div');
  bar.className = 'pf-progress';
  bar.setAttribute('aria-hidden', 'true');
  document.body.appendChild(bar);
  var orbsEl = document.querySelector('.pf-orbs');
  var ticking = false;
  function update() {
    var de = document.documentElement;
    var max = de.scrollHeight - de.clientHeight;
    var y = window.scrollY || de.scrollTop || 0;
    var p = max > 0 ? Math.min(1, Math.max(0, y / max)) : 0;
    bar.style.transform = 'scaleX(' + p.toFixed(4) + ')';
    bar.classList.toggle('on', y > 24);
    if (!reduce && orbsEl) orbsEl.style.transform = 'translate3d(0,' + (-(y * 0.06)).toFixed(1) + 'px,0)';
    ticking = false;
  }
  window.addEventListener('scroll', function () {
    if (!ticking) { ticking = true; requestAnimationFrame(update); }
  }, { passive: true });
  update();

  // Card spotlight follows the pointer (hover-capable devices only)
  if (window.matchMedia && window.matchMedia('(hover: hover)').matches && !reduce) {
    var px = 0, py = 0;
    document.addEventListener('pointermove', function (e) {
      if (document.body.classList.contains('pm-fullscreen-open')) return;
      var card = e.target && e.target.closest ? e.target.closest('.card') : null;
      if (!card) return;
      px = e.clientX; py = e.clientY;
      if (card._pfRaf) return;
      card._pfRaf = requestAnimationFrame(function () {
        var r = card.getBoundingClientRect();
        card.style.setProperty('--pf-mx', (px - r.left) + 'px');
        card.style.setProperty('--pf-my', (py - r.top) + 'px');
        card._pfRaf = 0;
      });
    }, { passive: true });
  }

  // Button ripple
  if (!reduce) {
    document.addEventListener('pointerdown', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.btn-post, .btn-modal-submit, .about-cta-btn, .btn-comment-submit') : null;
      if (!btn || btn.disabled) return;
      var r = btn.getBoundingClientRect();
      var size = Math.max(r.width, r.height) * 2;
      var s = document.createElement('span');
      s.className = 'pf-ripple';
      s.style.width = s.style.height = size + 'px';
      s.style.left = (e.clientX - r.left - size / 2) + 'px';
      s.style.top = (e.clientY - r.top - size / 2) + 'px';
      btn.appendChild(s);
      setTimeout(function () { if (s.parentNode) s.parentNode.removeChild(s); }, 650);
    }, { passive: true });
  }

  // Pause ambient loops when the tab is hidden
  document.addEventListener('visibilitychange', function () {
    root.classList.toggle('pf-paused', document.hidden);
  });
})();

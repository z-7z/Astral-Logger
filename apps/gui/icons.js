'use strict';
/* Astral Logger custom icon set — drawn for this app, not a stock pack.
   Motif: a four-point astral star inside an orbit ring, reused through
   every glyph so the whole set reads as one family. Injected as an SVG
   sprite; markup references icons with <svg class="ic"><use href="#i-...">. */
(function () {
  var S = 'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"';
  var star = 'M12 3.2c.7 4.6 2.1 6 6.7 6.7-4.6.7-6 2.1-6.7 6.7-.7-4.6-2.1-6-6.7-6.7 4.6-.7 6-2.1 6.7-6.7z';
  var icons = {
    /* app mark: astral star with a tilted orbit ring + satellite dot */
    logo: '<path fill="currentColor" stroke="none" d="' + star + '"/>'
      + '<ellipse cx="12" cy="12" rx="10.2" ry="4.1" transform="rotate(-24 12 12)" ' + S + ' stroke-width="1.4" opacity=".85"/>'
      + '<circle cx="20.6" cy="7.6" r="1.5" fill="currentColor" stroke="none"/>',
    /* settings: three sliders whose knobs are astral stars */
    settings: '<path ' + S + ' d="M3.5 7h9M17.5 7h3M3.5 12h3M11.5 12h9M3.5 17h11M19.5 17h1"/>'
      + '<path fill="currentColor" stroke="none" d="M15 4.6c.35 1.55.85 2.05 2.4 2.4-1.55.35-2.05.85-2.4 2.4-.35-1.55-.85-2.05-2.4-2.4 1.55-.35 2.05-.85 2.4-2.4z"/>'
      + '<circle cx="9" cy="12" r="2.1" ' + S + '/><circle cx="17" cy="17" r="2.1" ' + S + '/>',
    /* files: stacked output sheets, top sheet carries the star */
    files: '<path ' + S + ' d="M8.5 3.5h6L19 8v10.5a2 2 0 0 1-2 2H8.5a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2z"/>'
      + '<path ' + S + ' d="M14.5 3.5V8H19M5 8.5H4a1.5 1.5 0 0 0-1.5 1.5v9A2.5 2.5 0 0 0 5 21.5h9.5"/>'
      + '<path fill="currentColor" stroke="none" d="M12.2 10.6c.3 1.7.8 2.2 2.5 2.5-1.7.3-2.2.8-2.5 2.5-.3-1.7-.8-2.2-2.5-2.5 1.7-.3 2.2-.8 2.5-2.5z"/>',
    /* logger: terminal window, execution pulse rising into a star */
    logger: '<rect x="3" y="4.5" width="18" height="15" rx="4" ' + S + '/>'
      + '<path ' + S + ' d="M3 8.8h18"/><circle cx="6" cy="6.65" r=".9" fill="currentColor" stroke="none"/>'
      + '<path ' + S + ' d="M6 15.8h2.6l1.7-3.4 2.2 5 1.6-2.6H18"/>',
    /* updates: orbit arrows circling the star */
    updates: '<path ' + S + ' d="M20 12a8 8 0 1 1-2.34-5.66M20.2 3.4v3.6h-3.6"/>'
      + '<path fill="currentColor" stroke="none" d="M12 8.6c.32 1.85.85 2.38 2.7 2.7-1.85.32-2.38.85-2.7 2.7-.32-1.85-.85-2.38-2.7-2.7 1.85-.32 2.38-.85 2.7-2.7z"/>',
    /* about: orbit ring, star dot over the i stem */
    about: '<circle cx="12" cy="12" r="8.6" ' + S + '/>'
      + '<path fill="currentColor" stroke="none" d="M12 6.2c.28 1.5.7 1.92 2.2 2.2-1.5.28-1.92.7-2.2 2.2-.28-1.5-.7-1.92-2.2-2.2 1.5-.28 1.92-.7 2.2-2.2z"/>'
      + '<path ' + S + ' d="M12 12.4v4.4"/>',
    code: '<path ' + S + ' d="M8.2 6.5 3.8 12l4.4 5.5M15.8 6.5 20.2 12l-4.4 5.5"/>'
      + '<path fill="currentColor" stroke="none" d="M12 9.4c.3 1.65.75 2.1 2.4 2.4-1.65.3-2.1.75-2.4 2.4-.3-1.65-.75-2.1-2.4-2.4 1.65-.3 2.1-.75 2.4-2.4z"/>',
    link: '<path ' + S + ' d="M10.2 13.8a4.4 4.4 0 0 0 6.2 0l2.7-2.7a4.4 4.4 0 1 0-6.2-6.2l-1.4 1.4M13.8 10.2a4.4 4.4 0 0 0-6.2 0l-2.7 2.7a4.4 4.4 0 1 0 6.2 6.2l1.4-1.4"/>',
    file: '<path ' + S + ' d="M7 3.5h6.5L18 8v10.5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2z"/>'
      + '<path ' + S + ' d="M13.5 3.5V8H18M8.6 13h5.8M8.6 16.4h3.8"/>',
    copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="3" ' + S + '/>'
      + '<path ' + S + ' d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>',
    save: '<path ' + S + ' d="M12 3.5v10.2m0 0 4-4m-4 4-4-4M4.5 16.5v2A2.5 2.5 0 0 0 7 21h10a2.5 2.5 0 0 0 2.5-2.5v-2"/>',
    trash: '<path ' + S + ' d="M4.5 6.5h15M9.5 6V4.8A1.3 1.3 0 0 1 10.8 3.5h2.4a1.3 1.3 0 0 1 1.3 1.3V6M6.8 6.5l.9 12A2 2 0 0 0 9.7 20.5h4.6a2 2 0 0 0 2-2l.9-12M10.2 10.5v6M13.8 10.5v6"/>',
    refresh: '<path ' + S + ' d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.7 3.8v3.4h-3.4"/>',
    chevron: '<path ' + S + ' d="m9.5 5.5 6.5 6.5-6.5 6.5"/>',
    check: '<path ' + S + ' d="m4.5 12.8 5 5L19.5 6.8"/>',
    shield: '<path ' + S + ' d="M12 3.2 5 5.6v5.6c0 4.6 3 7.9 7 9.6 4-1.7 7-5 7-9.6V5.6z"/>'
      + '<path fill="currentColor" stroke="none" d="M12 8c.3 1.7.8 2.2 2.5 2.5-1.7.3-2.2.8-2.5 2.5-.3-1.7-.8-2.2-2.5-2.5 1.7-.3 2.2-.8 2.5-2.5z"/>',
    bolt: '<path fill="currentColor" stroke="none" d="M13.2 2.8 5.4 13.4h5L9 21.2l7.8-10.6h-5z"/>',
    play: '<path fill="currentColor" stroke="none" d="M8 5.4v13.2c0 .9 1 1.5 1.8 1L20 13a1.15 1.15 0 0 0 0-2L9.8 4.4C9 3.9 8 4.5 8 5.4z"/>'
  };
  var sprite = '<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>'
    + Object.keys(icons).map(function (name) {
      return '<symbol id="i-' + name + '" viewBox="0 0 24 24">' + icons[name] + '</symbol>';
    }).join('')
    + '</defs></svg>';
  function inject() { document.body.insertAdjacentHTML('afterbegin', sprite); }
  if (document.body) inject();
  else document.addEventListener('DOMContentLoaded', inject);
})();

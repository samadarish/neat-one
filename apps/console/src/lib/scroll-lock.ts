/**
 * Stops the page scrolling while a dialog, the Live traffic view or the mobile
 * menu is open. The locks are counted, so they may end in any order: the page
 * scrolls again when the last one ends. (Each used to save the page's setting
 * and put it back. When they overlapped, such as a dialog fading out as the
 * next one opened, the last to end put back "locked", and the page stopped
 * scrolling until it was reloaded.)
 */
let holders = 0;
let pageOverflow = '';

export function lockPageScroll(): () => void {
  if (holders === 0) pageOverflow = document.body.style.overflow === 'hidden' ? '' : document.body.style.overflow;
  holders += 1;
  document.body.style.overflow = 'hidden';
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    if (holders === 0) document.body.style.overflow = pageOverflow;
  };
}

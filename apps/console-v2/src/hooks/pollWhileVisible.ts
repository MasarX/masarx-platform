// pollWhileVisible.ts: a repeating refresh that rests while the browser tab is hidden.
//
// A hidden tab has no reader, so its refreshes only load the server and the battery. When the tab
// shows again after a missed refresh, one runs at once, so the reader never waits for the next turn.

/** Runs `refresh` every `ms`. Returns the cleanup, so an effect can return this call. */
export function pollWhileVisible(refresh: () => void, ms: number): () => void {
  let missed = false;
  const tick = () => {
    if (document.hidden) {
      missed = true;
      return;
    }
    missed = false;
    refresh();
  };
  const onVisibilityChange = () => {
    if (missed) tick();
  };
  const id = window.setInterval(tick, ms);
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    window.clearInterval(id);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
